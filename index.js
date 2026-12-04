/**
 * cf-checkin-push —— 把签到台的运行结果推到飞书
 *
 * 为什么要单独一个 Worker：
 *   `checkin` 那个 Worker 由 cf-checkin-sync 每 6 小时用上游 Release 的 worker.js
 *   **整文件覆盖**。把推送写进 checkin 里，下一次同步就被冲掉。
 *   所以推送放在外面：自己跑 cron，读 checkin 的 KV，推飞书。上游怎么变都不影响。
 *
 * 为什么直接读 KV 而不是调 /api/state：
 *   /api/state 只给数量，/runs 是 HTML 页面（要口令、要解析），而 KV 里的
 *   v1:run:<tool>:<反转毫秒>:<uid> 每条都带 metadata（status / message / credits / http），
 *   一次 list 就能拿到列表页看到的全部内容 —— 不花 checkin 的口令，也不占它的外部请求额度。
 *
 * 绑定：
 *   - KV  CHECKIN_KV     签到台的 KV（id ea55034d153543689971ffdfc02ad0ee），只读使用
 *   - KV  PUSH_KV        本 Worker 自己的 KV，只存"上次推到哪条"
 *   - env FEISHU_WEBHOOK 飞书自定义机器人 webhook（secret）
 *   - env PUSH_KEY       手动触发的口令（GET /?key=xxx）
 */

const RUN_PREFIX = "v1:run:";
// 与 checkin 的 logs.js 同一个换算：键名里的毫秒是取反写的，1e13 - rev = 真实毫秒
const REV_BASE = 1e13;

// 只推"值得看一眼"的东西？不 —— 失败正是最该知道的。全推，靠下面的分组文案区分。
const STATUS_TEXT = {
  claimed: "已领到",
  already: "今日已领",
  ok: "正常",
  inactive: "无可做",
  error: "失败",
  login_required: "需重新登录",
  partial: "部分完成",
  rate_limited: "被限流",
  pending: "待开始",
  waiting: "进行中",
  deferred: "顺延",
  skipped: "跳过",
};

// 需要人来处理的状态。只有落在这个集合里的才推飞书，其余全部静默。
// 判据是"用户能不能自己修"：签到成功/已签/无可做都是正常结果，不该吵醒人。
const ABNORMAL = new Set([
  "error",          // 执行失败
  "login_required", // 凭据过期，必须重导
  "partial",        // 多步任务中途断了
  "rate_limited",   // 被目标站点限流
]);

const STATUS_ICON = {
  claimed: "✅",
  already: "✅",
  ok: "✅",
  inactive: "⚪",
  skipped: "⚪",
  pending: "🕒",
  waiting: "🕒",
  deferred: "🕒",
  partial: "⚠️",
  rate_limited: "⚠️",
  error: "❌",
  login_required: "🔑",
};

// 一轮推送里最多写几条：飞书单条消息有体积上限，而 cron 每 30 分钟一次，
// 正常情况下也就几条。真积压了，剩下的留到下一轮 —— 游标只推进到"已推的那条"。
const MAX_PER_PUSH = 12;
// 每次 list 每工具取多少键。checkin 每 30 分钟一轮、4 个工具，12 条足够覆盖一轮。
const LIST_LIMIT = 12;

function atOf(key) {
  const seg = String(key).slice(RUN_PREFIX.length).split(":");
  const rev = Number(seg[1]);
  return Number.isFinite(rev) ? REV_BASE - rev : NaN;
}

function toolOf(key) {
  return String(key).slice(RUN_PREFIX.length).split(":")[0];
}

function fmtTime(ms) {
  // 固定按北京时间显示：这台签到台的所有"日界"都是北京时间，读者也在北京。
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function clip(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// 收集所有工具的最新日志（键序本身就是时间倒序，每源取一页即可）
async function collect(env) {
  const tools = String(env.TOOL_IDS || "workbuddy,qoder,trae,69yun")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const tool of tools) {
    const page = await env.CHECKIN_KV.list({ prefix: `${RUN_PREFIX}${tool}:`, limit: LIST_LIMIT });
    for (const entry of page.keys || []) {
      const at = atOf(entry.name);
      if (!Number.isFinite(at)) continue;
      out.push({ key: entry.name, at, tool, meta: entry.metadata || {} });
    }
  }
  out.sort((a, b) => a.at - b.at);   // 老的先推，读起来是时间顺序
  return out;
}

function buildCard(rows, note) {
  const total = rows.reduce((sum, r) => sum + (Number(r.meta.credits) || 0), 0);
  // 严重：必须人工处理；警告：能自愈但值得看一眼
  const severe = rows.filter((r) => r.meta.status === "error" || r.meta.status === "login_required");
  const warn = rows.filter((r) => r.meta.status === "partial" || r.meta.status === "rate_limited");
  const got = rows.filter((r) => Number(r.meta.credits) > 0);

  const title = severe.length
    ? `⚠️ 签到台 · ${severe.length} 个账号要处理`
    : warn.length
      ? `签到台 · ${warn.length} 个账号异常`
      : got.length
        ? `签到台 · 本轮 +${total} 积分`
        : "签到台 · 状态正常";

  const lines = rows.map((r) => {
    const m = r.meta;
    const icon = STATUS_ICON[m.status] || "•";
    const who = clip(m.label || m.uid || "?", 18);
    const credits = Number(m.credits) > 0 ? ` · **+${m.credits}**` : "";
    const text = clip(m.message, 70);
    return `${icon} **${m.tool || r.tool}**（${who}）${STATUS_TEXT[m.status] || m.status}${credits}\n　${text}`;
  });

  return {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: severe.length ? "red" : warn.length ? "orange" : got.length ? "green" : "grey",
        title: { tag: "plain_text", content: title },
      },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: lines.join("\n\n") } },
        { tag: "hr" },
        { tag: "note", elements: [{ tag: "plain_text", content: note }] },
      ],
    },
  };
}

