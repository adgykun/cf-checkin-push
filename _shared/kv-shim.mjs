/**
 * kv-shim.mjs — 把 Cloudflare KV REST API 包装成 Worker 的 env.KV 接口
 *
 * 目的：让同一份 Worker 源码既能在 Cloudflare 上跑，也能在 GitHub Actions 里跑，
 * 不用维护两套逻辑。
 *
 * Worker 里用的是：
 *   await env.NS.get(key)              → string | null
 *   await env.NS.put(key, value, opts) → void（opts 可含 expirationTtl / metadata）
 *   await env.NS.delete(key)
 *   await env.NS.list({ prefix, limit }) → { keys: [{name, metadata}], list_complete, cursor }
 *
 * 这里逐一对齐到：
 *   GET    /accounts/{acc}/storage/kv/namespaces/{ns}/values/{key}
 *   PUT    /accounts/{acc}/storage/kv/namespaces/{ns}/values/{key}
 *   DELETE /accounts/{acc}/storage/kv/namespaces/{ns}/values/{key}
 *   GET    /accounts/{acc}/storage/kv/namespaces/{ns}/keys?prefix=&limit=&cursor=
 *
 * ===============================================================
 * 三个必须知道的行为差异
 * ===============================================================
 *
 * 1. 写入必须用 Content-Type: text/plain
 *    用 application/json 会返回 200 但键写不进去（踩过这个坑）。
 *
 * 2. 写后读有最终一致性延迟，实测约 54 秒（官方标称 60 秒内）
 *
 *    这一点决定了哪些 Worker 能搬到 Actions：
 *
 *    可以搬：读写之间隔着很长的周期，或同一进程内可以靠写缓存兜住
 *      cf-checkin-push   读游标 → 推送 → 写游标，下一轮 30 分钟后才再读
 *      cf-checkin-sync   读 last_tag → 部署 → 写 last_tag，下一轮 6 小时后
 *      checkin           签到流程是「读锁 → 写锁 → 跑 → 写日志」，
 *                        全程在单次运行内，靠 writeCache 抹平延迟
 *
 *    不能搬：需要跨进程的强一致读
 *      dy-cookie-proxy   限流计数要求「读 → 判断 → +1 → 写回」原子完成，
 *                        而它的流量来自不同请求、不同时间、不同进程，
 *                        写缓存帮不上忙。必须留在 Cloudflare。
 *
 * 3. 写缓存（writeCache）的作用范围是「单次运行」
 *
 *    进程内写进去的值立刻能读到，但进程退出就没了。
 *    所以它只能解决同一轮内的写后读，跨轮次的延迟要靠调度间隔覆盖。
 *    这正好是我们要的语义。
 */

const API = 'https://api.cloudflare.com/client/v4';

export class KvShim {
  /**
   * @param {object} opts
   * @param {string} opts.accountId    Cloudflare 账号 ID
   * @param {string} opts.namespaceId  KV 命名空间 ID
   * @param {string} opts.token        API Token
   * @param {boolean} [opts.writeCache=true]
   *       是否启用写缓存。默认开启 —— 因为绝大多数 Worker 都会「写完之后自己再读一遍」，
   *       不开的话会读到旧值，导致误判。
   */
  constructor({ accountId, namespaceId, token, writeCache = true }) {
    if (!accountId) throw new Error('KvShim: 缺少 accountId');
    if (!namespaceId) throw new Error('KvShim: 缺少 namespaceId');
    if (!token) throw new Error('KvShim: 缺少 token');

    this.accountId = accountId;
    this.namespaceId = namespaceId;
    this.token = token;
    this.writeCache = writeCache;

    this._base = `${API}/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`;
    this._hdr = { Authorization: `Bearer ${token}` };

    // key → { value: string|null, deleted: boolean }
    // null 表示「已知被删」，undefined 表示「没缓存，要去读」
    this._cache = new Map();
  }

