[简体中文](README.md) | [English](README_EN.md)

# TG Two-Way Bot

Author: TG https://t.me/ziixiix

A two-way contact bot running on Cloudflare Workers. Users message the bot in private chat, and their messages are automatically forwarded to your admin group, separated into one forum topic per user. When you reply inside a topic, the user receives the bot's reply, just like chatting with a real support agent. Great for customer support, submissions, or contacting a site owner — letting people reach you without exposing your personal account.

No server needed; the Cloudflare free plan is enough.

## What it can do

- **One topic per user**: each user's messages arrive in the admin group as a topic named after them, so multiple users chatting at once never get mixed up.
- **Two-way forwarding**: text, photos, videos, files, voice messages, stickers and more are forwarded; an admin's reply in a topic is sent back to the user as-is.
- **Reply / quote**: when an admin swipes right on a user's message in a topic and replies, the user sees it as a reply quoting their original message, and vice versa.
- **Edit sync**: when a user or admin edits a sent message, the copy on the other side is updated too (text, media captions, and media replacement all work).
- **User profile button**: the first info card in each topic has a "👤 View user profile" button that opens the user's profile by ID — it works even if they haven't set a @username.
- **Profile update alerts**: when a user changes their display name or username, the topic gets an update card and the topic name is updated to match.
- **Topic self-healing**: if an admin deletes a user's topic, the bot automatically recreates it when that user messages again and keeps forwarding — no messages are lost (older versions silently dropped messages when the mapping broke).
- **Info card fault tolerance**: if sending the info card fails when a topic is created, it retries once and never blocks message forwarding; held messages replayed after verification are processed one by one, so one failure doesn't affect the rest.
- **Human verification (Mini App slider puzzle)**: unverified users (including users from before this feature launched) have their first private message held, and the bot sends a verification button. They open the Mini App, drag the slider to complete the puzzle, and after passing, the held messages are forwarded automatically — nothing is lost. Verification is done once and never asked again. The slider is the primary method: after 2 failed drags, the verification page opens a quiz fallback (one general-knowledge question, four options to tap; a correct answer also passes; 3 wrong answers trigger a 1-minute cooldown), so people who struggle with the slider still have a way through. Also, if the verification page won't load on some networks, the verification prompt has a "📵 Can't open the page? Answer in chat" button that runs the same quiz entirely inside the Telegram chat with no external network needed — as long as you can chat with the bot, you can complete verification. Puzzle images are generated locally by the Worker from a random seed; the gap position exists only on the server and the page never sees the answer, and the result is sent back with a Telegram signature check, so scripts can't forge it.
- **New-user ack**: the first time a user sends a message, the bot replies "Message received, please wait, the admin will reply soon." It disappears automatically after 5 seconds.
- **Ban**: send `/ban` in a topic to ban that user, or ban by ID or @username; banned users' messages are never forwarded again.
- **Blocked-word filter**: once blocked words are set, messages containing them are stopped before they reach the admin group.
- **Auto-ban**: set "auto-ban after N blocked-word hits within M minutes" to stop spam and ad accounts.
- **Spam mute**: set "mute after N messages within M minutes", with a customizable mute duration (omit it for a permanent mute). For people who spam without using blocked words; messages during a mute are silently dropped and the mute lifts automatically when it expires.
- **Tiered command menu**: regular users only see `/start` in the bot; the admin command menu is only visible to admins of the admin group. Admin commands sent in private chat are intercepted and never forwarded as messages. A user sending `/help` is silently dropped.
- **Menu auto-sync**: after a deploy that changes the command menu, the Worker re-registers the menu automatically on its next cold start — no need to run `/setmenu` manually.
- **Stats**: `/stats` shows a plain-text "Stats & Settings" view with six items — registered users, banned users, blocked-word count, keyword filter, auto-ban, spam mute. Auto-ban and spam mute show their rule when enabled; disabled items just show "off".

## Architecture

```
User ──private chat──► Bot (Cloudflare Worker + KV)──► Admin group · per-user topic
Admin replies in a topic ──► Bot ──► sent back to the user as-is
```

- All logic lives in a single `worker.js`; message mappings, user profiles, ban lists and settings are stored in Cloudflare KV.
- The bot is an admin of the admin group, so it receives all messages in the group (admin status is not limited by BotFather privacy mode).
- The human verification page is served by the Worker itself (`/verify`) and opened with an inline Web App button in the message — **no Mini App needs to be enabled in BotFather**, and no extra keys or services are required.

## Quick start

### 1. What you need

