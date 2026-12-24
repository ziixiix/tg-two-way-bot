# TG 双向机器人 · Fork 部署常见卡点

**点 GitHub 授权后回到 Cloudflare 主页，是不是失败了？**
没有，这只是授权完成，还没连上仓库。重新进你的 Worker → 设置 → 往下滑到「构建」→ Git 存储库，再点一次 GitHub，这次就能选仓库了。选你自己 Fork 的仓库（你账号下的 tg-two-way-bot，不是原仓库），生产分支 `main`，根目录 `/`，构建命令留空，部署命令填 `npx wrangler deploy`，保存。

如果再点 GitHub 还是跳回主页、或者仓库列表是空的，是授权时没勾上 Fork 仓库：GitHub 头像 → Settings → Applications → Installed GitHub Apps → Cloudflare Workers and Pages → Configure，在 Repository access 里勾上你的 Fork 仓库保存，再回 Cloudflare 重复上面步骤。

**wrangler.toml 是什么，要改什么？**
它是 Fork 仓库根目录里的配置文件，告诉 Cloudflare「部署到哪个 Worker、绑定哪个数据库」，不是机器人代码。老用户从手动部署切到 Fork 时，把你现有的值填进去：

- `name`：和你现有 Worker 的名字一模一样（改 toml 里的 name，不要改 Worker 的名）
- `ADMIN_CHAT_ID`：你现在管理群的 ID
- KV 的 `id`：填你正在用的那个 KV 的 ID（一长串 32 位字母数字），不是命名空间名字；不要新建 KV，新建的是空库，连上去数据看起来就像丢了
- D1 的 `database_name` / `database_id`：填你现有的 D1 名字和 ID
- 所有值都填在英文双引号 `" "` 里面，只换引号中间的内容；只有 `workers_dev = true` 不加引号
- `BOT_TOKEN`、`WEBHOOK_SECRET` 等密钥不要写进这个文件，它们一直存在 Cloudflare 后台的 Variables 里，更新不会动它们

具体能改哪几行（按当前 wrangler.toml 的行号）？只改引号里的值，只改这 5 行，其他一律不动：

- 第 12 行 `name`：改成你现有 Worker 的名字；全新部署、还没建 Worker 的可以保持 `"tgbot"` 不动，部署时就按这个名建
- 第 19 行 `ADMIN_CHAT_ID`：你管理群的 ID，`-100` 开头那串
- 第 25 行 `id`：KV 命名空间的 ID（32 位那串，不是名字）
- 第 32 行 `database_name`：你 D1 数据库的名字
- 第 33 行 `database_id`：D1 的 ID（带横杠的 UUID 那串）

D1 是必填的，第 30–33 行整段不能删（KV 免费写入额度太小，聊天热数据必须走 D1，未绑定机器人不处理消息）。不能改的：`main`、`compatibility_date`、`workers_dev`、两个 `binding` 的值（`BOT_DATA` / `BOT_DB` 是代码里写死的绑定名，改了就找不到数据库）、`[vars]` 和 `[[...]]` 标题行、等号左边的键名。`#` 开头的是注释，改不改都不影响，不用管。

**老用户升级会丢数据吗？**
不会。连的是同一个 Worker，地址、webhook、密钥、KV/D1 里的数据全都不变，只是以后更新不用手动粘贴代码。保存构建设置后，去 GitHub 给 main 推一次提交（或点 Sync fork）才会触发部署，回 Cloudflare 看 Worker 的 Deployments 页构建成功就是切好了。Sync fork 时如果提示 wrangler.toml 冲突，保留你自己填的那份值。

**一个仓库能跑多个机器人吗？**
能，不用建分支。Cloudflare 创建时默认用仓库的默认分支 `main`，新分支在创建时看不见是正常的；而且分支路线以后每次更新都要逐个分支合并，很麻烦。正确做法是同一个仓库、同一个 `main`，靠 wrangler.toml 里加 env 区分多个机器人。

原理先说清：数据不在仓库里，存在各自的 KV / D1 里，更新部署只换代码，不会删数据。真正会串数据的是两个机器人共用同一个 KV，所以每个机器人必须有自己独立的 KV（和 D1），绑定名都叫 `BOT_DATA` 没关系，ID 不同就行。

步骤：

1. 在 Cloudflare 新建第二个 KV 命名空间和第二个 D1 数据库（D1 必填，每个机器人一个），记下 ID。
2. 在你 Fork 仓库 main 分支的 wrangler.toml 末尾加一段（第一个机器人的配置不用动）：

```toml
[env.bot2]
name = "tgbot2"

[env.bot2.vars]
ADMIN_CHAT_ID = "-100第二个管理群ID"

[[env.bot2.kv_namespaces]]
binding = "BOT_DATA"
id = "第二个KV的ID"

[[env.bot2.d1_databases]]
binding = "BOT_DB"
database_name = "第二个D1的名字"
database_id = "第二个D1的ID"
```

（D1 必填，最后一段不能删）

3. Cloudflare 里新建一个 Worker，名字填 `tgbot2`（要和上面 name 一致），先 Deploy 占位；然后进这个 Worker → 设置 → 构建 → Git 存储库，连接同一个 Fork 仓库，生产分支选 `main`，部署命令改成 `npx wrangler deploy --env bot2`。
4. 在 tgbot2 这个 Worker 的 Settings → Variables 里单独填第二个机器人的 `BOT_TOKEN`、`WEBHOOK_SECRET` 等密钥，密钥存在 Cloudflare 后台，不进仓库，更新也不会被覆盖。
5. 把第二个机器人的 webhook 指向 tgbot2 的地址，第二个机器人拉进第二个管理群设管理员（只开「管理话题」）。

注意第 3 步部署命令千万别漏 `--env bot2`，漏了就会部署成第一个机器人、覆盖它。以后上游更新，你在 GitHub 点一次 Sync fork，两个 Worker 都会自动重新部署，各用各的 KV，数据互不影响也不会丢。之前建的那个分支删掉或放着不管都行。
