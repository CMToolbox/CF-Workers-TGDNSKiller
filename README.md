# CF-Workers-TGDNSKiller

Telegram 群组「DNS泄露」关键字拦截 Bot，纯 Cloudflare Workers + D1 实现，**零运行期依赖**（`package.json` 只有 `wrangler` 一个 devDependency）。

命中关键字后 Bot 会：删除该消息 → 按当日累犯次数翻倍禁言 → 在群里发一条结构化 HTML 卡片（用户名链接到资料页、TGID 可点按复制）：

```
👤 患者: <用户名>(<用户ID>)
📋 诊断: 急性 <关键字> 综合征
💊 处方: 禁言<N>个疗程
⏱ 疗程: <M>分钟（<HH:MM> 自动出院）
```

> 上例为结构示意，不含任何真实用户信息；`<用户名>` 会被替换为群成员昵称，`<N>` 是疗程数（禁言时长 ÷ 基础分钟，5/10/20 → 1/2/4），`<HH:MM>` 是按 `TZ_NAME` 渲染的解禁时刻。

---

## 功能

| 能力 | 说明 |
|---|---|
| 权限自检 | 先 `getChatMember` 检查自己是否管理员且具备 `can_delete_messages` + `can_restrict_members`，不满足则**静默退出**（不发消息、不报错） |
| 管理员自测 | 管理员/群主自己发命中消息时：**照删消息、照计数、照发提醒，只是不会被禁言**（Telegram 不允许禁言管理员），方便群主自验 1/2/4 个疗程的文案 |
| 关键字命中 | 正则匹配 `message.text`（媒体消息用 `message.caption`），默认 `/DNS泄[露漏]/i`（「泄露」与错别字「泄漏」都命中）；正则非法/超长自动降级为字面量包含匹配 |
| 翻倍禁言 | 当天第 1 次 5 分钟，之后每次翻倍：5 / 10 / 20 / 40 / 80 …（**不封顶**），上限是「本地当日 23:59:59」——禁言绝不跨日。计数维度 = 群 + 用户 + 本地日期，**次日自动归零**（D1 按天分行主键实现，无需定时任务） |
| 提醒文案 | 显示名为可点链接（`tg://user?id=`），ID 用 `<code>` 包裹便于客户端点按复制；门诊病历口吻（患者/诊断/处方/疗程），**疗程数 = 禁言分钟 ÷ 基础分钟**（5/10/20 → 1/2/4） |
| 幂等 | Telegram 重投同一 `update_id` 时通过 `handled_updates` 主键去重，避免禁言时长翻倍 |
| 容错 | 删消息失败仍继续禁言；禁言失败**不发**提醒（不谎报）；429 且 `retry_after ≤ 3s` 重试一次；任何异常都不会让 webhook 返回 5xx（token 缺失 / 签名不符除外） |
| 运维接口 | `/admin/me`、`/admin/info`、`/admin/set`、`/admin/del`、`/admin/stats`、`/admin/reset` |
| 状态页 | `GET /` 展示在线状态、版本、当前关键字、时区、时长规则、D1 可用性（不泄漏 token） |

---

## 目录结构

```
.
├─ src/
│  ├─ index.js        入口：fetch 路由（webhook / 状态页 / healthz / admin / 快捷注册）、update 分发
│  ├─ config.js       环境变量归一化：默认值、类型转换、正则预编译与失败降级
│  ├─ telegram.js     Bot API 封装：call()、getMe 缓存、429 retry_after 重试一次
│  ├─ moderation.js   核心编排：权限校验 → 匹配 → 去重 → 计数 → 删消息 → 禁言 → 提醒
│  ├─ interaction.js  互动病历：病历按钮（加大药量 / 申请出院）、名单渲染、旧病历关闭、回调处理
│  ├─ db.js           D1 访问：原子计数 upsert + RETURNING、update 去重、统计查询
│  ├─ format.js       escapeHtml、显示名推导、患者提醒渲染、时长规则文案
│  ├─ time.js         时区分日、当日截止时刻、翻倍时长、疗程换算（纯函数，便于单测）
│  ├─ webhooksetup.js 快捷注册：路径口令判定、setWebhook 载荷、HTML 结果页渲染
│  └─ statuspage.js   GET / 状态页渲染（不泄漏 BOT_TOKEN / ADMIN 值）
├─ migrations/
│  ├─ 0001_init.sql   violations / handled_updates 建表
│  └─ 0002_mute_interaction.sql  互动病历：mute_sessions / mute_actions 建表
├─ tests/             node:test 用例（QA 主套 + engineer/ 下的引擎层用例）
├─ wrangler.toml      Worker 配置与 [vars]
├─ package.json
├─ .dev.vars.example  本地开发变量样例
└─ README.md
```

