/**
 * Telegram 双向客服机器人 - Cloudflare Workers 完整版
 *
 * Cloudflare 配置：
 *   BOT_TOKEN       Secret：BotFather 机器人 Token
 *   ADMIN_CHAT_ID   Variable：管理群 chat_id
 *   WEBHOOK_SECRET  Secret：与 Telegram setWebhook 的 secret_token 完全一致相当于自己设置的密钥
 *   BOT_DATA        KV 绑定名称（必须是 BOT_DATA）
 *
 * 管理群必须开启话题选项，并将机器人设为管理员。
 *
 * 管理命令（管理群 General 和用户专属话题均可用）：
 * 自动封禁：
 *   只统计用户消息命中屏蔽词的次数。
 *   达到规则后永久写入 ban:<用户ID>，需管理员手动 /unban。
 *   默认关闭；先 /autoban_set 设置规则，再 /autoban_on 开启。
 *
 * 命令菜单（setMyCommands 分级注册）：
 *   普通用户（私聊/默认）只看到 /start、/help；
 *   管理命令菜单使用 chat_administrators 作用域，仅管理群管理员可见。
 *   部署后在管理群发送 /setmenu，或访问 /setup?secret=<WEBHOOK_SECRET> 完成注册。
 *
 * 消息编辑同步：
 *   用户或管理员编辑一条已转发消息时，另一侧的机器人副本同步修改
 *   （文字、媒体说明、媒体替换均可）。对应关系在转发时写入 KV
 *   （emap:<chatId>:<messageId>，3 天过期；Telegram 编辑窗口约 48 小时）。
 *   删除消息 Telegram 不向机器人推送通知，无法同步。
 *   注意：webhook 的 allowed_updates 必须包含 edited_message，编辑事件
 *   才会推送；Worker 首次处理更新时自检并自动补齐（ensureWebhook）。
 *
 * 用户主页链接：新用户会话卡片与资料更新卡片带「👤 查看用户主页」
 * 按钮（tg://user?id=<用户ID>），没有 @用户名的用户也能点开主页。
 */

const TG_API = "https://api.telegram.org";

const USER_HELP_TEXT = [
  "你好！请直接发送文字、图片、视频或文件，管理员收到后会尽快回复。",
].join("\n");

const ADMIN_HELP_TEXT = [
  "双向机器人管理指令：",
  "/addword 关键词 - 添加屏蔽词",
  "/delword 关键词 - 删除屏蔽词",
  "/words - 查看屏蔽词",
  "/filter_on  - 开启过滤",
  "/filter_off - 关闭过滤",
  "/ban - 封禁该用户",
  "/unban - 解除封禁",
  "/banned - 查看封禁名单",
  "/autoban_set 10m 3 - 设置自动封禁规则",
  "/autoban - 查看自动封禁设置",
  "/autoban_on  - 开启自动封禁",
  "/autoban_off - 关闭自动封禁",
  "/autoban_reset  - 清空命中记录",
  "/stats - 查看机器人统计",
  "/setmenu - 刷新命令菜单（管理员菜单仅管理员可见）",
  "/ping - 检查机器人状态",
  "",
  "时间单位支持s、m、h、d，例如 1m、10m、1h。",
  "在 General 使用 /ban 或 /unban 时，必须提供用户 ID 或 @用户名；",
].join("\n");

// 普通用户可见的命令（私聊与默认菜单）。
const USER_COMMANDS = [
  { command: "start", description: "开始使用" },
  { command: "help", description: "使用说明" }
];

// 管理命令全集：用于菜单注册、私聊侧拦截与命令识别。
const ADMIN_COMMANDS = [
  { command: "help", description: "管理指令列表" },
  { command: "stats", description: "查看机器人统计" },
  { command: "ping", description: "检查机器人状态" },
  { command: "ban", description: "封禁用户（话题内直接用，或带 ID/@用户名）" },
  { command: "unban", description: "解除封禁（同上）" },
  { command: "banned", description: "查看封禁名单" },
  { command: "addword", description: "添加屏蔽词" },
  { command: "delword", description: "删除屏蔽词" },
  { command: "words", description: "查看屏蔽词" },
  { command: "filter_on", description: "开启关键词过滤" },
  { command: "filter_off", description: "关闭关键词过滤" },
  { command: "autoban", description: "查看自动封禁设置" },
  { command: "autoban_set", description: "设置自动封禁规则，如 10m 3" },
  { command: "autoban_on", description: "开启自动封禁" },
  { command: "autoban_off", description: "关闭自动封禁" },
  { command: "autoban_reset", description: "清空某用户的命中记录" },
  { command: "setmenu", description: "刷新命令菜单" }
];

