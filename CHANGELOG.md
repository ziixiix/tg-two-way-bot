# 更新日志

作者： [TG @ziixiix](https://t.me/ziixiix)

## v1.3.2

- 被封用户回复节流统一：手动封禁、触发屏蔽词封禁、关话题封禁后，用户再发消息时机器人回「你目前无法向此机器人发送消息。」，改为 10 分钟内最多回一次，和反广告封禁的申诉入口节流一致，不再逐条对刷回复。节流记录存 D1，不吃 KV 写额度。

## v1.3.1

- D1 改为必填：未绑定 `BOT_DB` 时机器人拒绝处理更新、`/health` 明确报错，不再退回 KV。KV 免费版每天只有 1,000 次写入，聊天热数据（去重、消息对应关系、验证临时状态、反广告缓存）走 KV 很容易写爆；D1 免费版每天 10 万行写入。去掉 `STATE_BACKEND=kv` 逃生口与各处 KV 写托底，旧 KV 数据只读迁移回填，KV 只留设置、屏蔽词、封禁名单等低频数据。
- 还没绑 D1 的老用户升级前先建 D1 并以 `BOT_DB` 绑定；已绑的直接升级即可，数据自动回填不丢。
- `/antispam` 面板存储行改为「数据存储：D1 数据库（必填）」；中英文 README、Fork 部署 FAQ、`wrangler.toml` 注释同步。

## v1.3.0

- 聊天热数据迁 D1：去重改 D1 原子写入，消息对应关系、用户资料与状态、刷屏计数、验证临时状态入 D1，用户状态一次查询、配置内存缓存。绑 D1 后正常聊天几乎零 KV 读写，免费版 KV 写额度不再被聊天吃掉。
- 旧数据在用户首次发消息时自动从 KV 回填 D1，消息对应关系双读过渡（部署前 3 天内的消息编辑同步不断）；没绑 D1 或设置 `STATE_BACKEND=kv` 时自动退回 KV，功能不变。
- `/stats` 注册用户数改为 D1 + KV 合并计数（按 ID 去重），迁移期间数字不缩水。

## v1.2.0

- 接入三个反广告平台（LOLS、神膠 GKY、Combot CAS 可选密钥），`/antispam` 面板切换四档拦截强度；被标记静默封禁并给一次滑动验证申诉机会，管理群按钮审核，通过加白名单。查询缓存与申诉记录存 D1（`BOT_DB`，可选绑定，不绑退回 KV），额度优化：只查新用户、结果长缓存、表情回应跳过去重写入。
- 新部署自动配置默认屏蔽词（28 个）并通知一次；面板可按组勾选 7 组屏蔽词预设。
- 表情回应双向同步；`/help` 与菜单新增 `/antispam - 反广告拦截强度🛡️`，`/stats` 新增广告拦截一行。
- 三种部署方式按推荐顺序重排：方式一 Fork 一键同步部署（新增 `wrangler.toml`）→ 方式二手动粘贴部署 → 方式三 AI 部署（附可整段复制的提示词）。
- 新增老用户升级方案：手动重新粘贴 / Fork 点 Sync fork / 手动转 Fork 连现有 Worker，数据不丢，菜单与 webhook 自动刷新。

## 2026-12-20：静默封禁与封禁详情，移除自动封禁配置

- 移除自动封禁整套指令（`/autoban_set`、`/autoban_reset`、`/autoban_on`、`/autoban_off`）：关键词过滤开启即命中屏蔽词永久封禁，关闭则不检测。
- 新增静默封禁 `/silent_ban_on`、`/silent_ban_off`；每次封禁记录时间、原因与原文，`/banned` 分页看名单、带 ID/用户名看详情。
- 管理群发不存在的指令统一回复「没这个指令，点左下角菜单或发 /help 查看全部指令。」；用户端只有 `/start` 一个指令。

## 2026-12-10：话题反复重建的大 Bug

**现象**：用户每发一条消息，管理群就新建一个话题，一分钟能刷出六七个同名话题，General 里连刷重建通知。

**原因**：机器人判断“消息是不是被悄悄送到 General”的检查太严——`copyMessage` 有时不回话题 ID，`Number(undefined)` 是 `NaN`，`NaN` 跟任何话题 ID 都不相等，于是每条消息都被误判为“话题丢了”，触发重建。

**修复**：只有回来的话题 ID 明确存在、而且跟要发的不一样时，才算送错了、才重建；没回 ID 就按成功算。另外加了 60 秒重建节流，话题真删了也只重建一次，不会连刷。

---

# English

## v1.3.2

- Unified throttling for replies to banned users: after a manual ban, a blocked-word ban or a topic-close ban, the bot's "你目前无法向此机器人发送消息。" reply is now sent at most once every 10 minutes, matching the anti-spam ban appeal notice, instead of replying to every message. Throttle state lives in D1 and uses no KV write quota.

## v1.3.1

- D1 is now required: without a `BOT_DB` binding the bot refuses to process updates and `/health` reports the missing binding; there is no KV fallback. KV's free plan allows only 1,000 writes/day, which chat hot data (dedup, message mappings, verification temp state, anti-spam cache) burns through fast; D1's free plan allows 100k row writes/day. Removed the `STATE_BACKEND=kv` escape hatch and all KV write fallbacks; legacy KV data is read-only for migration backfill, and KV now only holds low-frequency data such as settings, blocked words and the ban list.
- Existing deployments without D1 must create and bind one as `BOT_DB` before upgrading; deployments already on D1 upgrade as-is with automatic backfill.
- The `/antispam` panel storage line now reads "D1 数据库（必填）"; both READMEs, the Fork deployment FAQ and `wrangler.toml` comments are in sync.

## v1.3.0

- High-frequency chat data moves to D1: atomic dedup writes, message mappings, user profiles and state, spam counters and verification temp state in D1, user state fetched in one query, config cached in memory. With D1 bound, normal chatting uses almost zero KV reads/writes, so the free-plan KV write quota is no longer consumed by chatting.
- Existing data is backfilled from KV to D1 on each user's first message, and message mappings are dual-read during the transition (edit sync keeps working for messages from the 3 days before upgrading); without a D1 binding, or with `STATE_BACKEND=kv`, everything falls back to KV with identical behavior.
- `/stats` registered-user count now merges D1 + KV (deduplicated by ID) so the number doesn't shrink during migration.

## v1.2.0

- Three anti-spam platforms (LOLS, GKY, Combot CAS with optional key) with a four-level `/antispam` strength panel; flagged users are silently banned with one slider-verified appeal reviewed by admin buttons, and approvals are whitelisted. Query cache and appeals live in D1 (`BOT_DB`, optional binding, KV fallback), with quota optimizations: new users only, long-lived cache, reactions skip the dedup write.
- Fresh deployments seed a default blocked-word list (28 words) with a one-time notice; the panel toggles 7 preset word groups.
- Two-way reaction sync; `/help` and the menu gain `/antispam`, and `/stats` gains an anti-spam line.
- Three deployment options in recommended order: Option one Fork with one-click sync updates (new `wrangler.toml`) → Option two manual paste → Option three AI deployment (with a copy-paste prompt).
- Added an upgrade guide for existing deployments: re-paste manually / Sync fork / switch from manual to Fork on the existing Worker, with data intact and menu/webhook auto-refresh.

## 2026-12-20: silent ban and ban details; auto-ban configuration removed

- Removed the whole auto-ban command set (`/autoban_set`, `/autoban_reset`, `/autoban_on`, `/autoban_off`): with keyword filtering on, a blocked-word hit permanently bans; with it off, nothing is checked.
- Added silent ban (`/silent_ban_on`, `/silent_ban_off`); every ban records time, reason and original message, and `/banned` pages the list or shows details by ID/username.
- A nonexistent command in the admin group gets one uniform reply pointing to the menu and `/help`; regular users only have `/start`.

## 2026-12-10: topic rebuild loop (major bug)

**Symptom**: every message from a user created a new topic in the admin group — six or seven same-named topics within a minute, with rebuild notices flooding General.

**Cause**: the check for "was this message silently delivered to General instead of the topic" was too strict — `copyMessage` sometimes returns no topic ID, `Number(undefined)` is `NaN`, and `NaN` never equals any topic ID, so every message was misread as "topic lost" and triggered a rebuild.

**Fix**: only treat it as a misdelivery when the returned topic ID is present AND different from the requested one; a missing topic ID now counts as success. Plus a 60-second rebuild throttle, so a genuinely deleted topic is rebuilt only once instead of once per message.