`src/*.js` 之间全部用相对路径 `import`，无第三方运行期依赖。

---

## 部署

### 0. 前置

- Node.js ≥ 18（本项目在 v22 上验证）
- Cloudflare 账号（Workers + D1）
- 一个 Bot Token（[@BotFather](https://t.me/BotFather) → `/newbot`）

### 1. 安装依赖

```bash
npm install
```

### 2. 创建 D1 数据库

```bash
npx wrangler d1 create dns_killer
```

把输出里的 `database_id` 填到 `wrangler.toml` 的 `[[d1_databases]]` 段（当前是占位 UUID）。

### 3. 建表

```bash
# 线上库
npx wrangler d1 execute dns_killer --remote --file=./migrations/0001_init.sql
npx wrangler d1 execute dns_killer --remote --file=./migrations/0002_mute_interaction.sql
# 本地调试库
npx wrangler d1 execute dns_killer --local --file=./migrations/0001_init.sql
npx wrangler d1 execute dns_killer --local --file=./migrations/0002_mute_interaction.sql
```

### 4. 写入密钥

```bash
npx wrangler secret put BOT_TOKEN        # 必填
npx wrangler secret put WEBHOOK_SECRET   # 可选，强烈建议
npx wrangler secret put ADMIN            # 可选，需要 /admin 或浏览器注册时必填
```

> 变量名严格区分大小写：旧名 `bot_token` / `ADMIN_SECRET` 已废弃且**不做兼容**（拼错会直接表现为 500 `missing BOT_TOKEN`，这是刻意为之，避免掩盖配置错误）。

### 5. 部署

```bash
npx wrangler deploy
```

假设得到 `https://cf-workers-tgdnskiller.<你的子域>.workers.dev`。

### 6. 注册 webhook

**推荐：浏览器一键注册。** 若已设置 `ADMIN`（例如 `ADMIN=123456`），直接用手机或电脑浏览器打开：

```
https://cf-workers-tgdnskiller.<子域>.workers.dev/123456
```

打开即完成 `setWebhook`，页面会回显注册地址、`pending_update_count` 与 `last_error_message`；
失败时把 Telegram 的原始 `description` 显示出来。**路径本身就是密码**，页面不会回显 `ADMIN` 或 `BOT_TOKEN`，请不要分享该链接。

- 想注册到别的地址：`/123456?url=https://example.com/webhook`（必须是 https）
- 想丢弃积压更新：`/123456?drop_pending_updates=1`
- `ADMIN` 值区分大小写，且**不要设成** `admin` / `healthz` / `webhook` / `tg` —— 这些是 Worker 自己的路由，
  代码会拒绝把冲突值当作注册入口（设了也不会遮蔽原路由，但那一键注册就不可用）。

等价的手动方式（脚本化运维用）：

```bash
curl -X POST "https://cf-workers-tgdnskiller.<子域>.workers.dev/admin/set" \
  -H "X-Admin-Secret: $ADMIN"

# 指定地址
curl -X POST "https://cf-workers-tgdnskiller.<子域>.workers.dev/admin/set?url=https://example.com/webhook" \
  -H "X-Admin-Secret: $ADMIN"
```

`setWebhook` 会自动带上 `secret_token`（若配置了 `WEBHOOK_SECRET`）与
`allowed_updates: ["message","edited_message","my_chat_member","callback_query"]`。

核对 / 撤销：

```bash
curl "https://.../admin/info" -H "X-Admin-Secret: $ADMIN"
curl "https://.../admin/del"  -H "X-Admin-Secret: $ADMIN"
```

### 7. 让 Bot 进入群组

把 Bot 拉进群，**赋予「删除消息」+「封禁用户（restrict）」权限**。未授权时 Bot 完全静默。

---

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `BOT_TOKEN` | 是 | — | Bot Token（用 secret 写入）。缺失时 webhook 返回 `500 {"ok":false,"error":"missing BOT_TOKEN"}`，不会崩溃 |
| `KEYWORD_PATTERN` | 否 | `DNS泄[露漏]` | 正则源串（不含斜杠）。默认同时匹配「DNS泄露」与错别字「DNS泄漏」。长度 > 256 或编译失败时降级为字面量包含匹配，并 `console.warn` |
| `KEYWORD_FLAGS` | 否 | `i` | 只接受 `i`/`u`/`s`，非法字符被丢弃；缺省 `i`，所以 `dns泄露` / `dns泄漏` 也命中 |
| `KEYWORD_LABEL` | 否 | 空 | 提醒文案里显示的「病因」；留空则用 `KEYWORD_PATTERN` 原文，但 `KEYWORD_PATTERN` 仍是默认正则 `DNS泄[露漏]` 时显示为 `DNS泄露`（避免群里出现正则原文） |
| `TZ_NAME` | 否 | `Asia/Shanghai` | 每日计数分界时区（IANA 名，非法自动回退默认值） |
| `BASE_MUTE_MINUTES` | 否 | `5` | 第 1 次违规的禁言分钟数（正整数，非法回落 5）。之后每次翻倍 |
| `MUTE_MAX_MINUTES` | 否 | `0` | 单次额外上限（分钟），`0` = 不限。实际上限仍受「本地当日 23:59:59」约束 |
| `PERM_CACHE_TTL` | 否 | `60` | per-chat 权限检查结果缓存秒数，`0` 关闭缓存 |
| `WATCH_EDITS` | 否 | `false` | `true` 时 `edited_message` 也走同一流程 |
| `NOTICE_TEMPLATE` | 否 | 见下 | 支持 `{user}` `{id}` `{reason}` `{courses}` `{minutes}` `{actual_minutes}` `{action}` `{punish}` `{until}` |
| `WEBHOOK_SECRET` | 否 | 空 | 非空时校验 `X-Telegram-Bot-Api-Secret-Token`，不匹配直接 403 |
| `ADMIN` | 否 | 空 | 一值两用：① `/admin/*` 的密钥（`X-Admin-Secret` 头或 `?secret=`）；② 浏览器快捷注册路径 `/值`。为空时两项功能都关闭（`/admin` 一律 404） |

默认提醒模板（原文，三行模板渲染出四行，标签加粗）：

```
👤 <b>患者</b>: {user}(<code>{id}</code>)
📋 <b>诊断</b>: 急性 {reason} 综合征
{punish}
```

占位符一览：

| 占位符 | 内容 | 备注 |
|---|---|---|
| `{user}` | `<a href="tg://user?id=...">显示名</a>` | 已含链接，模板里不要二次包裹 |
| `{id}` | 纯数字用户 ID | 默认模板自己套了 `<code>`，客户端点按可复制 |
| `{reason}` | 病因文案（`KEYWORD_LABEL`；缺省用 `KEYWORD_PATTERN` 原文，默认正则时为 `DNS泄露`） | 替换前做 HTML 转义 |
| `{courses}` | 疗程数 = **理论分钟 ÷ `BASE_MUTE_MINUTES`**（5/10/20/40 → 1/2/4/8） | 与当日第几次无关，只跟时长走 |
| `{minutes}` | **理论**禁言分钟数（本档应禁多久，5/10/20/40…） | 不被日界截断影响 |
| `{actual_minutes}` | 被本地日界截断后**实际**生效的分钟数 | 只在 23:59:59 截断时才与 `{minutes}` 不同 |
| `{action}` | 普通成员 `已删除消息并强制住院` / 管理员 `已删除消息，本院职工免住院` | 派生值（默认模板已不使用，留给自定义） |
| `{punish}` | 普通成员两行（`💊 <b>处方</b>` + `⏱ <b>疗程</b>`）/ 管理员两行（`💊 <b>处方</b>` 记入病案 + `⏱ <b>疗程</b>` 本应N个疗程） | 派生值，自带 emoji、加粗与换行 |
| `{until}` | 解禁时刻 `HH:MM`（按 `TZ_NAME` 渲染） | 跨日已被截断，所以永远是当天时刻 |

两种身份的实际渲染（上海时间 10:00 的第 2 次命中）：

普通成员：

```
👤 患者: 杨幂的脚 CM(6946996027)
📋 诊断: 急性 DNS泄露 综合征
💊 处方: 禁言2个疗程
⏱ 疗程: 10分钟（10:10 自动出院）
```

管理员/群主（本身不禁言）：

```
👤 患者: 杨幂的脚 CM(6946996027)
📋 诊断: 急性 DNS泄露 综合征
💊 处方: 记入病案，免予禁言
⏱ 疗程: 本应2个疗程（10分钟）
```

- 占位符替换进去的**数据**会做 HTML 转义；模板本身可以写 HTML
- 未知占位符原样保留（方便写 `{foo}` 之类的说明文字）
- 旧占位符（`{user}` `{id}` `{reason}` `{courses}` `{minutes}` `{actual_minutes}`）全部继续可用，老的自定义模板不会被打死
- 想同时显示理论/实际时长，可以自定义成 `禁言{courses}个疗程（计划{minutes}分钟，实际{actual_minutes}分钟，{until} 解禁）`

自定义示例：

```toml
NOTICE_TEMPLATE = "患者: {user}(<code>{id}</code>)\n因{reason}犯病，禁言{courses}个疗程（计划{minutes}分钟，实际{actual_minutes}分钟）"
```

---

## 时长与疗程规则

时长与文案是两个独立口径，别混着算：

- **时长**：第 n 次 = `BASE_MUTE_MINUTES × 2^(n-1)`，即 5 / 10 / 20 / 40 / 80 / 160…，**没有 20 分钟封顶**。
- **硬上限**：禁言不跨本地日期边界，`until_date = min(now + 理论时长, TZ_NAME 下的当日 23:59:59)`。
- **安全下限**：若结果距当前不足 60 秒，抬到 `now + 60` —— Telegram 把距当前 <30 秒的 `until_date` 视为**永久禁言**，宁可极端情况下略微越过午夜，也不能把用户永久封掉。
- **疗程数** = 理论分钟 ÷ `BASE_MUTE_MINUTES`（5/10/20/40 → 1/2/4/8…），与当日第几次无关，也与是否被截断无关。

| 当日第几次 | 理论禁言 | 实际 until_date | 提醒文案 |
|---|---|---|---|
| 1 | 5 分钟 | now + 5min | 禁言1个疗程 |
| 2 | 10 分钟 | now + 10min | 禁言2个疗程 |
| 3 | 20 分钟 | now + 20min | 禁言4个疗程 |
| 4 | 40 分钟 | now + 40min（跨日则截到 23:59:59） | 禁言8个疗程 |
| 5 | 80 分钟 | 同上 | 禁言16个疗程 |

以上海时区 23:40 触发第 4 次为例：理论 40 分钟，但 23:40 + 40min 已跨日，于是 `until_date` 截到当日 `23:59:59`（实际约 19 分钟），卡片里的 `💊 处方` 仍是「禁言8个疗程」、`⏱ 疗程` 仍是理论值 40 分钟，而括号里的解禁时刻是 `23:59`（真实生效的截止点）。想按实际时长展示就把模板改成 `{actual_minutes}`。

上表「提醒文案」列指的是卡片里的 `💊 处方` 行：普通成员为「禁言N个疗程」，管理员/群主为「记入病案，免予禁言」+「本应N个疗程」（见上一节两种身份对照）。

次日 `day` 变化 → 计数从 1 重新开始 → 5 分钟 / 1 个疗程。

---

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/` `/webhook` `/tg` | Telegram webhook 入口，恒返回 200 `{"ok":true}`（token 缺失 500 / 签名不符 403） |
| `GET` | `/` | 极简 HTML 状态页 |
| `GET` | `/healthz` | `{"ok":true,"ts":<unix秒>}` |
| `GET`/`POST` | `/<ADMIN 的值>` | 浏览器一键注册 webhook，返回 HTML 结果页（`ADMIN` 为空时该路径不存在） |
| `*` | `/admin/me` | 代理 `getMe` |
| `*` | `/admin/info` | 代理 `getWebhookInfo` |
| `*` | `/admin/set` | `setWebhook`，默认 `https://<当前origin>/`，可 `?url=` 覆盖 |
| `*` | `/admin/del` | `deleteWebhook` |
| `*` | `/admin/stats?chat_id=&day=` | 当日违规排行（top 20）+ 合计 |
| `*` | `/admin/reset?chat_id=&user_id=&day=` | 删除该用户记录（省略 `day` 则清空全部日期） |

`/admin/*` 鉴权失败返回 401，未配置 `ADMIN` 返回 404。状态页只显示「ADMIN 快捷注册：已启用/未配置」，不显示其值。

---

## 数据库

`violations` 主键 `(chat_id, user_id, day)`，计数通过原子 upsert 完成：

```sql
INSERT INTO violations (chat_id, user_id, day, count, user_name, username, first_seen, last_seen)
VALUES (?, ?, ?, 1, ?, ?, ?, ?)
ON CONFLICT(chat_id, user_id, day) DO UPDATE SET
  count = count + 1,
  user_name = excluded.user_name,
  username  = excluded.username,
  last_seen = excluded.last_seen
RETURNING count;
```

`handled_updates` 用 `INSERT OR IGNORE` + `meta.changes === 0` 判定重复投递。

因为 `day` 是本地日期字符串，跨天后主键不同 → 计数自动从第 1 次（5 分钟）重新开始，
数据库里不需要任何定时清理任务。

---

## 本地开发与自检

```bash
cp .dev.vars.example .dev.vars       # 填入真实 BOT_TOKEN
npx wrangler d1 execute dns_killer --local --file=./migrations/0001_init.sql
npx wrangler d1 execute dns_killer --local --file=./migrations/0002_mute_interaction.sql
npx wrangler dev                     # 本地起服务，配合 ngrok/cloudflared 对外暴露

npm run check                        # 所有 src 文件 node --check 语法校验
npm test                             # node:test 用例（含 QA 主套），无需联网
npm run dry-run                      # wrangler deploy --dry-run 打包校验（不发布）
```

真实群测试建议顺序：

1. `/admin/me` 确认 token 有效；
2. 群里发一条 `DNS泄露`，确认删消息 + 禁言 5 分钟 + 提醒「1个疗程」；
3. 再发两条，确认变 10 分钟 /「2个疗程」、20 分钟 /「3个疗程」（疗程数是序号，不是分钟除 5）；
4. 用 `/admin/stats?chat_id=<群ID>` 核对计数；
5. 给测试账号发一条普通消息，确认 Bot 完全无动作（零 API 调用、零 D1 写入）。

---

## 常见问题

**Bot 完全没反应？**
1. `/admin/info` 看 `last_error_message`；2. 确认 webhook URL 可达；3. 确认 Bot 是管理员且有「删除消息」「封禁用户」权限；4. `npx wrangler tail` 看日志（无权限时只会打一行 `no rights in chat ...`）。

**提醒发出去了但没禁言？**
只有一种情况是正常的：**倒霉的人是管理员/群主** —— 代码会删消息、计数、发提醒，但跳过禁言（Telegram 不允许禁言管理员），日志里是 `privileged=true muted=false`。普通成员不会出现这种组合：`restrictChatMember` 失败时只记 `console.error`、失效权限缓存，并**跳过**提醒（不谎报）。

**被禁言后立刻恢复？**
检查群默认权限与 Bot 自身权限；代码已固定使用「独立权限」模式（`use_independent_chat_permissions: true` + 14 项权限全 `false`）。

**想放宽/收紧判定？**
`KEYWORD_PATTERN` 支持任意正则，例如 `(^|\\s)DNS\\s*泄[露漏]|dnsleak`（默认值 `DNS泄[露漏]` 已覆盖「泄露」与错别字「泄漏」）；改动后 `npx wrangler deploy` 即生效。正则写错 Bot 也不会挂：会自动降级为字面量匹配，并在状态页标注「已降级」。

**计数为什么不是按 UTC 归零？**
`day` 用 `TZ_NAME`（默认 `Asia/Shanghai`）的本地日期，用 `Intl.formatToParts` 计算，不依赖 Worker 机器的时区。