const ADMIN_COMMAND_NAMES = new Set(ADMIN_COMMANDS.map(item => "/" + item.command));

// 分级注册命令菜单：管理员菜单使用 chat_administrators 作用域，
// 只有管理群的创建者/管理员能看到；普通用户在任何位置只看到 /start、/help。
async function registerCommands(env) {
  const adminId = adminChatId(env);
  await tg("setMyCommands", { commands: USER_COMMANDS, scope: { type: "default" } }, env);
  await tg("setMyCommands", { commands: USER_COMMANDS, scope: { type: "all_private_chats" } }, env);
  await tg("setMyCommands", { commands: USER_COMMANDS, scope: { type: "chat", chat_id: adminId } }, env);
  await tg("setMyCommands", { commands: ADMIN_COMMANDS, scope: { type: "chat_administrators", chat_id: adminId } }, env);
  return { userCommands: USER_COMMANDS.length, adminCommands: ADMIN_COMMANDS.length };
}

// Webhook 自检：edited_message 必须在 allowed_updates 里，编辑事件才会
// 推送到 Worker。历史上设置 webhook 时若只订阅了 message，编辑同步就
// 永远收不到事件。这里在首次处理更新时检查一次，发现缺失就用当前
// 注册的 URL 和现有密钥重新 setWebhook 补齐，不改变任何其他配置。
let webhookEnsured = false;

async function ensureWebhook(env) {
  try {
    const info = await tg("getWebhookInfo", {}, env);
    const allowed = info?.allowed_updates;
    // allowed_updates 不存在 = Telegram 推送全部类型，无需处理。
    if (!info?.url || !Array.isArray(allowed) || allowed.includes("edited_message")) return;
    await tg("setWebhook", {
      url: info.url,
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ["message", "edited_message", "callback_query"],
      drop_pending_updates: false
    }, env);
    console.log("Webhook allowed_updates fixed: edited_message added");
  } catch (error) {
    console.error("ensureWebhook failed:", error?.message || String(error));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return new Response("Telegram two-way bot is running", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    if (request.method === "GET" && url.pathname === "/debug") {
      return Response.json({
        worker: "telegram-two-way-bot",
        hasBotToken: Boolean(env.BOT_TOKEN),
        hasAdminChatId: Boolean(env.ADMIN_CHAT_ID),
        hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
        hasKvBinding: Boolean(env.BOT_DATA)
      });
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID || !env.WEBHOOK_SECRET || !env.BOT_DATA) {
        return new Response("Worker configuration incomplete", { status: 500 });
      }
      if (url.searchParams.get("secret") !== env.WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        const result = await registerCommands(env);
        return Response.json({ ok: true, ...result });
      } catch (error) {
        return Response.json({ ok: false, error: error?.message || String(error) }, { status: 500 });
      }
    }

    if (request.method !== "POST") {
      return new Response("Not found", { status: 404 });
    }

    if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID || !env.WEBHOOK_SECRET || !env.BOT_DATA) {
      console.error("Missing Worker configuration");
      return new Response("Worker configuration incomplete", { status: 500 });
    }

    const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (suppliedSecret !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }

    if (!webhookEnsured) {
      webhookEnsured = true;
      await ensureWebhook(env);
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    try {
      if (update.message) {
        await handleMessage(update.message, env);
      }

      if (update.edited_message) {
        await handleEditedMessage(update.edited_message, env);
      }
      return new Response("OK", { status: 200 });
    } catch (error) {
      console.error("Update processing failed:", error?.stack || error?.message || String(error));
      // 返回 200，避免 Telegram 因单条异常更新持续重试；详细错误查看 Worker Logs。
      return new Response("OK", { status: 200 });
    }
  }
};