You need:

- A Telegram account.
- A Cloudflare account (the free plan is enough).
- A Telegram group with Topics enabled, to use as the admin group (created in step 3).

### 2. Create a Telegram bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram, send `/newbot`, and follow the prompts to pick a name and username.
2. Note the **BOT_TOKEN** it gives you (a long `numbers:letters` string).

### 3. Create the admin group and get ADMIN_CHAT_ID

1. Create a new Telegram group (just yourself as a member is fine).
2. In the group settings, enable **Topics** — the group becomes a forum.
3. Add the bot to the group and make it an **admin** (it needs permission to send messages, manage topics, and ban users; it never pins messages, so no pin permission is needed).
4. Send any message in the group.
5. Open [@userinfobot](https://t.me/userinfobot), tap the menu, choose My Forum, then select the admin group to get its ID.

### 4. Deploy the Cloudflare Worker

1. Log in to the Cloudflare Dashboard → **Workers & Pages** → **Create** → choose **Worker**, give it a name (e.g. `tgbot`), and click **Deploy**.
2. Click **Edit code**, paste the entire contents of this repo's `worker.js`, and click **Deploy**.
3. Create a KV namespace: **Workers & Pages** → **KV** → **Create a namespace**, any name (e.g. `BOT_DATA`).
4. Bind the KV: go back to your Worker → **Settings** → **Variables** → **KV Namespace Bindings** → **Add binding**. The variable name must be `BOT_DATA`; select the namespace you just created, then click **Deploy**.
5. Set the environment variables (same page, **Variables** → **Environment Variables**, click **Add variable**):
   - `BOT_TOKEN` (secret): the bot token from step 2.
   - `WEBHOOK_SECRET` (secret): any random string you make up (e.g. 16+ characters from a password generator); you will use the same value when setting the webhook.
   - `ADMIN_CHAT_ID` (text): the group ID from step 3, starting with `-100`.
   - Click **Deploy** to save.

### 5. Set the webhook

Let Telegram push messages to the Worker. Replace the three values in the URL below with your own and open it once in a terminal or browser:

https://api.telegram.org/botYOUR_BOT_TOKEN/setWebhook?url=YOUR_WORKER_URL&secret_token=YOUR_WEBHOOK_SECRET

- Your Worker URL looks like `https://tgbot.<your-subdomain>.workers.dev` (the subdomain is shown on the Workers page in the Cloudflare Dashboard). Use the root URL only, no path after it.
- Don't leave `edited_message` out of `allowed_updates`: without it, Telegram won't push edit events and edit sync won't work. (The Worker self-checks on the first message it receives and adds it automatically if missing, but setting it right the first time saves trouble.)
- A response of `{"ok":true,...}` means success.

### 6. Register the command menu

Send `/setmenu` to the bot in the admin group. It registers `/start` for regular users and the full admin menu for admins of the admin group.

You can also open `https://<your-worker-url>/setup?secret=<WEBHOOK_SECRET>` in a browser to do the same thing.

The menu also re-registers itself automatically the first time the Worker runs after a deploy that changed the commands, so you normally don't need to run `/setmenu` again.

### 7. Verify it works

1. Open `https://<your-worker-url>/` — you should see `Telegram two-way bot is running`.
2. Use another account (or ask a friend) to send the bot a private message: they will first get the human verification (tap the button, drag the slider puzzle). After passing, the admin group gains a topic named after them, containing their info card and the message. Verification is only done once; after that they just chat.
3. Reply in the topic — they should receive it.

## Commands

### User commands (private chat with the bot)

| Command | Description |
| --- | --- |
| `/start` | Start using the bot |

### Admin commands (only in the admin group, and only group admins can use them)

| Command | Description |
| --- | --- |
| `/help` | List admin commands |
| `/stats` | Plain-text "Stats & Settings": registered users, banned users, blocked-word count, keyword filter, auto-ban, spam mute; auto-ban and spam mute show their rule when enabled, disabled items just show "off" |
| `/ping` | Check the bot is running |
| `/ban` | Ban a user: send it in a topic to ban that topic's user; in the main group, include an ID or @username, e.g. `/ban 123456789` |
| `/unban` | Unban a user (same usage as `/ban`) |
| `/banned` | View the ban list |
| `/addword <word>` | Add a blocked word |
| `/delword <word>` | Remove a blocked word |
| `/words` | View blocked words |
| `/filter_on` / `/filter_off` | Enable / disable keyword filtering |
| `/autoban_set <window> <count>` | Set the auto-ban rule, e.g. `/autoban_set 10m 3` = auto-ban after 3 blocked-word hits within 10 minutes |
| `/autoban_on` / `/autoban_off` | Enable / disable auto-ban |
| `/autoban_reset` | Clear a user's hit record, e.g. `/autoban_reset 123456789` or `/autoban_reset @username` |
| `/spam_set <window> <count> [mute duration]` | Set the spam-mute rule, e.g. `/spam_set 1m 5 10m` = mute for 10 minutes after 5 messages within 1 minute; omit the duration for a permanent mute |
| `/spam_on` / `/spam_off` | Enable / disable spam mute |
| `/spam_reset` | Clear a user's spam count and lift their mute, e.g. `/spam_reset 123456789` |
| `/setmenu` | Refresh the command menu |

`/autoban` and `/spam` are merged into `/stats`: sending them only replies with a hint to use `/stats`; they are no longer standalone view commands and are not in the menu.

## Environment variables

### Worker (Cloudflare side)

| Name | Type | Description | Required |
| --- | --- | --- | --- |
| `BOT_TOKEN` | secret · string | The Telegram bot token (from @BotFather after creating the bot) | Yes |
| `WEBHOOK_SECRET` | secret · string | Webhook secret; any random string you choose; the `secret_token` used when setting the webhook must be the same one | Yes |
| `ADMIN_CHAT_ID` | text · integer | The admin group's chat_id (starts with `-100`); the bot only handles admin commands and topic replies in this group | Yes |
| `BOT_DATA` | KV namespace binding | A Cloudflare KV namespace for user profiles, topic mappings, ban lists, blocked words, message-edit mappings and verification status; the binding variable name must be `BOT_DATA` | Yes |

There is no server — just this set of variables.

## Sanitization note

This repo is the open-source version and contains no real secrets or personal information:

| Item | What the open-source version looks like | What you need to do |
| --- | --- | --- |
| All secrets and group IDs (`BOT_TOKEN`, `WEBHOOK_SECRET`, `ADMIN_CHAT_ID`) | Not in the code at all — they come from environment variables | Fill in your own values using the table above; never write them into the code or commit them to Git |
| User data (profiles, topic mappings, ban lists, blocked words, edit mappings) | Not in the repo — at runtime it all lives in your own Cloudflare KV | Nothing |

Beyond that, the code is complete: no features removed, no backdoors, open to review.

## Known limitations

- **Messages held before human verification** are kept for at most 5 messages and 24 hours; if verification isn't completed in time, they are discarded. The verification page opens inside Telegram (Web App); if a third-party client can't open it, use the official client to complete this one verification.
- **Deleted messages can't be synced**: Telegram doesn't notify bots when a message is deleted, so if the other side deletes a message, your copy stays. This is a Telegram platform limitation; every bot has it.
- **Edit sync only works for messages forwarded after deployment**, and message mappings are kept in KV for only 3 days; Telegram itself only allows editing messages from about the last 48 hours, which is enough in practice.
- **The `tg://user?id=` profile button** opens the user's profile in the official Telegram client; whether you can message them directly from there depends on their privacy settings (replying through the bot's topic is unaffected).

