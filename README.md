# TG Two-Way Bot — Telegram 双向客服机器人

作者：TG https://t.me/ziixiix

一个跑在 Cloudflare Workers 上的双向联系机器人。用户私聊机器人发消息，消息会自动转发到你的管理群里、按用户一人一个话题分开；你在话题里直接回复，用户那边就收到机器人的回信，就像在和真人客服聊天。适合做客服、投稿、联系站长这类「让别人能找到你、又不用暴露私人账号」的场景。

不需要服务器，Cloudflare 免费版就够。

## 它能做什么

- **一人一个话题**：每个用户的消息进管理群里以他名字命名的话题，多个用户同时来聊也不会串。
- **双向转发**：文字、图片、视频、文件、语音、贴纸等都能转；管理员在话题里的回复会原样发回给用户。
- **编辑同步**：用户或管理员编辑一条已发送的消息，另一侧的副本会跟着改（文字、媒体说明、替换媒体都行）。
- **用户主页按钮**：每个话题的第一张资料卡片上有「👤 查看用户主页」按钮，按用户 ID 打开主页——对方没设 @用户名也能点开看资料。
- **资料更新提醒**：用户改了昵称或用户名，话题里会发一张更新卡片，并同步改话题名。
- **封禁**：在话题里发 `/ban` 就封当前用户，也可以用 ID 或 @用户名封；封了的人发什么都不会再转发。
- **屏蔽词过滤**：设好屏蔽词后，命中词的用户消息直接拦下，不进管理群。
- **自动封禁**：可以设「N 分钟内命中屏蔽词 M 次就自动封禁」，防刷屏和广告号。
- **分级命令菜单**：普通用户在机器人里只看得到 `/start`、`/help`；管理命令菜单只对管理群的管理员显示。在私聊里发管理命令会被拦截，不会当成消息转发。
- **统计**：`/stats` 看注册用户数、封禁数、屏蔽词数量和过滤 / 自动封禁状态。

## 架构

```
用户 ──私聊──► 机器人（Cloudflare Worker ＋ KV）──► 管理群 · 用户专属话题
管理员在话题里回复 ──► 机器人 ──► 原样发回给用户
```

- 全部逻辑就一个 `worker.js`，消息的对应关系、用户资料、封禁名单和设置都存在 Cloudflare KV 里。
- 机器人是管理群的管理员，所以能收到群里的全部消息（管理员身份不受 BotFather 隐私模式限制）。

## 快速开始

### 1. 准备工作

你需要：

- 一个 Telegram 账号。
- 一个 Cloudflare 账号（免费版就够）。
- 一个开启了话题（Topics）的 Telegram 群，当管理群用（下面第 3 步建）。

### 2. 创建 Telegram 机器人