async function tg(method, body, env) {
  const response = await fetch(`${TG_API}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram ${method}: invalid response (${response.status})`);
  }

  if (!response.ok || !data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || response.status}`);
  }
  return data.result;
}

function adminChatId(env) {
  const id = Number(env.ADMIN_CHAT_ID);
  if (!Number.isSafeInteger(id)) {
    throw new Error("ADMIN_CHAT_ID 必须是数字形式的群组 chat_id");
  }
  return id;
}

function displayName(user) {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || "未设置昵称";
}

function usernameText(user) {
  return user.username ? `@${user.username}` : "未设置";
}

async function saveProfile(user, env) {
  const id = String(user.id);
  const profile = {
    id,
    firstName: user.first_name || "",
    lastName: user.last_name || "",
    username: user.username || "",
    display: displayName(user),
    updatedAt: Date.now()
  };

  const key = `profile:${id}`;
  const oldRaw = await env.BOT_DATA.get(key);
  let old = null;
  if (oldRaw) {
    try {
      old = JSON.parse(oldRaw);
    } catch {
      old = null;
    }
  }

  const changed = !old ||
    old.display !== profile.display ||
    old.username !== profile.username;

  // 更新用户名索引，供 /ban @username、/unban @username 使用。
  if (old?.username && old.username.toLowerCase() !== profile.username.toLowerCase()) {
    await env.BOT_DATA.delete(`username:${old.username.toLowerCase()}`);
  }
  if (profile.username) {
    await env.BOT_DATA.put(`username:${profile.username.toLowerCase()}`, id);
  }

  await env.BOT_DATA.put(key, JSON.stringify(profile));
  return { profile, changed, isNew: !oldRaw };
}

// 用户主页按钮：tg://user?id= 链接按用户 ID 打开主页，
// 没有设置 @用户名的用户也能点开（t.me 链接对这类用户不存在）。
function profileButton(userId) {
  return {
    inline_keyboard: [[
      { text: "👤 查看用户主页", url: `tg://user?id=${userId}` }
    ]]
  };
}

async function getTopicForUser(userId, user, env) {
  const key = `user_topic:${userId}`;
  const existing = await env.BOT_DATA.get(key);
  if (existing) return Number(existing);

  const title = `${displayName(user)} · ${userId}`.slice(0, 120);
  const topic = await tg("createForumTopic", {
    chat_id: adminChatId(env),
    name: title
  }, env);

  await env.BOT_DATA.put(key, String(topic.message_thread_id));
  await env.BOT_DATA.put(`topic_user:${topic.message_thread_id}`, String(userId));

  const info = [
    "📩 新用户会话",
    `用户 ID：${userId}`,
    `昵称：${displayName(user)}`,
    `用户名：${usernameText(user)}`,
    "",
    "直接在本话题内回复，即可发送给用户。",
    "管理命令也可在本话题或 General 中使用。"
  ].join("\n");

  await tg("sendMessage", {
    chat_id: adminChatId(env),
    message_thread_id: topic.message_thread_id,
    text: info,
    reply_markup: profileButton(userId)
  }, env);

  return topic.message_thread_id;
}

async function updateTopicProfile(userId, profile, threadId, env) {
  const text = [
    "🔄 用户资料更新",
    `用户 ID：${userId}`,
    `昵称：${profile.display}`,
    `用户名：${profile.username ? "@" + profile.username : "未设置"}`
  ].join("\n");

  await tg("sendMessage", {
    chat_id: adminChatId(env),
    message_thread_id: threadId,
    text,
    reply_markup: profileButton(userId)
  }, env);
}

async function isBanned(userId, env) {
  return (await env.BOT_DATA.get(`ban:${userId}`)) === "1";
}

async function getFilterEnabled(env) {
  const value = await env.BOT_DATA.get("config:filter_enabled");
  return value !== "0";
}

async function getWords(env) {
  const raw = await env.BOT_DATA.get("config:blocked_words");
  if (!raw) return [];
  try {
    const words = JSON.parse(raw);
    return Array.isArray(words) ? words : [];
  } catch {
    return [];
  }
}

async function containsBlockedWord(text, env) {
  if (!text || !(await getFilterEnabled(env))) return null;
  const words = await getWords(env);
  const lower = text.toLowerCase();
  return words.find(word => lower.includes(String(word).toLowerCase())) || null;
}