  /**
   * 读一个键
   * @param {string} key
   * @param {object} [opts] { type: 'text' | 'json' }
   * @returns {Promise<string|null|object>}
   */
  async get(key, opts = {}) {
    const type = opts.type || 'text';

    // 先看写缓存：本轮自己写过的，直接返回
    if (this.writeCache && this._cache.has(key)) {
      const c = this._cache.get(key);
      if (c.deleted) return null;
      return type === 'json' ? JSON.parse(c.value) : c.value;
    }

    const url = `${this._base}/values/${encodeURIComponent(key)}`;
    const r = await fetch(url, { headers: this._hdr });

    if (r.status === 404) {
      if (this.writeCache) this._cache.set(key, { deleted: true });
      return null;
    }
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`KV get 失败 ${r.status}: ${body.slice(0, 200)}`);
    }

    const text = await r.text();
    if (type === 'json') {
      return text ? JSON.parse(text) : null;
    }
    return text;
  }

  /**
   * 写一个键
   * @param {string} key
   * @param {string|object} value 对象会被 JSON.stringify
   * @param {object} [opts] { expirationTtl, expiration, metadata }
   */
  async put(key, value, opts = {}) {
    let body = value;
    if (typeof value !== 'string') body = JSON.stringify(value);

    // 先写缓存，保证本轮后续读能立刻看到
    if (this.writeCache) {
      this._cache.set(key, { value: body, deleted: false });
    }

    const qs = [];
    if (opts.expirationTtl) qs.push(`expiration_ttl=${opts.expirationTtl}`);
    if (opts.expiration) qs.push(`expiration=${opts.expiration}`);
    const url = `${this._base}/values/${encodeURIComponent(key)}`
      + (qs.length ? '?' + qs.join('&') : '');

    const r = await fetch(url, {
      method: 'PUT',
      // 必须 text/plain，用 application/json 会静默失败
      headers: { ...this._hdr, 'Content-Type': 'text/plain' },
      body,
    });

    const text = await r.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(text); } catch { /* 非 JSON 响应 */ }

    if (!r.ok || (j && j.success !== true)) {
      // 写失败就把缓存回滚，避免后续读到不存在的值
      if (this.writeCache) this._cache.delete(key);
      throw new Error(`KV put 失败 ${r.status}: ${text.slice(0, 200)}`);
    }

    // metadata 需要走单独的 bulk 接口，这里按需补
    // （Worker 里用 metadata 的地方很少，用到时再补实现）
  }

  async delete(key) {
    if (this.writeCache) {
      this._cache.set(key, { deleted: true });
    }

    const url = `${this._base}/values/${encodeURIComponent(key)}`;
    const r = await fetch(url, { method: 'DELETE', headers: this._hdr });
    const text = await r.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(text); } catch { /* 忽略 */ }
    if (!r.ok || (j && j.success !== true)) {
      throw new Error(`KV delete 失败 ${r.status}: ${text.slice(0, 200)}`);
    }
  }

  /**
   * 列键
   *
   * 注意：Cloudflare REST API 要求 limit 至少 10（小于 10 会报 10028），
   * 而上层的 Worker 代码可能传更小的值（比如推送逻辑只看最近 12 条）。
   * 所以这里对请求值做下限钳制，拿到结果后再按调用方要的数量截断，
   * 保证语义和原生 KV 一致。
   *
   * @param {object} opts { prefix, limit, cursor }
   * @returns {Promise<{keys:Array<{name:string, metadata?:object}>, list_complete:boolean, cursor?:string}>}
   */
  async list(opts = {}) {
    const want = Math.max(1, Number(opts.limit) || 1000);
    const apiLimit = Math.max(10, Math.min(1000, want));

    const qs = new URLSearchParams();
    if (opts.prefix) qs.set('prefix', opts.prefix);
    qs.set('limit', String(apiLimit));
    if (opts.cursor) qs.set('cursor', opts.cursor);

    const url = `${this._base}/keys?${qs.toString()}`;
    const r = await fetch(url, { headers: this._hdr });
    const text = await r.text();

    let j = null;
    try { j = JSON.parse(text); } catch { /* 下面统一报错 */ }
    if (!r.ok || !j || j.success !== true) {
      throw new Error(`KV list 失败 ${r.status}: ${text.slice(0, 200)}`);
    }

    const res = j.result || [];
    const out = {
      keys: res.slice(0, want).map(x => ({
        name: x.name,
        expiration: x.expiration,
        metadata: x.metadata,
      })),
      // 如果因为截断丢掉了结果，对调用方来说等同于还有下一页
      list_complete: res.length <= want
        && (!j.result_info || !j.result_info.cursor),
    };
    if (j.result_info && j.result_info.cursor) out.cursor = j.result_info.cursor;
    return out;
  }
}

/**
 * 从环境变量装配出 Worker 需要的 env 对象
 *
 * 严格模式：任何一个声明的 KV 或必填变量缺失，都直接抛错。
 * 不允许「缺凭据就静默跑空」——那会让 Actions 显示绿灯而实际什么都没做。
 *
 * @param {object} spec { KV绑定名: 存 id 的环境变量名 }  例：{ CHECKIN_KV: 'CHECKIN_KV_ID' }
 * @param {object} vars 其余变量；值可为 { required: true } / { from: 'ENV_NAME' } / 默认值
 * @param {object} [opts] { writeCache }
 * @returns {object} 可直接喂给 Worker 的 env
 */
export function makeEnv(spec, vars = {}, opts = {}) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_API_TOKEN;
  const env = {};
  const missing = [];

  for (const [binding, idVar] of Object.entries(spec)) {
    const nsId = process.env[idVar];
    if (!nsId || nsId.startsWith('REPLACE_WITH')) {
      missing.push(idVar + '（KV ' + binding + ' 的命名空间 id）');
      continue;
    }
    if (!token) {
      // 有 KV 绑定却没有 token，后面必然失败，提前报清楚
      if (!missing.some(m => m.startsWith('CF_API_TOKEN'))) {
        missing.push('CF_API_TOKEN');
      }
      continue;
    }
    env[binding] = new KvShim({
      accountId,
      namespaceId: nsId,
      token,
      writeCache: opts.writeCache !== false,
    });
  }

  for (const [k, spec2] of Object.entries(vars)) {
    const isObj = spec2 && typeof spec2 === 'object';
    const required = isObj && spec2.required === true;
    // { from: 'ENV_NAME' } 表示从另一个环境变量取；否则 k 本身就是变量名
    const envName = isObj && spec2.from ? spec2.from : k;
    const hasDefault = !isObj || (!spec2.from && !spec2.required);
    const fallback = isObj ? (isObj.from ? undefined : spec2) : spec2;

    const v = process.env[envName];

    if (v === undefined || v === '') {
      if (required) {
        missing.push(envName + (envName !== k ? '（→ ' + k + '）' : ''));
        continue;
      }
      if (hasDefault) env[k] = fallback;
      continue;
    }
    env[k] = v;
  }

  if (missing.length) {
    throw new Error('缺少必需的环境变量：' + missing.join(', '));
  }

  return env;
}
