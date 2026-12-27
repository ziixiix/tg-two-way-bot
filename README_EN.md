 [简体中文](README.md) | [English](README_EN.md)

# TG Two-Way Bot

Author: TG [@ziixiix](https://t.me/ziixiix)

A two-way contact bot running on Cloudflare Workers. Users message the bot in private chat, and their messages are automatically forwarded to your admin group, separated into one forum topic per user. When you reply inside a topic, the user receives the bot's reply, just like chatting with a real support agent. Great for customer support, submissions, or contacting a site owner — letting people reach you without exposing your personal account.

No server needed; the Cloudflare free plan is enough.

## What it can do

- **One topic per user**: each user's messages arrive in the admin group as a topic named after them, so multiple users chatting at once never get mixed up.
- **Two-way forwarding**: text, photos, videos, files, voice messages, stickers and more are forwarded; an admin's reply in a topic is sent back to the user as-is.
- **Reply / quote**: when an admin swipes right on a user's message in a topic and replies, the user sees it as a reply quoting their original message, and vice versa.
- **Edit sync**: when a user or admin edits a sent message, the copy on the other side is updated too (text, media captions, and media replacement all work).
- **Reaction sync**: when an admin reacts to a user's message in the topic, the same reaction appears on the original message on the user's side, and vice versa; removing a reaction syncs too (reactions show as coming from the bot — a Telegram Bot API limitation).
- **User profile button**: the first info card in each topic has a "👤 View user profile" button that opens the user's profile by ID — it works even if they haven't set a @username.
- **Profile update alerts**: when a user changes their display name or username, the topic gets an update card and the topic name is updated to match.
- **Topic self-healing**: if an admin deletes a user's topic, the bot automatically recreates it when that user messages again and keeps forwarding — no messages are lost (older versions silently dropped messages when the mapping broke).
- **Info card fault tolerance**: if sending the info card fails when a topic is created, it retries once and never blocks message forwarding; held messages replayed after verification are processed one by one, so one failure doesn't affect the rest.
- **Human verification (slider or quiz)**:unverified users (including users from before this feature launched) have their first private message held, and the bot sends a verification prompt with two side-by-side buttons. "🧩 滑动验证" (slider verification) opens the verification page with a slider puzzle (puzzle images are generated locally by the Worker from a random seed; the gap position exists only on the server and the page never sees the answer, and the result is sent back with a Telegram signature check, so scripts can't forge it); below the slider there is a "遇到问题？改用答题验证" (having trouble? switch to quiz) link that sends the quiz into the chat instead. "🧮 答题验证" (quiz verification) asks a three-number arithmetic question right in the chat (a ± b ± c = ?, answer within 0–20, four options to tap, the correct answer kept server-side only), entirely inside Telegram with no external network needed — the route to use when the verification page won't load on some networks. Questions expire after 5 minutes, a wrong answer brings a new question, and 3 wrong answers trigger a 1-minute cooldown shared with the slider. After passing, the verification messages (prompt and quiz) are deleted automatically and held messages are forwarded — nothing is lost. Verification is done once and never asked again.
- **New-user ack**: the first time a user sends a message, the bot replies "Message received, please wait, the admin will reply soon." It disappears automatically after 5 seconds.
- **Ban**: send `/ban` in a topic to ban that user, or ban by ID or @username; closing a topic equals `/ban` and reopening it equals `/unban`. Banned users' messages are never forwarded again; the bot replies "你目前无法向此机器人发送消息。" at most once every 10 minutes (the anti-spam ban appeal notice is throttled the same way). Every ban records the time, reason and original message; `/banned` pages through the list (20 per page) and `/banned <ID or @username>` shows the details.
- **Blocked-word filter**: on by default. With filtering on, a message containing a blocked word permanently bans that user (an admin lifts it manually with `/unban`); with filtering off, nothing is checked. There is no separate auto-ban switch or window/count configuration.
- **Silent ban**: with `/silent_ban_on`, a blocked-word ban sends no alerts at all (neither to the admin group nor to the banned user, and no topic is created for a new user); check ban records with `/banned`. `/silent_ban_off` restores the in-topic alert. Off by default.
- **Anti-spam platform checks**: on a new user's first contact, three anti-spam platforms are queried in parallel — LOLS (no key needed), GKY / 神膠 (public lookup page at gmeow.cc), and Combot CAS (bring your own key, see the environment table; without it only the first two are used). Send `/antispam` in the admin group for a strength panel with four levels: Off / Lenient (one platform flagging only alerts in the topic; two platforms flagging bans) / Standard (default: any platform flagging silently bans; only unverified new users are checked) / Strict (verified users are re-checked too). A flagged user gets the ban reason and an "apply to unban" button with one appeal chance: pass the slider verification, submit an explanation, and it is forwarded to the admin group where an admin taps Approve / Reject; approving unbans and whitelists them (platforms won't flag them again), rejecting keeps the ban with no second appeal. Results are cached (clean 7 days, flagged 30 days) so the same user isn't queried repeatedly, and any platform that can't be reached fails open instead of banning.
- **Default blocked words & preset groups**: a fresh deployment seeds a default blocked-word list (28 words) on first start and notifies the admin group once; review it with `/words` and adjust with `/addword` / `/delword`. Existing word lists are never overwritten. The lower half of the `/antispam` panel also has 7 preset word groups (crypto scams, TG ad blasts, gambling, fake part-time jobs, spam promo, adult spam, English ads) that admins toggle on/off as a whole group.
- **Spam mute**: off by default. Set "mute after N messages within M minutes" (default rule: 5 messages within 1 minute, 10-minute mute), with a customizable mute duration (omit it for a permanent mute). For people who spam without using blocked words; messages during a mute are silently dropped and the mute lifts automatically when it expires.
- **Tiered command menu**: regular users only see `/start` in the bot; the admin command menu is only visible to admins of the admin group. Admin commands sent in private chat are intercepted and never forwarded as messages. A user sending `/help` is silently dropped.
- **Menu auto-sync**: after a deploy that changes the command menu, the Worker re-registers the menu automatically on its next cold start — no need to run `/setmenu` manually.
- **Stats**: `/stats` shows a plain-text "Stats & Settings" view with seven items — registered users, banned users, blocked-word count, keyword filter, silent ban, anti-spam (current level and active platforms), spam mute. Spam mute shows its rule when enabled; disabled items just show "off".

## Architecture

```
User ──private chat──► Bot (Cloudflare Worker + KV + D1)──► Admin group · per-user topic
Admin replies in a topic ──► Bot ──► sent back to the user as-is
```

- All logic lives in a single `worker.js`. Low-frequency data — settings, blocked words, the ban list — is stored in Cloudflare KV.
- High-frequency chat data (dedup records, message mappings, user profiles and state, spam counters, verification temp state), plus the anti-spam query cache and unban appeals, live in a D1 database (binding name `BOT_DB`, **required**; tables are created automatically on first use, and existing user data is backfilled from KV on each user's first message). KV's free plan allows only 1,000 writes/day, which chat traffic burns through fast, so there is no KV fallback mode: without a D1 binding the bot refuses to process updates and `/health` reports the missing binding. D1's free plan allows 100k row writes/day; with it bound, normal chatting uses almost zero KV reads/writes and KV only holds low-frequency data such as settings, blocked words and the ban list.
- The bot is an admin of the admin group, so it receives all messages in the group (admin status is not limited by BotFather privacy mode).
- The human verification page is served by the Worker itself (`/verify`) and opened with an inline Web App button in the message — **no Mini App needs to be enabled in BotFather**, and no extra keys or services are required.

## Quick start

### 1. What you need

You need:

- A Telegram account.
- A Cloudflare account (the free plan is enough).
- A private Telegram group with Topics enabled, to use as the admin group (created in step 3).

### 2. Create a Telegram bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram, send `/newbot`, and follow the prompts to pick a name and username.
2. Note the **BOT_TOKEN** it gives you (a long `numbers:letters` string).

### 3. Create the admin group and get ADMIN_CHAT_ID

1. Create a new private Telegram group (just yourself as a member is fine).
2. In the group settings, enable **Topics** — the group becomes a forum.
3. Add the bot you created in step 2 (the one that will relay messages) to the group and make it an **admin** with only the "Manage topics" right enabled (creating topics requires it, and admin status lets the bot receive all messages in topics, unrestricted by privacy mode. Pin, ban users, delete messages and other rights are not needed — the bot never pins messages, and banning only records the user on its own list without kicking them).
4. Send any message in the group.
5. Open [@userinfobot](https://t.me/userinfobot) , tap the menu, choose My Forum, then select the admin group to get its ID.

### 4.0 Deployment options

### 4.1 Option one: Fork deployment with one-click sync updates (recommended)

Fork deployment is recommended: when this repo updates later, one click on Sync fork in GitHub makes Cloudflare redeploy automatically — no manual code copying.

1. Fork this repository to your own GitHub account.
2. Create a KV namespace in the Cloudflare dashboard (**Workers & Pages** → **KV** → **Create a namespace**, any name) and a D1 database (required) (**Workers & Pages** → **D1 SQL Database** → **Create**, e.g. `tgbot-antispam`), and note their IDs.
3. In your Fork, edit `wrangler.toml` and replace the three placeholders with your own values: `ADMIN_CHAT_ID` (admin group ID), the KV `id`, and the D1 `database_name` / `database_id` (D1 is required — do not delete that block).
4. Cloudflare dashboard → **Workers & Pages** → **Create** → connect a Git repository (Import a repository), authorize GitHub, pick your Fork, keep the default build settings (deploy command `npx wrangler deploy`), and deploy.
5. After deploying, add the secrets under Worker → **Settings** → **Variables**: `BOT_TOKEN`, `WEBHOOK_SECRET`, and optionally `CAS_API_KEY` (get it at [combot.org](https://combot.org): log in with Telegram → Settings gear → Developers → copy the API key). Never put secrets in `wrangler.toml`.
6. Continue with step 5 (webhook) and step 6 (command menu) below.

When this repository updates later, open your Fork on GitHub and click **Sync fork** — Cloudflare pulls the new code and redeploys automatically, leaving your secrets and bindings untouched. If syncing reports a `wrangler.toml` conflict, keep the version with your own values.

### 4.2 Option two: manual paste deployment

If you'd rather not fork, deploy manually — updates then mean copying `worker.js` and pasting it again:

1. Log in to the Cloudflare Dashboard → **Workers & Pages** → **Create** → choose **Worker**, give it a name (e.g. `tgbot`), and click **Deploy**.
2. Click **Edit code**, paste the entire contents of this repo's `worker.js`, and click **Deploy**.
3. Create a KV namespace: **Workers & Pages** → **KV** → **Create a namespace**, any name (e.g. `BOT_DATA`).
4. Bind the KV: go back to your Worker → **Settings** → **Variables** → **KV Namespace Bindings** → **Add binding**. The variable name must be `BOT_DATA`; select the namespace you just created, then click **Deploy**.
5. Set the environment variables (same page, **Variables** → **Environment Variables**, click **Add variable**):
   - `BOT_TOKEN` (secret): the bot token from step 2.
   - `WEBHOOK_SECRET` (secret): any random string you make up (e.g. 16+ characters from a password generator); you will use the same value when setting the webhook.
   - `ADMIN_CHAT_ID` (text): the group ID from step 3, starting with `-100`.
   - `CAS_API_KEY` (secret, optional): your Combot CAS anti-spam key. How to get it: open [combot.org](https://combot.org) and log in with Telegram → gear icon (Settings) at the top right → Developers ("Your Combot API key") → copy the API key. Without it, anti-spam uses only the keyless LOLS + GKY.
   - Click **Deploy** to save.
6. (Required) Bind D1: **Workers & Pages** → **D1 SQL Database** → **Create** a database (any name, e.g. `tgbot-antispam`), then back in your Worker → **Settings** → **Variables** → **D1 Database Bindings** → **Add binding**. The variable name must be `BOT_DB`; select the database and click **Deploy**. Without it the bot will not process messages (`/health` reports that BOT_DB is required), because chat traffic would burn through KV's free 1,000 writes/day.

### 4.3 Option three: AI deployment (send the prompt to an AI and let it walk you through)

If you'd rather not follow the tutorial yourself, copy the whole prompt below and send it to an AI assistant that can operate a browser or terminal (e.g. Muse, ChatGPT, Claude). It will deploy the bot with you step by step following this repo's README:

```text
Please help me deploy this Telegram two-way support bot: https://github.com/ziixiix/tg-two-way-bot
Read the repo's README_EN.md first, then start. Requirements:
1. Prefer the Fork deployment with one-click sync updates (Option one): fork the repo, replace the placeholders in wrangler.toml, and connect the repo in Cloudflare for automatic builds, so I can update later with Sync fork.
2. Go step by step; at each step tell me what you're doing and what you need from me. List upfront what I need to prepare: a Telegram bot token (from @BotFather), an admin group with Topics enabled and its ID, and a Cloudflare account.
3. Secrets (BOT_TOKEN, WEBHOOK_SECRET, CAS_API_KEY) go only into Cloudflare dashboard Secrets — never into any file or Git commit. Where I can paste them into the dashboard myself, let me do it and just tell me where.
4. After deploying, set the webhook and register the command menu for me, then verify the Worker URL shows "Telegram two-way bot is running" and have me test topic forwarding by messaging the bot from another account.
5. If something errors midway, troubleshoot it yourself first; only if you can't fix it, show me the exact error and your assessment.
```

Note: the bot token is full control of the bot — never post it in public chats or random websites. Even with AI deployment, prefer entering secrets into the Cloudflare dashboard yourself (the prompt already asks for that).

### 5. Set the webhook

Let Telegram push messages to the Worker. Replace the three values in the URL below with your own and open it once in a terminal or browser:

https://api.telegram.org/botYOUR_BOT_TOKEN/setWebhook?url=YOUR_WORKER_URL&secret_token=YOUR_WEBHOOK_SECRET

- Your Worker URL looks like `https://tgbot.<your-subdomain>.workers.dev` (the subdomain is shown on the Workers page in the Cloudflare Dashboard). Use the root URL only, no path after it.
- Don't leave `edited_message` and `message_reaction` out of `allowed_updates`: without them, Telegram won't push edit/reaction events and edit sync and reaction sync won't work. (The Worker self-checks on the first message it receives and adds it automatically if missing, but setting it right the first time saves trouble.)
- A response of `{"ok":true,...}` means success.

### 6. Register the command menu

Send `/setmenu` to the bot in the admin group. It registers `/start` for regular users and the full admin menu for admins of the admin group.

You can also open `https://<your-worker-url>/setup?secret=<WEBHOOK_SECRET>` in a browser to do the same thing.

The menu also re-registers itself automatically the first time the Worker runs after a deploy that changed the commands, so you normally don't need to run `/setmenu` again.

### 7. Verify it works

1. Open `https://<your-worker-url>/` — you should see `Telegram two-way bot is running`.
2. Use another account (or ask a friend) to send the bot a private message: they will first get the human verification (tap the slider button to drag the puzzle, or the quiz button to answer one arithmetic question in chat). After passing, the admin group gains a topic named after them, containing their info card and the message. Verification is only done once; after that they just chat.
3. Reply in the topic — they should receive it.

## Upgrading an existing deployment

Your data (profiles, topic mappings, ban list, blocked words, verification status) lives in your own KV / D1 and survives upgrades. Pick the path matching how you deployed:

**Manual paste**: copy the new `worker.js` in full, paste it into the Worker's Edit code, and Deploy again. Existing bindings and secrets stay as they are. Two things: first, D1 is now required — if you have not bound one yet, create a D1 database and bind it as `BOT_DB` before pasting the new code (if D1 is already bound, nothing to change — tables are auto-created and existing data is backfilled on each user's first message); second, optionally add the `CAS_API_KEY` secret under Variables to enable CAS.

**Fork deployment**: open your Fork on GitHub and click **Sync fork**; Cloudflare redeploys automatically. If syncing reports a `wrangler.toml` conflict, keep the version with your own values.

**Switching from manual to Fork** (for one-click updates later): fork this repo, fill `wrangler.toml` with your existing `ADMIN_CHAT_ID`, KV namespace ID (and D1 ID), then in Cloudflare open your existing Worker → **Settings** → **Build** and connect your Fork. It's the same Worker, so the URL and webhook don't change; from then on, Sync fork updates it.

Three things to know after upgrading:

- The command menu and webhook subscription (including the new reaction events) refresh automatically on the first incoming message — no need to run `/setmenu` or reset the webhook.
- Anti-spam checks are on by default (Standard level); send `/antispam` in the admin group to lower or turn them off. Preset word groups are off by default, and your existing word list is never overwritten by the defaults.
- If the new version misbehaves, roll back in one click under Worker → **Deployments** in the Cloudflare dashboard; manual deployments can also just paste the old `worker.js` back.

## Commands

### User commands (private chat with the bot)

| Command | Description |
| --- | --- |
| `/start` | Start using the bot |

### Admin commands (only in the admin group, and only group admins can use them)

| Command | Description |
| --- | --- |
| `/help` | List admin commands |
| `/stats` | Plain-text "Stats & Settings": registered users, banned users, blocked-word count, keyword filter, silent ban, spam mute; spam mute shows its rule when enabled, disabled items just show "off" |
| `/ping` | Check the bot is running |
| `/ban` | Ban a user: send it in a topic to ban that topic's user; in the main group, include an ID or @username, e.g. `/ban 123456789` |
| `/unban` | Unban a user (same usage as `/ban`) |
| `/banned` | Ban list (20 per page, with paging buttons); `/banned <ID or @username>` shows ban time, reason and original message |
| `/addword <word>` | Add a blocked word |
| `/delword <word>` | Remove a blocked word |
| `/words` | View blocked words |
| `/filter_on` / `/filter_off` | Enable / disable keyword filtering (on = a blocked-word hit permanently bans; off = nothing is checked) |
| `/silent_ban_on` / `/silent_ban_off` | Enable / disable silent ban (on = blocked-word bans send no alert and create no topic) |
| `/antispam` | Anti-spam strength 🛡️: panel to switch Off / Lenient / Standard / Strict and toggle preset blocked-word groups |
| `/spam_set <window> <count> [mute duration]` | Set the spam-mute rule, e.g. `/spam_set 1m 5 10m` = mute for 10 minutes after 5 messages within 1 minute; omit the duration for a permanent mute |
| `/spam_on` / `/spam_off` | Enable / disable spam mute |
| `/spam_reset` | Clear a user's spam count and lift their mute, e.g. `/spam_reset 123456789` |
| `/setmenu` | Refresh the command menu |

Sending a nonexistent command in the admin group only gets the reply "没这个指令，点左下角菜单或发 /help 查看全部指令。" ("No such command — tap the menu at bottom left or send /help to see all commands."); it is never forwarded to a user. Time units s, m, h, d are supported, e.g. `1m`, `10m`, `1h`.

## Environment variables

### Worker (Cloudflare side)

| Name | Type | Description | Required |
| --- | --- | --- | --- |
| `BOT_TOKEN` | secret · string | The Telegram bot token (from @BotFather after creating the bot) | Yes |
| `WEBHOOK_SECRET` | secret · string | Webhook secret; any random string you choose; the `secret_token` used when setting the webhook must be the same one | Yes |
| `ADMIN_CHAT_ID` | text · integer | The admin group's chat_id (starts with `-100`); the bot only handles admin commands and topic replies in this group | Yes |
| `BOT_DATA` | KV namespace binding | A Cloudflare KV namespace for low-frequency data such as settings, blocked words and the ban list; the binding variable name must be `BOT_DATA` | Yes |
| `CAS_API_KEY` | secret · string | Combot CAS anti-spam key; get it at [combot.org](https://combot.org) (log in with Telegram → Settings gear → Developers → copy the API key); use your own. Without it, anti-spam uses only LOLS + GKY | No |
| `BOT_DB` | D1 database binding | A Cloudflare D1 database for high-frequency chat data (dedup records, message mappings, user profiles and state, spam and verification temp state), the anti-spam query cache and unban appeals (tables auto-created); the binding variable name must be `BOT_DB`; without it the bot refuses to process updates (KV's free write quota is too small, so there is no KV fallback) | Yes |

There is no server — just this set of variables.

## Sanitization note

This repo is the open-source version and contains no real secrets or personal information:

| Item | What the open-source version looks like | What you need to do |
| --- | --- | --- |
| All secrets and group IDs (`BOT_TOKEN`, `WEBHOOK_SECRET`, `ADMIN_CHAT_ID`, `CAS_API_KEY`) | Not in the code at all — they come from environment variables | Fill in your own values using the table above; never write them into the code or commit them to Git |
| User data (profiles, topic mappings, ban lists, blocked words, edit mappings) | Not in the repo — at runtime it all lives in your own Cloudflare KV / D1 | Nothing |

Beyond that, the code is complete: no features removed, no backdoors, open to review.

## Known limitations

- **Messages held before human verification** are kept for at most 5 messages and 24 hours; if verification isn't completed in time, they are discarded. The slider verification page opens inside Telegram (Web App); if a third-party client or some network can't open it, use the in-chat quiz verification instead.
- **Deleted messages can't be synced**: Telegram doesn't notify bots when a message is deleted, so if the other side deletes a message, your copy stays. This is a Telegram platform limitation; every bot has it.
- **Edit sync only works for messages forwarded after deployment**, and message mappings are kept for only 3 days; Telegram itself only allows editing messages from about the last 48 hours, which is enough in practice.
- **GKY （神膠） has no official API**; the bot parses its public lookup page (gmeow.cc). If they redesign the page or add a captcha, that layer fails open (no false bans) and LOLS/CAS keep working.
- **Anti-spam appeals use slider verification only** (no quiz fallback). Reaction sync only works for messages with a forwarding mapping (kept 3 days), and reactions appear as the bot's.
- **The `tg://user?id=` profile button** opens the user's profile in the official Telegram client; whether you can message them directly from there depends on their privacy settings (replying through the bot's topic is unaffected).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) .

## Security notes

- **BOT_TOKEN is the bot's full authority.** Don't post it anywhere public; if it leaks, send `/revoke` to BotFather to get a new one, then update the Worker's environment variable and the webhook.
- **Admin commands only work in the admin group, from group admins**: non-admins sending admin commands in the group get nothing; users sending admin commands in private chat are intercepted — never forwarded, never executed. Don't make people you don't trust admins of the admin group.
- **Bans are permanent** once recorded; only `/unban` lifts them.
- **Blocked-word filtering only applies to messages from users**; admin replies in topics are unaffected.

## License

MIT License, see [LICENSE](LICENSE) .

Author: TG [@ziixiix](https://t.me/ziixiix)