async function getAutoBanConfig(env) {
  const raw = await env.BOT_DATA.get("config:autoban");
  if (!raw) {
    return { enabled: false, windowMs: 10 * 60 * 1000, threshold: 3 };
  }
  try {
    const value = JSON.parse(raw);
    return {
      enabled: value.enabled === true,
      windowMs: Number(value.windowMs) > 0 ? Number(value.windowMs) : 10 * 60 * 1000,
      threshold: Number(value.threshold) > 0 ? Math.floor(Number(value.threshold)) : 3
    };
  } catch {
    return { enabled: false, windowMs: 10 * 60 * 1000, threshold: 3 };
  }
}

async function saveAutoBanConfig(config, env) {
  await env.BOT_DATA.put("config:autoban", JSON.stringify(config));
}

function formatDuration(ms) {
  if (ms % 86400000 === 0) return `${ms / 86400000}天`;
  if (ms % 3600000 === 0) return `${ms / 3600000}小时`;
  if (ms % 60000 === 0) return `${ms / 60000}分钟`;
  return `${Math.round(ms / 1000)}秒`;
}

function parseDuration(value) {
  const match = String(value || "").match(/^(\d+)(s|m|h|d)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  const unit = match[2].toLowerCase();
  const multiplier = unit === "s" ? 1000 :
    unit === "m" ? 60000 :
    unit === "h" ? 3600000 : 86400000;
  const ms = amount * multiplier;
  if (!Number.isSafeInteger(ms) || ms > 30 * 86400000) return null;
  return ms;
}

async function recordAutoBanHit(userId, blockedWord, env) {
  const config = await getAutoBanConfig(env);
  if (!config.enabled) return { enabled: false, count: 0, banned: false };

  const now = Date.now();
  const key = `autoban_hits:${userId}`;
  let hits = [];
  const raw = await env.BOT_DATA.get(key);

  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) hits = parsed;
    } catch {
      hits = [];
    }
  }

  const cutoff = now - config.windowMs;
  hits = hits.filter(item =>
    item && Number(item.time) >= cutoff && Number(item.time) <= now
  );
  hits.push({ time: now, word: String(blockedWord || "") });

  const ttl = Math.max(60, Math.ceil(config.windowMs / 1000) + 60);
  await env.BOT_DATA.put(key, JSON.stringify(hits), { expirationTtl: ttl });

  if (hits.length >= config.threshold) {
    await env.BOT_DATA.put(`ban:${userId}`, "1");
    return { enabled: true, count: hits.length, banned: true, config };
  }

  return { enabled: true, count: hits.length, banned: false, config };
}

async function clearAutoBanHits(userId, env) {
  await env.BOT_DATA.delete(`autoban_hits:${userId}`);
}

async function resolveUserId(target, env) {
  const value = String(target || "").trim();
  if (/^\d+$/.test(value)) return value;

  const username = value.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_]{5,32}$/i.test(username)) return null;

  const indexed = await env.BOT_DATA.get(`username:${username}`);
  if (indexed && /^\d+$/.test(indexed)) return indexed;

  // 兼容原项目旧 KV：没有 username 索引时，从已保存的用户资料中查找。
  let cursor;
  do {
    const page = await env.BOT_DATA.list({
      prefix: "profile:",
      limit: 1000,
      ...(cursor ? { cursor } : {})
    });

    for (const item of page.keys) {
      const raw = await env.BOT_DATA.get(item.name);
      if (!raw) continue;
      try {
        const profile = JSON.parse(raw);
        if (String(profile.username || "").toLowerCase() === username) {
          const id = String(profile.id || item.name.slice("profile:".length));
          if (/^\d+$/.test(id)) {
            await env.BOT_DATA.put(`username:${username}`, id);
            return id;
          }
        }
      } catch {
        // 跳过损坏的旧资料。
      }
    }

    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);

  return null;
}

async function isGroupAdmin(message, env) {
  const userId = message.from?.id;
  if (!userId) return false;

  try {
    const member = await tg("getChatMember", {
      chat_id: adminChatId(env),
      user_id: userId
    }, env);
    return member.status === "creator" || member.status === "administrator";
  } catch (error) {
    console.error("getChatMember failed:", error?.message || String(error));
    return false;
  }
}

