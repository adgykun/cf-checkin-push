# cf-checkin-push

把签到台的运行结果推到飞书。**只在出错时通知**，正常情况下完全静默。

## 这东西解决什么问题

[`checkin`](https://github.com/adgykun/checkin) 每天跑二十多次签到，但你在手机上不方便随时去看结果。

这个任务读它的日志，发现异常（签到失败、登录态失效、部分成功）就推一条飞书消息给你。

**关键设计：正常情况下什么都不发。**

一开始是每轮都推，一天二十几条，很快就懒得看了。改成只推异常之后，收到消息就意味着「有东西坏了」，通知才有意义。

## 为什么单独做成一个仓库

`checkin` 的代码是上游项目的构建产物，[`cf-checkin-sync`](https://github.com/adgykun/cf-checkin-sync) **每 6 小时会整文件覆盖它**。

如果把推送逻辑写进 `checkin`，改动最多活 6 小时就被冲掉了。

所以推送必须有自己独立的运行环境。

## 推送策略

```js
const ABNORMAL = new Set([
  "error",           // 硬失败
  "login_required",  // 登录态失效，要重新配 cookie
  "partial",         // 部分成功
  "rate_limited",    // 被限流
]);
```

只有 `status` 落在这四个里才推。`claimed`（签到成功）、`skipped`（今天已签）这类正常状态直接跳过。

### 游标机制

`PUSH_KV` 里存两个键：

```
last_key   最后处理过的那条记录的键名
last_at    那条记录的时间戳
```

每轮流程：

```
1. 读游标
2. 列出所有 v1:run:* 记录
3. 筛出 at > last_at 的新记录
4. 过滤出异常项
5. 推送（如果为空则跳过）
6. 推进游标到本轮最新一条  ← 无论有没有推
```

**第 6 步是关键。** 如果只在推送成功时推进游标，那些被过滤掉的正常记录会一直堆在「待处理」里，下一轮还得重新扫一遍，还占着每轮最多 12 条的推送名额。

### 首次运行不推历史

如果 `last_key` 不存在，说明是第一次跑。这时直接把游标钉在「现在」，不推任何东西 —— 否则一上线就把最近几十条陈年日志全推一遍。

## 它跑在哪

**GitHub Actions**，由 **cron-job.org 每 30 分钟**外部触发。

### ⚠️ 为什么必须外部触发

GitHub 自带 `schedule` 延迟 5-8 小时是常态。

而你的需求是「**异常及时通知**」—— 如果签到早上 6 点挂了，通知下午 2 点才到，那这条通知基本没用了。

所以真正的触发源是 cron-job.org，`on.schedule` 只是兜底。

## 为什么能迁到 Actions（而 checkin 不能）

这个任务对 KV 的读写是**跨轮次**的：

```
本轮：读游标 → 推送 → 写游标
下轮：30 分钟后才再读
```

Cloudflare KV 的 REST API 有约 **54 秒**的写入传播窗口。30 分钟的间隔远大于这个窗口，所以完全没有问题。

对比 `checkin`：它写完日志立刻回读确认，54 秒的延迟会让它读到旧值、误判失败。所以那个必须留在 Cloudflare。

## 部署

推到 GitHub 就生效。

手动触发：

```
GET /?key=<PUSH_KEY>            只推异常
GET /?key=<PUSH_KEY>&all=1      推全部（想看一眼当天完整战报时用）
GET /?key=<PUSH_KEY>&test=1     发一条测试消息
```

或用 Actions 的 `workflow_dispatch`，它支持 `all` / `test` 两个输入。

### 配置 cron-job.org 外部触发

```bash
curl -X PUT https://api.cron-job.org/jobs \
  -H "Authorization: Bearer $CRON_JOB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "job": {
      "title": "cf-checkin-push 签到推送",
      "url": "https://api.github.com/repos/adgykun/cf-checkin-push/actions/workflows/push.yml/dispatches",
      "enabled": true,
      "requestMethod": 1,
      "requestTimeout": 30,
      "schedule": {
        "timezone": "Asia/Shanghai",
        "hours": [-1],
        "mdays": [-1],
        "minutes": [7, 37],
        "months": [-1],
        "wdays": [-1],
        "expiresAt": 0
      },
      "extendedData": {
        "headers": {
          "Authorization": "Bearer GITHUB_PAT",
          "Accept": "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        "body": "{\"ref\":\"main\"}"
      },
      "notification": { "onFailure": true, "onSuccess": false, "onDisable": true }
    }
  }'
```

## 需要的凭据

| Secret | 说明 |
|---|---|
| `CF_API_TOKEN` | Cloudflare API Token（需要 KV Storage:Edit） |
| `CF_ACCOUNT_ID` | Cloudflare 账号 ID |
| `CHECKIN_KV_ID` | 签到日志所在 KV（`ea55034d...`），只读 |
| `PUSH_KV_ID` | 推送游标所在 KV（`2a0bf091...`），读写 |
| `FEISHU_WEBHOOK` | 飞书机器人 webhook |
| `PUSH_KEY` | 手动触发口令（可选） |
| `HEALTHCHECKS_URL` | Healthchecks.io 心跳地址（可选） |

## 飞书的坑

飞书 webhook 失败时也返回 **HTTP 200**，真正要看的是响应体里的 `code` 字段：

```json
{"code": 0, "msg": "success"}     ← 成功
{"code": 9499, "msg": "..."}      ← 失败
```

代码里必须检查 `code`，只判断 HTTP 状态码会把失败当成功。

另外：**用 PowerShell 的 curl 发飞书会返回 9499**，同样的 JSON 用 Python urllib 或 Node fetch 就正常。是 PowerShell 的编码问题，不是 webhook 失效。

## 失败通知

工作流失败时自动推飞书。

**这个仓库有点特殊**：它本身的工作就是发通知。但如果它自己挂了（KV 读不到、
webhook 失效、脚本报错），就没人告诉你了。所以它自己的失败也要单独通报一次。

实现是根目录的 `notify.sh`，在 workflow 的 `if: failure()` 步骤里调用。

**两个坑**：

- **飞书失败时也返回 HTTP 200**，真正要看响应体里的 `code` 字段。
  `{"code":0}` 是成功，`{"code":9499}` 是失败。只判断 HTTP 状态码会把失败当成功。
- **JSON 转义不能依赖 python3**。最初用 `python3 -c 'json.dumps(...)'`，
  本地 Git bash 没有它，转义直接失败，飞书回 9499 Bad Request。
  现在改成纯 bash 字符串替换，零依赖。

通知失败不影响主任务 —— `notify.sh` 退出码永远是 0。

## 出问题怎么查

**收不到通知**：先确认是不是真的没有异常（`claimed` 状态不推）。手动触发 `&all=1` 看看能不能收到。

**重复收到同一条**：游标没推进成功。检查 `PUSH_KV` 里的 `last_at` 有没有更新。

**终于收到通知了但内容是旧的**：可能游标卡住了。手动清掉 `PUSH_KV` 里的 `last_key` 和 `last_at`，下一轮会重新初始化到当前位置。

**Actions 报「缺少必需的环境变量」**：去 Settings → Secrets 补，退出码 1 是故意的。

## 许可

MIT
