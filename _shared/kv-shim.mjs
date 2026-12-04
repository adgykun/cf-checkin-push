/**
 * kv-shim.mjs — 把 Cloudflare KV REST API 包装成 Worker 的 env.KV 接口
 *
 * 目的：让同一份 Worker 源码既能在 Cloudflare 上跑，也能在 GitHub Actions 里跑，
 * 不用维护两套逻辑。
 *
 * Worker 里用的是：
 *   await env.NS.get(key)              → string | null
 *   await env.NS.put(key, value, opts) → void（opts 可含 expirationTtl）
 *   await env.NS.delete(key)
 *   await env.NS.list({ prefix, limit }) → { keys: [{name}], list_complete, cursor }
 *
 * 这里逐一对齐到：
 *   GET    /accounts/{acc}/storage/kv/namespaces/{ns}/values/{key}
 *   PUT    /accounts/{acc}/storage/kv/namespaces/{ns}/values/{key}
 *   DELETE /accounts/{acc}/storage/kv/namespaces/{ns}/values/{key}
 *   GET    /accounts/{acc}/storage/kv/namespaces/{ns}/keys?prefix=&limit=&cursor=
 *
 * ⚠️ 写入必须用 Content-Type: text/plain
 *    用 application/json 会返回 200 但键写不进去（踩过这个坑）。
 *
 * ⚠️ 写后读有最终一致性延迟，实测约 54 秒（官方标称 60 秒内）
 *
 *    这一点决定了哪些 Worker 能搬到 Actions：
 *
 *    可以搬：读和写之间隔着很长的周期
 *      cf-checkin-push   读游标 → 推送 → 写游标，下一轮 30 分钟后才再读
 *      cf-checkin-sync   读 last_tag → 部署 → 写 last_tag，下一轮 6 小时后
 *
 *    不能搬：需要在同一个请求里写完立刻读
 *      checkin           写完日志立刻回读确认
 *      dy-cookie-proxy   读计数 → +1 → 写回，同一请求内完成
 *      这类 Worker 必须留在 Cloudflare 运行时里，那里 KV 是强一致的。
 */

const API = 'https://api.cloudflare.com/client/v4';

export class KvShim {
  /**
   * @param {object} opts
   * @param {string} opts.accountId Cloudflare 账号 ID
   * @param {string} opts.namespaceId KV 命名空间 ID
   * @param {string} opts.token API Token
   */
  constructor({ accountId, namespaceId, token }) {
    if (!accountId) throw new Error('KvShim: 缺少 accountId');
    if (!namespaceId) throw new Error('KvShim: 缺少 namespaceId');
    if (!token) throw new Error('KvShim: 缺少 token');
    this.accountId = accountId;
    this.namespaceId = namespaceId;
    this.token = token;

    this._base = `${API}/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`;
    this._hdr = { Authorization: `Bearer ${token}` };
  }

  /**
   * 读一个键
   * @returns {Promise<string|null>}
   */
  async get(key, opts = {}) {
    const type = opts.type || 'text';
    const url = `${this._base}/values/${encodeURIComponent(key)}`;
    const r = await fetch(url, { headers: this._hdr });

    if (r.status === 404) return null;
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`KV get 失败 ${r.status}: ${body.slice(0, 200)}`);
    }
    if (type === 'json') {
      const t = await r.text();
      if (!t) return null;
      return JSON.parse(t);
    }
    return r.text();
  }

  /**
   * 写一个键
   * @param {string} key
   * @param {string|object} value 对象会被 JSON.stringify
   * @param {object} [opts] { expirationTtl }
   */
  async put(key, value, opts = {}) {
    let body = value;
    if (typeof value !== 'string') body = JSON.stringify(value);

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
      throw new Error(`KV put 失败 ${r.status}: ${text.slice(0, 200)}`);
    }
  }

  async delete(key) {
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
   * @returns {Promise<{keys:Array<{name:string}>, list_complete:boolean, cursor?:string}>}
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
 * @param {object} vars 其余变量；值为 { required: true } 表示必填
 * @returns {object} 可直接喂给 Worker 的 env
 */
export function makeEnv(spec, vars = {}) {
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
      if (!missing.includes('CF_API_TOKEN')) missing.push('CF_API_TOKEN');
      continue;
    }
    env[binding] = new KvShim({ accountId, namespaceId: nsId, token });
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