// 消息编辑同步：转发时记录「原消息 <-> 机器人副本」的双向对应关系。
// Telegram 允许编辑的窗口约 48 小时，对应关系在 KV 存 3 天自动过期。
// 删除消息 Telegram 不通知机器人，无法同步，能同步的只有编辑。
const EMAP_TTL_SECONDS = 3 * 24 * 3600;

async function linkMessages(env, aChatId, aMessageId, bChatId, bMessageId) {
  if (!aChatId || !aMessageId || !bChatId || !bMessageId) return;
  const options = { expirationTtl: EMAP_TTL_SECONDS };
  try {
    await env.BOT_DATA.put(
      `emap:${aChatId}:${aMessageId}`,
      JSON.stringify({ c: bChatId, m: bMessageId }),
      options
    );
    await env.BOT_DATA.put(
      `emap:${bChatId}:${bMessageId}`,
      JSON.stringify({ c: aChatId, m: aMessageId }),
      options
    );
  } catch (error) {
    // 对应关系写入失败只影响该条消息的编辑同步，不影响转发本身。
    console.error("linkMessages failed:", error?.message || String(error));
  }
}

function buildInputMedia(message) {
  const withCaption = media => {
    if (typeof message.caption === "string") media.caption = message.caption;
    if (message.caption_entities) media.caption_entities = message.caption_entities;
    return media;
  };
  if (Array.isArray(message.photo) && message.photo.length) {
    return withCaption({ type: "photo", media: message.photo[message.photo.length - 1].file_id });
  }
  if (message.video?.file_id) return withCaption({ type: "video", media: message.video.file_id });
  if (message.animation?.file_id) return withCaption({ type: "animation", media: message.animation.file_id });
  if (message.document?.file_id) return withCaption({ type: "document", media: message.document.file_id });
  if (message.audio?.file_id) return withCaption({ type: "audio", media: message.audio.file_id });
  return null;
}

async function handleEditedMessage(edited, env) {
  if (!edited || !edited.chat || !edited.message_id) return;

  // 忽略机器人自己发出的编辑（包括本同步刚改过的副本），避免来回触发。
  const botId = Number(String(env.BOT_TOKEN || "").split(":")[0]);
  if (edited.from && botId && edited.from.id === botId) return;

  const emapKey = `emap:${edited.chat.id}:${edited.message_id}`;
  let raw = await env.BOT_DATA.get(emapKey);
  if (!raw) {
    // 对应关系在转发时写入；刚转发完一两秒内就编辑，可能撞上 KV 同步
    // 延迟，等 2 秒再查一次，避免漏同步。
    await new Promise(resolve => setTimeout(resolve, 2000));
    raw = await env.BOT_DATA.get(emapKey);
  }
  if (!raw) return;

  let target = null;
  try {
    target = JSON.parse(raw);
  } catch {
    return;
  }
  if (!target || !target.c || !target.m) return;

  try {
    if (typeof edited.text === "string") {
      const body = { chat_id: target.c, message_id: target.m, text: edited.text };
      if (edited.entities) body.entities = edited.entities;
      await tg("editMessageText", body, env);
      return;
    }

    const media = buildInputMedia(edited);
    if (media) {
      await tg("editMessageMedia", { chat_id: target.c, message_id: target.m, media }, env);
      return;
    }

    if (typeof edited.caption === "string") {
      const body = { chat_id: target.c, message_id: target.m, caption: edited.caption };
      if (edited.caption_entities) body.caption_entities = edited.caption_entities;
      await tg("editMessageCaption", body, env);
    }
  } catch (error) {
    // 副本已被删除等情况会让编辑失败，记录后忽略，不影响其他消息。
    console.error("Edit sync failed:", error?.message || String(error));
  }
}