1. 在 Telegram 里打开 [@BotFather](https://t.me/BotFather)，发 `/newbot`，按提示起个名字和用户名。
2. 记下它给你的 **BOT_TOKEN**（一长串 `数字:字母`）。

### 3. 建管理群，拿到 ADMIN_CHAT_ID

1. 新建一个 Telegram 群（成员先只有你自己就行）。
2. 群设置里开启**话题（Topics）**，群会变成论坛模式。
3. 把机器人拉进群，并设为**管理员**（给它发消息、置顶、管理话题的权限）。
4. 在群里随便发一条消息。
5. 在浏览器打开下面这个地址（把 `<BOT_TOKEN>` 换成你的），在返回内容里找 `"chat":{"id":-100xxxxxxxxxx}`，那串 `-100` 开头的数字就是 **ADMIN_CHAT_ID**，记下来：
   ```
   https://api.telegram.org/bot<BOT_TOKEN>/getUpdates
   ```
   注意：这一步要在设置 webhook（第 5 步）**之前**做，设了 webhook 之后 getUpdates 就拿不到数据了。

### 4. 部署 Cloudflare Worker

1. 登录 Cloudflare Dashboard → **Workers & Pages** → **Create** → 选 **Worker**，起个名字（比如 `tgbot`），点 **Deploy**。
2. 点 **Edit code**，把本仓库的 `worker.js` 全部内容粘贴进去，点 **Deploy**。
3. 创建 KV 命名空间：左侧 **Workers & Pages** → **KV** → **Create a namespace**，名字随便起（比如 `BOT_DATA`）。
4. 绑定 KV：回到你的 Worker → **Settings** → **Variables** → **KV Namespace Bindings** → **Add binding**，变量名必须填 `BOT_DATA`，选刚才创建的命名空间，点 **Deploy**。
5. 设置环境变量（同一页 **Variables** → **Environment Variables**，点 **Add variable**）：
   - `BOT_TOKEN`（密钥）：第 2 步得到的机器人 token。
   - `WEBHOOK_SECRET`（密钥）：自己随便想一个随机字符串（比如用密码生成器生成 16 位以上），下一步设置 webhook 时要用同一个。
   - `ADMIN_CHAT_ID`（文本）：第 3 步得到的 `-100` 开头的群 ID。
   - 点 **Deploy** 保存。

### 5. 设置 webhook

让 Telegram 把消息推给 Worker。把下面命令里的三处换成你自己的值，在终端里执行一次：

```bash
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://<你的Worker地址>/","secret_token":"<WEBHOOK_SECRET>","allowed_updates":["message","edited_message","callback_query"]}'
```

- 你的 Worker 地址形如 `https://tgbot.<你的子域名>.workers.dev`（子域名在 Cloudflare Dashboard 的 Workers 页面能看到），填根地址就行，后面不要加路径。
- `allowed_updates` 里的 `edited_message` 不要漏：漏了它，Telegram 不会推送编辑事件，编辑同步就不工作。（Worker 本身有自检，第一次收到消息时发现漏了会自动补上，但一次设对最省事。）
- 返回 `{"ok":true,...}` 就是成功。

### 6. 注册命令菜单

在管理群里给机器人发一条 `/setmenu`。它会给普通用户注册 `/start`、`/help` 两个命令，给管理群的管理员注册完整的管理菜单。

也可以在浏览器打开 `https://<你的Worker地址>/setup?secret=<WEBHOOK_SECRET>` 完成同样的注册。

### 7. 验证

1. 打开 `https://<你的Worker地址>/`，应该看到 `Telegram two-way bot is running`。
2. 用另一个账号（或让朋友）给机器人私聊发一条消息，管理群里应该多出一个以对方名字命名的话题，里面有他的资料卡片和这条消息。
3. 在话题里回复一句，对方应该能收到。

## 常用命令

### 用户命令（私聊机器人）

| 命令 | 说明 |
| --- | --- |
| `/start` | 开始使用 |
| `/help` | 使用说明 |

### 管理命令（只在管理群里用，且只有群管理员能用）

| 命令 | 说明 |
| --- | --- |
| `/help` | 管理指令列表 |
| `/stats` | 查看机器人统计（注册用户数、封禁数、屏蔽词数量、过滤与自动封禁状态） |
| `/ping` | 检查机器人状态 |
| `/ban` | 封禁用户：在话题里直接发 = 封当前话题的用户；在总群里发要带 ID 或 @用户名，如 `/ban 123456789` |
| `/unban` | 解除封禁（用法同上） |
| `/banned` | 查看封禁名单 |
| `/addword <词>` | 添加屏蔽词 |
| `/delword <词>` | 删除屏蔽词 |
| `/words` | 查看屏蔽词 |
| `/filter_on` / `/filter_off` | 开启 / 关闭关键词过滤 |
| `/autoban` | 查看自动封禁设置 |
| `/autoban_set <时间窗> <次数>` | 设置自动封禁规则，如 `/autoban_set 10m 3` = 10 分钟内命中 3 次自动封禁 |
| `/autoban_on` / `/autoban_off` | 开启 / 关闭自动封禁 |
| `/autoban_reset` | 清空某用户的命中记录，如 `/autoban_reset 123456789` 或 `/autoban_reset @用户名` |
| `/setmenu` | 刷新命令菜单 |

## 环境变量表

### Worker（Cloudflare 侧）

| 变量名 | 类型 | 说明 | 重要程度 |
| --- | --- | --- | --- |
| `BOT_TOKEN` | 密钥 · 字符串 | Telegram 机器人的 token（@BotFather 创建机器人后得到） | 必填 |
| `WEBHOOK_SECRET` | 密钥 · 字符串 | Webhook 密钥，自己随便设一个随机字符串；设置 webhook 时 `secret_token` 要填同一个 | 必填 |
| `ADMIN_CHAT_ID` | 文本 · 整数 | 管理群的 chat_id（`-100` 开头）；机器人只处理这个群里的管理命令和话题回复 | 必填 |
| `BOT_DATA` | KV 命名空间绑定 | Cloudflare KV 命名空间，用来存用户资料、话题对应关系、封禁名单、屏蔽词和消息编辑对应关系；绑定时的变量名必须叫 `BOT_DATA` | 必填 |

这个机器人没有服务器端，就这一组变量。

## 脱敏说明

这个仓库是开源版，里面没有任何真实密钥和个人信息：

| 脱敏项 | 开源版的样子 | 你需要做的事 |
| --- | --- | --- |
| 所有密钥和群 ID（`BOT_TOKEN`、`WEBHOOK_SECRET`、`ADMIN_CHAT_ID`） | 本来就不在代码里，全部走环境变量 | 按上面的变量表填你自己的值，不要写进代码、不要提交到 Git |
| 用户数据（用户资料、话题对应关系、封禁名单、屏蔽词、编辑对应关系） | 不在仓库里，运行时全部存在你自己的 Cloudflare KV 里 | 不需要做任何事 |
| 作者名 | TG https://t.me/ziixiix | — |

除此之外代码完整，没有删功能、没有留后门，可接受审查。

## 已知限制

- **删除消息不能同步**：Telegram 不给机器人推送「消息被删除」的通知，对方删了消息，你这边的副本删不掉。这是 Telegram 的平台限制，所有机器人都一样。
- **编辑同步只对部署后转发的消息有效**，且消息对应关系在 KV 里只存 3 天；Telegram 本身也只允许编辑约 48 小时内的消息，实际够用。
- **`tg://user?id=` 主页按钮**在官方 Telegram 客户端里点开是用户主页；能不能直接给他发私聊，还要看对方的隐私设置（通过机器人的话题回复不受影响）。

## 安全提醒

- **BOT_TOKEN 就是机器人的全部权限**。不要把它发到公开的地方；万一泄漏，去 BotFather 发 `/revoke` 换一个新的，再把 Worker 的环境变量和 webhook 一起更新。
- **管理命令只认管理群 + 群管理员**：不是群管理员的人在群里发管理命令不会执行；用户在私聊里发管理命令会被拦截，不会转发、更不会执行。不要把不信任的人设为管理群管理员。
- **封禁是永久生效的**，写进 KV 就一直封着，只能用 `/unban` 手动解除。
- **屏蔽词过滤只拦用户发来的消息**，管理员在话题里的回复不受影响。

## 开源协议

MIT License，详见 [LICENSE](LICENSE)。

作者：TG https://t.me/ziixiix