## Changelog

### 2026-12-10: topic rebuild loop (major bug)

**Symptom**: every message from a user created a new topic in the admin group — six or seven same-named topics within a minute, with rebuild notices flooding General.

**Cause**: the check for "was this message silently delivered to General instead of the topic" was too strict — `copyMessage` sometimes returns no topic ID, `Number(undefined)` is `NaN`, and `NaN` never equals any topic ID, so every message was misread as "topic lost" and triggered a rebuild.

**Fix**: only treat it as a misdelivery when the returned topic ID is present AND different from the requested one; a missing topic ID now counts as success. Plus a 60-second rebuild throttle, so a genuinely deleted topic is rebuilt only once instead of once per message.

## Security notes

- **BOT_TOKEN is the bot's full authority.** Don't post it anywhere public; if it leaks, send `/revoke` to BotFather to get a new one, then update the Worker's environment variable and the webhook.
- **Admin commands only work in the admin group, from group admins**: non-admins sending admin commands in the group get nothing; users sending admin commands in private chat are intercepted — never forwarded, never executed. Don't make people you don't trust admins of the admin group.
- **Bans are permanent** once written to KV; only `/unban` lifts them.
- **Blocked-word filtering only applies to messages from users**; admin replies in topics are unaffected.

## License

MIT License, see [LICENSE](LICENSE).

Author: TG https://t.me/ziixiix