async function handleMessage(message, env) {
  if (!message || !message.from || message.from.is_bot) return;

  const adminId = adminChatId(env);

  // 管理群消息：无论 General 还是用户话题，先识别管理命令。
  if (message.chat?.id === adminId) {
    await handleAdminMessage(message, env);
    return;
  }

  // 只处理用户私聊。
  if (message.chat?.type !== "private") return;

  const userId = String(message.from.id);

  // 私聊 /start 和 /help 返回相同的说明。
  if (message.text) {
    const privateCommand = message.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase();
    if (privateCommand === "/start" || privateCommand === "/help") {
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: USER_HELP_TEXT
      }, env);
      return;
    }
    // 管理命令不向普通用户开放：不执行、不转发到管理群话题，只回用户说明。
    if (ADMIN_COMMAND_NAMES.has(privateCommand)) {
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: USER_HELP_TEXT
      }, env);
      return;
    }
  }

  if (await isBanned(userId, env)) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "你目前无法向此机器人发送消息。"
    }, env);
    return;
  }

  const saved = await saveProfile(message.from, env);
  const threadId = await getTopicForUser(userId, message.from, env);

  if (!saved.isNew && saved.changed) {
    await updateTopicProfile(userId, saved.profile, threadId, env);
  }

  const text = message.text || message.caption || "";
  const blocked = await containsBlockedWord(text, env);

  if (blocked) {
    const autoBan = await recordAutoBanHit(userId, blocked, env);

    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: autoBan.banned
        ? "你的消息命中屏蔽规则次数过多，已被系统自动封禁。"
        : "你的消息包含暂不允许发送的关键词，未转发给管理员。"
    }, env);

    const adminNotice = [
      autoBan.banned ? "🚫 用户已触发自动封禁" : "⚠️ 消息被关键词过滤",
      `命中关键词：${blocked}`,
      `用户 ID：${userId}`,
      ...(autoBan.enabled ? [
        `当前窗口命中：${autoBan.count}/${autoBan.config.threshold}`,
        `统计窗口：${formatDuration(autoBan.config.windowMs)}`,
        ...(autoBan.banned ? ["封禁方式：自动永久封禁"] : [])
      ] : [])
    ].join("\n");

    await tg("sendMessage", {
      chat_id: adminId,
      message_thread_id: threadId,
      text: adminNotice
    }, env);
    return;
  }

  const copied = await tg("copyMessage", {
    chat_id: adminId,
    from_chat_id: message.chat.id,
    message_id: message.message_id,
    message_thread_id: threadId
  }, env);

  // 记录原消息与话题副本的对应关系，供编辑同步查找（见 handleEditedMessage）。
  await linkMessages(env, message.chat.id, message.message_id, adminId, copied?.message_id);

  if (saved.isNew) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "已收到你的消息，请稍候，管理员会尽快回复。"
    }, env);
  }
}

async function handleAdminMessage(message, env) {
  const threadId = message.message_thread_id || null;
  const text = message.text || "";

  // 关键修复：先处理管理命令，不再因 General 没有 topic_user 映射而直接 return。
  if (text.startsWith("/")) {
    const handled = await handleAdminCommand(message, text, env);
    if (handled) return;
  }

  // 普通消息仅在用户专属话题内转发，General 的普通聊天不转发。
  if (!threadId || !message.message_id) return;

  const userId = await env.BOT_DATA.get(`topic_user:${threadId}`);
  if (!userId) return;

  const copied = await tg("copyMessage", {
    chat_id: Number(userId),
    from_chat_id: adminChatId(env),
    message_id: message.message_id
  }, env);

  // 记录话题原消息与用户侧副本的对应关系，供编辑同步查找。
  await linkMessages(env, adminChatId(env), message.message_id, Number(userId), copied?.message_id);
}

