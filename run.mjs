#!/usr/bin/env node
/**
 * run.mjs — 在 GitHub Actions 里执行签到结果推送
 *
 * 用法：
 *   node run.mjs
 *
 * 读取 CHECKIN_KV 里的签到日志，挑出异常项，推到飞书。
 * 游标存在 PUSH_KV，保证同一条记录不会被推两次。
 *
 * Worker 本体（index.js）是标准 Cloudflare Worker 模块。
 * 它用 env.CHECKIN_KV / env.PUSH_KV 访问 KV，
 * 这里通过 _shared/kv-shim.mjs 把 Cloudflare KV REST API 包装成同样的接口，
 * 所以 Worker 代码一行都不用改。
 */

import { makeEnv } from './_shared/kv-shim.mjs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

// ===============================================================
// env 需求声明
//
// kv:   { Worker 里的绑定名: 存命名空间 id 的环境变量名 }  —— 全部必填
// vars: { Worker 里的变量名: { from: 环境变量名 } | { required: true } | 默认值 }
// ===============================================================
const KV_SPEC = {
  CHECKIN_KV: 'CHECKIN_KV_ID',   // 签到日志（只读）
  PUSH_KV: 'PUSH_KV_ID',         // 推送游标（读写）
};

const VARS = {
  FEISHU_WEBHOOK: { required: true },
  PUSH_KEY: { from: 'PUSH_KEY' },  // 手动触发口令，可选
};

async function main() {
  let env;
  try {
    env = makeEnv(KV_SPEC, VARS);
  } catch (e) {
    const msg = e.message;
    console.error('[配置错误] ' + msg);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `## cf-checkin-push\n\n- 结果: ❌ 配置错误\n- 原因: ${msg}\n\n`);
      } catch { /* 忽略 */ }
    }
    process.exit(1);
  }

  const entry = path.resolve('index.js');
  if (!fs.existsSync(entry)) {
    console.error('找不到 index.js');
    process.exit(1);
  }

  const pending = [];
  const ctx = {
    waitUntil(p) {
      if (p && typeof p.then === 'function') pending.push(p);
    },
    passThroughOnException() { /* noop */ },
  };

  const event = {
    scheduledTime: Date.now(),
    cron: process.env.GITHUB_EVENT_CRON || 'actions',
  };

  const t0 = Date.now();
  let failed = false;
  let errMsg = '';

  try {
    const mod = await import(pathToFileURL(entry).href);
    const handler = mod.default && mod.default.scheduled;
    if (typeof handler !== 'function') {
      throw new Error('index.js 没有导出 scheduled 处理函数');
    }
    await handler(event, env, ctx);
    if (pending.length) await Promise.allSettled(pending);
  } catch (e) {
    failed = true;
    errMsg = e && e.stack ? e.stack : String(e);
    console.error('执行失败: ' + errMsg);
  }

  const ms = Date.now() - t0;

  const summary = [
    '## cf-checkin-push',
    '',
    `- 结果: ${failed ? '❌ 失败' : '✅ 成功'}`,
    `- 耗时: ${ms} ms`,
    `- 触发: ${event.cron}`,
    `- 时间: ${new Date().toISOString()}`,
  ];
  if (failed) summary.push('', '```', errMsg.slice(0, 1200), '```');

  const text = summary.join('\n');
  console.log('\n' + text);

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
    } catch { /* 忽略 */ }
  }

  process.exit(failed ? 1 : 0);
}

// 只有直接执行时才跑；被 import 时只导出函数，方便测试
const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main();
}

export { main, KV_SPEC, VARS };