async function push(env, payload) {
  const hook = env.FEISHU_WEBHOOK;
  if (!hook) throw new Error("FEISHU_WEBHOOK 未配置");
  const res = await fetch(hook, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON 就按原文报错 */ }
  // 飞书的成功判据是 code===0，HTTP 200 不代表推成功（签名/关键词不匹配也是 200）
  if (!res.ok || !j || (j.code !== 0 && j.StatusCode !== 0)) {
    throw new Error(`飞书推送失败 HTTP ${res.status}: ${clip(text, 300)}`);
  }
  return j;
}

async function runPush(env, { test = false, all = false } = {}) {
  if (test) {
    const now = Date.now();
    const payload = buildCard(
      [{
        key: "test", at: now, tool: "checkin-push",
        meta: {
          tool: "测试", label: "手动", status: "claimed", credits: 0,
          message: "这是一条手动触发的测试消息，收到即代表推送链路可用。",
        },
      }],
      `${fmtTime(now)} · 手动测试`
    );
    await push(env, payload);
    return { ok: true, test: true, pushed: 1 };
  }

  const allRows = await collect(env);
  const lastKey = await env.PUSH_KV.get("last_key");
  const lastAt = Number(await env.PUSH_KV.get("last_at") || 0);

  // 首次运行不推历史：把游标钉在"现在"，否则一上线就把最近几十条陈年日志全推一遍。
  if (!lastKey) {
    const newest = allRows.length ? allRows[allRows.length - 1] : null;
    await env.PUSH_KV.put("last_key", newest ? newest.key : "init");
    await env.PUSH_KV.put("last_at", String(newest ? newest.at : Date.now()));
    return { ok: true, initialized: true, seen: allRows.length };
  }

  const fresh = allRows.filter((r) => r.at > lastAt || (r.at === lastAt && r.key !== lastKey));
  if (fresh.length === 0) return { ok: true, skipped: "没有新记录", seen: allRows.length };

  // 游标推进到本轮最新一条 —— 无论推没推。否则被过滤掉的正常记录会一直堆在 fresh 里，
  // 下一轮还得重新扫一遍，还占着 MAX_PER_PUSH 的名额。
  const newest = fresh[fresh.length - 1];
  const advance = async () => {
    await env.PUSH_KV.put("last_key", newest.key);
    await env.PUSH_KV.put("last_at", String(newest.at));
  };

  // 默认只挑异常；?all=1 才推全量（想看一眼当天完整战报时用）。
  const picked = all
    ? fresh
    : fresh.filter((r) => ABNORMAL.has(r.meta && r.meta.status));

  if (picked.length === 0) {
    await advance();
    return {
      ok: true,
      skipped: "本轮无异常",
      checked: fresh.length,
      seen: allRows.length,
    };
  }

  const batch = picked.slice(0, MAX_PER_PUSH);
  const rest = picked.length - batch.length;
  const payload = buildCard(
    batch,
    `${fmtTime(batch[0].at)} — ${fmtTime(batch[batch.length - 1].at)} · ${all ? "全量" : "仅异常"}${rest > 0 ? ` · 另有 ${rest} 条留待下一轮` : ""}`
  );
  await push(env, payload);
  await advance();
  return { ok: true, pushed: batch.length, rest, mode: all ? "all" : "abnormal" };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = url.searchParams.get("key");
    if (!env.PUSH_KEY || key !== env.PUSH_KEY) {
      return new Response("unauthorized", { status: 401 });
    }
    if (url.pathname !== "/" && url.pathname !== "/push") {
      return new Response("not found", { status: 404 });
    }
    try {
      const r = await runPush(env, {
        test: url.searchParams.get("test") === "1",
        // ?all=1 推全量（含正常记录）；不传则只推异常
        all: url.searchParams.get("all") === "1",
      });
      return new Response(JSON.stringify(r, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: String((e && e.message) || e) }, null, 2), {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runPush(env, {}).then(
        (r) => console.log("push ok", JSON.stringify(r)),
        (e) => console.error("push fail", String((e && e.message) || e))
      )
    );
  },
};