async function handleAdminCommand(message, text, env) {
  const chatId = adminChatId(env);
  const threadId = message.message_thread_id || null;
  const parts = text.trim().split(/\s+/);
  const command = parts[0].split("@")[0].toLowerCase();
  const arg = parts.slice(1).join(" ");

  const knownCommands = new Set([
    "/start", "/help", "/ping", "/stats", "/setmenu",
    "/ban", "/unban", "/banned",
    "/addword", "/delword", "/words",
    "/filter_on", "/filter_off",
    "/autoban_set", "/autoban", "/autoban_on",
    "/autoban_off", "/autoban_reset"
  ]);

  if (!knownCommands.has(command)) return false;

  // 仅允许管理群创建者或管理员使用管理命令。
  if (!(await isGroupAdmin(message, env))) {
    const denied = { chat_id: chatId, text: "⛔ 只有管理群管理员可以使用管理指令。" };
    if (threadId) denied.message_thread_id = threadId;
    await tg("sendMessage", denied, env);
    return true;
  }

  const reply = async value => {
    const body = { chat_id: chatId, text: value };
    // General 中有些客户端会传入 thread_id；有值就回复到原话题，没有则发到群主聊天区。
    if (threadId) body.message_thread_id = threadId;
    await tg("sendMessage", body, env);
  };

  // 用户专属话题存在 topic_user 映射；General 通常没有。
  const topicUserId = threadId
    ? await env.BOT_DATA.get(`topic_user:${threadId}`)
    : null;

  if (command === "/start" || command === "/help") {
    await reply(ADMIN_HELP_TEXT);
    return true;
  }

  if (command === "/ping") {
    await reply("pong：机器人运行正常。");
    return true;
  }

  if (command === "/setmenu") {
    const result = await registerCommands(env);
    await ensureWebhook(env);
    await reply(
      `✅ 命令菜单已刷新\n管理员菜单（${result.adminCommands} 个命令）仅管理群管理员可见；\n普通用户只显示 /start、/help。`
    );
    return true;
  }

  if (command === "/stats") {
    const countKeys = async prefix => {
      let total = 0;
      let cursor;
      do {
        const page = await env.BOT_DATA.list({
          prefix,
          limit: 1000,
          ...(cursor ? { cursor } : {})
        });
        total += page.keys.length;
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);
      return total;
    };

    const [userCount, banCount, words, filterEnabled, autoBan] = await Promise.all([
      countKeys("profile:"),
      countKeys("ban:"),
      getWords(env),
      getFilterEnabled(env),
      getAutoBanConfig(env)
    ]);

    await reply([
      "📊 机器人统计",
      `注册用户：${userCount}`,
      `封禁用户：${banCount}`,
      `屏蔽词：${words.length} 个`,
      `关键词过滤：${filterEnabled ? "开启" : "关闭"}`,
      `自动封禁：${autoBan.enabled ? "开启" : "关闭"}（${formatDuration(autoBan.windowMs)} 内命中 ${autoBan.threshold} 次）`
    ].join("\n"));
    return true;
  }

  if (command === "/ban" || command === "/unban") {
    let targetId = null;

    if (arg) {
      targetId = await resolveUserId(arg, env);
      if (!targetId) {
        await reply(
          `无法找到用户：${arg}\n` +
          "用户名方式仅支持曾经向机器人发送过消息、已保存资料的用户；请检查用户名或改用数字 ID。"
        );
        return true;
      }
    } else if (topicUserId) {
      targetId = String(topicUserId);
    } else {
      await reply(
        `当前 General 没有绑定具体用户。\n` +
        `请使用 /${command} 用户ID 或 /${command} @用户名。`
      );
      return true;
    }

    if (!/^\d+$/.test(targetId)) {
      await reply("无法识别用户 ID，请检查目标用户。");
      return true;
    }

    if (command === "/ban") {
      await env.BOT_DATA.put(`ban:${targetId}`, "1");
      const profileRaw = await env.BOT_DATA.get(`profile:${targetId}`);
      let label = `用户 ID：${targetId}`;
      if (profileRaw) {
        try {
          const profile = JSON.parse(profileRaw);
          label = [
            `昵称：${profile.display || "未设置"}`,
            `用户名：${profile.username ? "@" + profile.username : "未设置"}`,
            `用户 ID：${targetId}`
          ].join("\n");
        } catch {}
      }
      await reply(`🚫 已封禁用户\n${label}`);
    } else {
      await env.BOT_DATA.delete(`ban:${targetId}`);
      await clearAutoBanHits(targetId, env);
      await reply(`✅ 已解除用户 ${targetId} 的封禁，并清空其自动封禁命中记录。`);
    }
    return true;
  }

  if (command === "/banned") {
    const listed = await env.BOT_DATA.list({ prefix: "ban:", limit: 100 });
    const ids = listed.keys.map(item => item.name.slice(4));
    await reply(ids.length
      ? `封禁名单（最多显示 100 个）：\n${ids.map((id, index) => `${index + 1}. ${id}`).join("\n")}`
      : "目前没有封禁用户。");
    return true;
  }

  if (command === "/addword") {
    if (!arg) {
      await reply("用法：/addword 关键词");
      return true;
    }
    const words = await getWords(env);
    if (!words.some(word => String(word).toLowerCase() === arg.toLowerCase())) {
      words.push(arg);
      await env.BOT_DATA.put("config:blocked_words", JSON.stringify(words));
      await reply(`✅ 已添加屏蔽词：${arg}`);
    } else {
      await reply(`屏蔽词已存在：${arg}`);
    }
    return true;
  }

  if (command === "/delword") {
    if (!arg) {
      await reply("用法：/delword 关键词");
      return true;
    }
    const words = (await getWords(env)).filter(
      word => String(word).toLowerCase() !== arg.toLowerCase()
    );
    await env.BOT_DATA.put("config:blocked_words", JSON.stringify(words));
    await reply(`✅ 已删除屏蔽词：${arg}`);
    return true;
  }

  if (command === "/words") {
    const words = await getWords(env);
    await reply(words.length
      ? `📚 屏蔽词列表（共 ${words.length} 个）：\n${words.map((word, index) => `${index + 1}. ${word}`).join("\n")}`
      : "屏蔽词列表为空。");
    return true;
  }

  if (command === "/filter_on") {
    await env.BOT_DATA.put("config:filter_enabled", "1");
    await reply("✅ 关键词过滤已开启。");
    return true;
  }

  if (command === "/filter_off") {
    await env.BOT_DATA.put("config:filter_enabled", "0");
    await reply("⏸ 关键词过滤已关闭。");
    return true;
  }

  if (command === "/autoban_set") {
    const match = arg.match(/^(\d+[smhd])\s+(\d+)$/i);
    if (!match) {
      await reply("用法：/autoban_set 10m 3\n时间单位：s 秒、m 分钟、h 小时、d 天；最大 30 天。");
      return true;
    }

    const windowMs = parseDuration(match[1]);
    const threshold = Number(match[2]);
    if (!windowMs || !Number.isSafeInteger(threshold) || threshold < 1 || threshold > 1000) {
      await reply("规则无效：时间窗口最大 30 天，命中次数必须为 1 至 1000。");
      return true;
    }

    const old = await getAutoBanConfig(env);
    await saveAutoBanConfig({
      enabled: old.enabled,
      windowMs,
      threshold
    }, env);

    await reply(
      `✅ 自动封禁规则已设置\n${formatDuration(windowMs)} 内命中屏蔽词 ${threshold} 次，触发自动永久封禁。\n当前状态：${old.enabled ? "已开启" : "未开启"}`
    );
    return true;
  }

  if (command === "/autoban") {
    const config = await getAutoBanConfig(env);
    await reply([
      "⚙️ 自动封禁设置",
      `状态：${config.enabled ? "已开启" : "已关闭"}`,
      `统计窗口：${formatDuration(config.windowMs)}`,
      `触发次数：${config.threshold} 次`,
      "封禁方式：达到次数后永久封禁",
      "",
      "修改规则：/autoban_set 10m 3"
    ].join("\n"));
    return true;
  }

  if (command === "/autoban_on") {
    const config = await getAutoBanConfig(env);
    config.enabled = true;
    await saveAutoBanConfig(config, env);
    await reply("✅ 自动封禁已开启。");
    return true;
  }

  if (command === "/autoban_off") {
    const config = await getAutoBanConfig(env);
    config.enabled = false;
    await saveAutoBanConfig(config, env);
    await reply("⏸ 自动封禁已关闭；关键词过滤仍按原设置运行。");
    return true;
  }

  if (command === "/autoban_reset") {
    if (!arg) {
      await reply("用法：/autoban_reset 用户ID 或 @用户名");
      return true;
    }

    const targetId = await resolveUserId(arg, env);
    if (!targetId) {
      await reply(`无法找到用户：${arg}\n请确认该用户曾向机器人发送过消息，且用户名正确。`);
      return true;
    }

    await clearAutoBanHits(targetId, env);
    await reply(`✅ 已清空用户 ${targetId} 的自动封禁命中记录；不会自动解除已有封禁。`);
    return true;
  }

  return false;
}

