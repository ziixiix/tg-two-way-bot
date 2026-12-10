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
 * 刷屏禁言：
 *   统计用户发消息的条数（不看内容），窗口内达到次数就禁言，
 *   禁言期间消息静默丢弃。禁言时长省略 = 永久；/spam_reset 解除。
 *   默认关闭；先 /spam_set 设置规则，再 /spam_on 开启。
 *
 * 命令菜单（setMyCommands 分级注册）：
 *   普通用户（私聊/默认）只看到 /start；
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
 * 话题失效自愈：管理员删掉某用户话题后，该用户再发消息时机器人会
 * 识别 thread not found 报错，清掉旧映射、自动重建话题并重发，
 * 不再丢消息（思路来自用户 @zxj868 的反馈与修复稿）。
 *
 * 资料卡容错：新话题的资料卡发送失败不再中断转发（重试一次后只记
 * 日志）；验证后的扣留消息补转发逐条隔离，单条失败不连累其余。
 * 若资料卡失败是因为新话题刚建好却报 thread not found（话题在列表
 * 里存在、但 Telegram 拒绝写入），建话题时会当场删映射重建一个
 * 话题并把资料卡发进新话题，不再留下空壳话题。
 *
 * 用户主页链接：新用户会话卡片与资料更新卡片带「👤 查看用户主页」
 * 按钮（tg://user?id=<用户ID>），没有 @用户名的用户也能点开主页。
 *
 * 私聊真人验证：未验证用户（新老一视同仁）私聊时消息先扣下，机器人
 * 发带 Web App 按钮的提示，优先推荐答题验证：验证页先出一道三数
 * 加减题（a ± b ± c = ?，答案在 0–20 内，正确答案只存服务端），
 * 答对即通过；滑块拼图（图片由 Worker 本地按种子生成 PNG，缺口横
 * 坐标只存服务端）降为兜底，答题不方便时可在验证页切换使用。
 * 通过后永久免验证，扣下的消息自动补转发。BotFather 无需开启
 * Mini App，内联 web_app 按钮直接打开 Worker 的 /verify 页面。
 * 答错 3 次与滑块共用 60 秒冷却（vcool:），题目 5 分钟过期。
 * 另有聊天答题入口：验证页在部分网络打不开，提示消息带
 * 「💬 直接在聊天里答题」按钮，全程在 Telegram 内答题，
 * 不依赖外部网络（防刷规则与页面答题一致）。
 */

const TG_API = "https://api.telegram.org";

const USER_HELP_TEXT = [
  "你好！请直接发送文字、图片、视频或文件，管理员收到后会尽快回复。",
].join("\n");

const ADMIN_HELP_TEXT = [
  "机器人管理指令：",
  "",
  "/ban - 封禁该用户",
  "/unban - 解除封禁",
  "/banned - 查看封禁名单",
  "/words - 查看使用屏蔽词",
  "/addword 关键词 - 添加屏蔽词",
  "/delword 关键词 - 删除屏蔽词",
  "/filter_on - 开启过滤",
  "/filter_off - 关闭过滤",
  "",
  "/autoban_set 10m 3 - 设置自动封禁规则",
  "/autoban_reset - 清空命中记录",
  "/autoban_on - 开启自动封禁",
  "/autoban_off - 关闭自动封禁",
  "",
  "/spam_set 1m 5 10m - 设置刷屏禁言规则",
  "/spam_reset - 清空计数/解除禁言",
  "/spam_on - 开启刷屏禁言",
  "/spam_off - 关闭刷屏禁言",
  "",
  "/stats - 统计与设置",
  "/help - 查看所有指令",
  "/ping - 检查状态",
  "/setmenu - 刷新菜单",
  "",
  "时间单位支持s、m、h、d，例如 1m、10m、1h。",
].join("\n");

// 普通用户可见的命令（私聊与默认菜单）：只有 /start，/help 已去掉。
const USER_COMMANDS = [
  { command: "start", description: "开始使用" }
];

// 管理命令全集：用于菜单注册、私聊侧拦截与命令识别。
const ADMIN_COMMANDS = [
  { command: "stats", description: "统计与设置" },
  { command: "ban", description: "封禁该用户" },
  { command: "unban", description: "解除封禁" },
  { command: "banned", description: "查看封禁名单" },
  { command: "words", description: "查看使用屏蔽词" },
  { command: "addword", description: "添加屏蔽词" },
  { command: "delword", description: "删除屏蔽词" },
  { command: "filter_on", description: "开启过滤" },
  { command: "filter_off", description: "关闭过滤" },
  { command: "autoban_set", description: "设置自动封禁规则" },
  { command: "autoban_reset", description: "清空命中记录" },
  { command: "autoban_on", description: "开启自动封禁" },
  { command: "autoban_off", description: "关闭自动封禁" },
  { command: "spam_set", description: "设置刷屏禁言规则" },
  { command: "spam_reset", description: "清空计数/解除禁言" },
  { command: "spam_on", description: "开启刷屏禁言" },
  { command: "spam_off", description: "关闭刷屏禁言" },
  { command: "help", description: "查看所有指令" },
  { command: "ping", description: "检查状态" },
  { command: "setmenu", description: "刷新菜单" }
];

const ADMIN_COMMAND_NAMES = new Set(ADMIN_COMMANDS.map(item => "/" + item.command));

// 命令菜单版本号：改动 USER_COMMANDS / ADMIN_COMMANDS 后改这个值，
// Worker 下次冷启动时自动重新注册菜单，不用手动跑 /setmenu。
const MENU_VERSION = "2026-12-10-menu-desc";

async function ensureMenuRegistered(env) {
  try {
    const current = await env.BOT_DATA.get("menu_version");
    if (current === MENU_VERSION) return;
    await registerCommands(env);
    await env.BOT_DATA.put("menu_version", MENU_VERSION);
  } catch (e) {
    console.error("ensureMenuRegistered failed:", e?.message || String(e));
  }
}

// 分级注册命令菜单：管理员菜单使用 chat_administrators 作用域，
// 只有管理群的创建者/管理员能看到；普通用户在任何位置只看到 /start。
async function registerCommands(env) {
  const adminId = adminChatId(env);
  await tg("setMyCommands", { commands: USER_COMMANDS, scope: { type: "default" } }, env);
  await tg("setMyCommands", { commands: USER_COMMANDS, scope: { type: "all_private_chats" } }, env);
  await tg("setMyCommands", { commands: USER_COMMANDS, scope: { type: "chat", chat_id: adminId } }, env);
  await tg("setMyCommands", { commands: ADMIN_COMMANDS, scope: { type: "chat_administrators", chat_id: adminId } }, env);
  // 机器人说明一律用简体中文。
  await tg("setMyShortDescription", { short_description: "直接发消息联系管理员。" }, env);
  await tg("setMyDescription", { description: USER_HELP_TEXT }, env);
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    selfOrigin = url.origin;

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

    if (url.pathname === "/verify" && request.method === "GET") {
      return new Response(VERIFY_PAGE_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" }
      });
    }

    if (url.pathname === "/verify/img" && request.method === "GET") {
      if (!env.BOT_DATA) return new Response("Worker configuration incomplete", { status: 500 });
      return handleVerifyImg(url, env);
    }

    if (url.pathname === "/verify/challenge" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.BOT_DATA) {
        return Response.json({ ok: false, error: "config" }, { status: 500 });
      }
      return handleVerifyChallenge(request, env);
    }

    if (url.pathname === "/verify/quiz" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.BOT_DATA) {
        return Response.json({ ok: false, error: "config" }, { status: 500 });
      }
      return handleVerifyQuiz(request, env);
    }

    if (url.pathname === "/verify/quiz/submit" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.BOT_DATA) {
        return Response.json({ ok: false, error: "config" }, { status: 500 });
      }
      return handleVerifyQuizSubmit(request, env);
    }

    if (url.pathname === "/verify/submit" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.BOT_DATA) {
        return Response.json({ ok: false, error: "config" }, { status: 500 });
      }
      return handleVerifySubmit(request, env);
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
      await ensureMenuRegistered(env);
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    // Webhook 去重：Telegram 在响应超时或连接异常时会重发同一条 update。
    // 没有去重时同一条用户消息会被处理两次；话题删除后重建要调好几
    // 次 Telegram 接口、响应慢，重发更容易撞上，两次处理会各自重建
    // 一个话题（2026-12-10 实测：删话题后用户发 1 条消息冒出两个话题）。
    // 先记再处理，24 小时过期；处理中途异常也照常返回 200，Telegram
    // 不会因此重发，所以先记不会丢消息。
    if (update.update_id != null) {
      const seenKey = `update_seen:${update.update_id}`;
      if (await env.BOT_DATA.get(seenKey)) {
        return new Response("OK", { status: 200 });
      }
      await env.BOT_DATA.put(seenKey, "1", { expirationTtl: 86400 });
    }

    try {
      if (update.message) {
        await handleMessage(update.message, env, ctx);
      }

      if (update.edited_message) {
        await handleEditedMessage(update.edited_message, env);
      }

      if (update.callback_query) {
        await handleCallbackQuery(update.callback_query, env);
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
  const info = [
    "📩 新用户会话",
    `用户 ID：${userId}`,
    `昵称：${displayName(user)}`,
    `用户名：${usernameText(user)}`,
    "",
    "直接在本话题内回复，即可发送给用户。",
    "管理命令也可在本话题或 General 中使用。"
  ].join("\n");

  // 建一个新话题、保存映射并发送资料卡，返回话题 ID 与发卡结果。
  const createAndCard = async () => {
    let topic;
    try {
      topic = await tg("createForumTopic", {
        chat_id: adminChatId(env),
        name: title
      }, env);
    } catch (e) {
      // 建话题撞上 Telegram 临时错误时隔一秒重试一次（2026-12-02 实测：
      // 验证回放时建话题失败，导致该用户整批扣留消息卡死）。
      console.error("createForumTopic failed, retrying once", userId, e && e.message);
      await new Promise(r => setTimeout(r, 1200));
      topic = await tg("createForumTopic", {
        chat_id: adminChatId(env),
        name: title
      }, env);
    }
    await env.BOT_DATA.put(key, String(topic.message_thread_id));
    await env.BOT_DATA.put(`topic_user:${topic.message_thread_id}`, String(userId));
    const card = await sendTopicInfoCard(userId, info, env, topic.message_thread_id);
    return { threadId: topic.message_thread_id, card };
  };

  let created = await createAndCard();
  if (!created.card.ok && created.card.missing) {
    // 幽灵话题：话题刚建好、在列表里能看到，但 Telegram 往里发消息却
    // 报 thread not found，资料卡两次都发不进去。这种话题留着只是
    // 空壳，当场删掉映射重建一个（最多一次），把卡发进新话题；
    // 第二个话题的发卡结果不再触发重建，后续转发自带失效自愈兜底。
    console.warn(`[topic] ghost topic ${created.threadId} for user ${userId}, recreating once`);
    await env.BOT_DATA.delete(`topic_user:${created.threadId}`);
    await env.BOT_DATA.delete(key);
    created = await createAndCard();
  }
  return created.threadId;
}

// 话题资料卡：发送失败绝不能中断建话题/转发主流程（2026-11-30 实测：
// 新用户验证通过后集中补转发时，发卡撞上临时故障会让整个话题永久
// 缺卡，后续消息又都正常转发，管理员还以为功能坏了）。失败重试一次，
// 再失败只记日志——消息转发优先，卡片只是锦上添花。
// 返回值：成功为 { ok: true }；两次都失败为 { ok: false, missing }，
// missing 表示最后一次失败属于 thread not found 类错误（话题不存在
// 或刚建好不可写），建话题方据此判断要不要当场重建话题。
async function sendTopicInfoCard(userId, info, env, threadId) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await tg("sendMessage", {
        chat_id: adminChatId(env),
        message_thread_id: threadId,
        text: info,
        reply_markup: profileButton(userId)
      }, env);
      return { ok: true };
    } catch (e) {
      lastError = e;
      console.error("topic info card failed", userId, e && e.message);
    }
  }
  return { ok: false, missing: isMissingTopicError(lastError) };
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

// ---------- 话题失效自愈 ----------
// 管理员在群里删掉某个用户话题后，KV 里的 user_topic 映射还指向旧
// 话题，往旧话题转发会报「thread not found」并丢消息。这里识别这类
// 报错，清掉旧映射、重建话题，并把失败的操作重试一次。
// （思路来自用户 @zxj868 的反馈与修复稿，2026-11-30 并入。）
function isMissingTopicError(error) {
  const msg = String(error?.message || error || "").toLowerCase();
  return /message_thread_id.*not\s*found|thread.*not\s*found|topic.*not\s*found|topic.*deleted|can'?t write to topic|forum topic/i.test(msg);
}

// 话题被管理员手动「关闭」（Telegram 报 TOPIC_CLOSED）。这不是话题丢了，
// 而是管理员主动结束了这段会话——等同于封禁用户：不要重建话题，
// 也不要转发；否则每次用户发消息都会建出一个新话题（2026-12-10 实测：
// 关一次话题后用户每发一条消息就重建一次，General 里连刷 6 条重建通知）。
function isTopicClosedError(error) {
  const msg = String(error?.message || error || "").toLowerCase();
  return /topic.*closed|closed.*topic|chat.*closed/i.test(msg);
}

async function recreateTopicForUser(userId, user, env, oldThreadId) {
  console.warn(`[topic] missing for user ${userId}, old thread ${oldThreadId}, recreating`);
  // 节流：60 秒内只重建一次，避免 KV 未扩散时连续消息各建一个话题。
  const lastRebuiltRaw = await env.BOT_DATA.get(`topic_rebuilt_at:${userId}`);
  const lastRebuilt = lastRebuiltRaw ? Number(lastRebuiltRaw) : 0;
  if (lastRebuilt && Date.now() - lastRebuilt < 60 * 1000) {
    const current = await env.BOT_DATA.get(`user_topic:${userId}`);
    if (current) {
      console.warn(`[topic] rebuild throttled for user ${userId}, reusing ${current}`);
      return Number(current);
    }
  }
  await env.BOT_DATA.put(`topic_rebuilt_at:${userId}`, String(Date.now()));
  if (oldThreadId) await env.BOT_DATA.delete(`topic_user:${oldThreadId}`);
  await env.BOT_DATA.delete(`user_topic:${userId}`);
  const newThreadId = await getTopicForUser(userId, user, env);
  try {
    await tg("sendMessage", {
      chat_id: adminChatId(env),
      text: [
        "♻️ 用户话题已自动重建",
        `用户 ID：${userId}`,
        "原因：原话题已不存在（可能被删除）。",
        `新话题 ID：${newThreadId}`
      ].join("\n")
    }, env);
  } catch {
    // 通知失败不影响消息转发，忽略即可。
  }
  return newThreadId;
}

// 把「发到管理群话题」的动作包一层：话题失效时重建并重试一次。
// 注意：Telegram 对已删除话题有时不报错，而是把消息悄悄发到 General，
// 返回的 Message 里 message_thread_id 与请求的不一致（或缺失）。
// 这种情况也要按话题失效处理，否则消息就留在 General 里。
async function withTopicRetry(userId, user, env, threadId, fn) {
  try {
    const result = await fn(threadId);
    const returnedThreadId = result && typeof result === "object" ? result.message_thread_id : undefined;
    if (returnedThreadId != null && Number(returnedThreadId) !== Number(threadId)) {
      throw new Error(`Telegram message landed in thread ${returnedThreadId ?? "General"} instead of ${threadId} (thread not found)`);
    }
    return { threadId, result };
  } catch (error) {
    // 话题已被管理员关闭：不重建、不重试。关闭 = 结束会话，等同于封禁用户。
    // 顺手把标记记上（关闭事件漏收时的兜底），以后该用户发消息直接
    // 走提醒分支，不再尝试转发。
    if (isTopicClosedError(error)) {
      console.warn(`[topic] closed for user ${userId}, thread ${threadId}, not recreating`);
      await env.BOT_DATA.put(`topic_closed:${userId}`, "1");
      return { threadId, result: null, closed: true };
    }
    if (!isMissingTopicError(error)) throw error;
    const newThreadId = await recreateTopicForUser(userId, user, env, threadId);
    return { threadId: newThreadId, result: await fn(newThreadId) };
  }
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

// ---------- 刷屏禁言（按消息条数：窗口内发够次数就禁言） ----------
// 与自动封禁并列：自动封禁看「命中屏蔽词次数」，刷屏禁言看「发消息
// 条数」。配置存 config:spam（默认关闭，窗口 1 分钟 / 5 条 / 禁言
// 10 分钟）；muteMs = 0 表示永久禁言。计数存 spam:<userId>（时间戳
// 数组，滑窗修剪），禁言状态存 muted:<userId>（"perm" 或到期时间）。
// 禁言期间的消息在 handleMessage 里静默丢弃：不转发、不回复。
async function getSpamConfig(env) {
  const raw = await env.BOT_DATA.get("config:spam");
  if (!raw) {
    return { enabled: false, windowMs: 60 * 1000, threshold: 5, muteMs: 10 * 60 * 1000 };
  }
  try {
    const value = JSON.parse(raw);
    return {
      enabled: value.enabled === true,
      windowMs: Number(value.windowMs) > 0 ? Number(value.windowMs) : 60 * 1000,
      threshold: Number(value.threshold) > 0 ? Math.floor(Number(value.threshold)) : 5,
      muteMs: Number(value.muteMs) >= 0 ? Number(value.muteMs) : 10 * 60 * 1000
    };
  } catch {
    return { enabled: false, windowMs: 60 * 1000, threshold: 5, muteMs: 10 * 60 * 1000 };
  }
}

async function saveSpamConfig(config, env) {
  await env.BOT_DATA.put("config:spam", JSON.stringify(config));
}

async function isMuted(userId, env) {
  const raw = await env.BOT_DATA.get(`muted:${userId}`);
  if (!raw) return false;
  if (raw === "perm") return true;
  const until = Number(raw);
  if (Number.isFinite(until) && until > Date.now()) return true;
  await env.BOT_DATA.delete(`muted:${userId}`);
  return false;
}

async function setMute(userId, muteMs, env) {
  if (!muteMs || muteMs <= 0) {
    await env.BOT_DATA.put(`muted:${userId}`, "perm");
    return;
  }
  await env.BOT_DATA.put(`muted:${userId}`, String(Date.now() + muteMs), {
    expirationTtl: Math.ceil(muteMs / 1000) + 60
  });
}

async function clearSpamState(userId, env) {
  await env.BOT_DATA.delete(`spam:${userId}`);
  await env.BOT_DATA.delete(`muted:${userId}`);
}

// 记录一条消息并判断是否触发禁言；触发时当场写入禁言状态并清零计数。
async function recordSpamMessage(userId, env) {
  const config = await getSpamConfig(env);
  if (!config.enabled) return { enabled: false, count: 0, muted: false };

  const now = Date.now();
  const key = `spam:${userId}`;
  let stamps = [];
  const raw = await env.BOT_DATA.get(key);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) stamps = parsed.map(Number).filter(Number.isFinite);
    } catch {
      stamps = [];
    }
  }

  const cutoff = now - config.windowMs;
  stamps = stamps.filter(time => time >= cutoff && time <= now);
  stamps.push(now);

  if (stamps.length >= config.threshold) {
    await setMute(userId, config.muteMs, env);
    await env.BOT_DATA.delete(key);
    return { enabled: true, count: stamps.length, muted: true, config };
  }

  const ttl = Math.max(60, Math.ceil(config.windowMs / 1000) + 60);
  await env.BOT_DATA.put(key, JSON.stringify(stamps), { expirationTtl: ttl });
  return { enabled: true, count: stamps.length, muted: false, config };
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

// Resolve a message being replied to (by its id in fromChatId) to the
// counterpart copy recorded in emap, or null when there is no mapping
// (info card, bot message, or a message older than the 3-day emap TTL).
async function resolveReplyTarget(env, fromChatId, repliedMessageId) {
  if (!fromChatId || !repliedMessageId) return null;
  try {
    const raw = await env.BOT_DATA.get(`emap:${fromChatId}:${repliedMessageId}`);
    if (!raw) return null;
    const target = JSON.parse(raw);
    if (target && target.c && target.m) return target;
  } catch {
    return null;
  }
  return null;
}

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

const VERIFY_PAGE_HTML = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>真人验证</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0; padding: 20px 16px 28px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--tg-theme-bg-color, #ffffff);
    color: var(--tg-theme-text-color, #222222);
    text-align: center;
  }
  h1 { font-size: 20px; margin: 6px 0 4px; }
  .sub { margin: 0 0 16px; font-size: 14px; opacity: .72; }
  #sliderBox { display: none; }
  #stage {
    position: relative; width: 320px; max-width: 100%; aspect-ratio: 2 / 1;
    margin: 0 auto; border-radius: 12px; overflow: hidden;
    background: var(--tg-theme-secondary-bg-color, #f0f0f2);
    box-shadow: 0 2px 14px rgba(0,0,0,.18);
    touch-action: none; user-select: none; -webkit-user-select: none;
  }
  #bg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  #piece {
    position: absolute; width: 15%; aspect-ratio: 1 / 1; display: block;
    filter: drop-shadow(0 2px 5px rgba(0,0,0,.45)); pointer-events: none;
  }
  #track {
    position: relative; width: 320px; max-width: 100%; height: 46px;
    margin: 18px auto 4px; border-radius: 23px;
    background: var(--tg-theme-secondary-bg-color, #f0f0f2);
    box-shadow: inset 0 1px 4px rgba(0,0,0,.15);
    touch-action: none; user-select: none; -webkit-user-select: none;
  }
  #trackHint {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    font-size: 13px; opacity: .45; pointer-events: none;
  }
  #handle {
    position: absolute; top: 3px; left: 0; width: 58px; height: 40px; border-radius: 20px;
    background: var(--tg-theme-button-color, #2481cc);
    color: var(--tg-theme-button-text-color, #ffffff);
    display: flex; align-items: center; justify-content: center;
    font-size: 19px; cursor: grab; box-shadow: 0 2px 8px rgba(0,0,0,.3);
  }
  #status { min-height: 22px; margin: 12px 0 6px; font-size: 15px; }
  #status.err { color: #d33; }
  #status.ok { color: #2a9d3a; font-weight: 600; }
  .linkbtn {
    border: none; background: none; font-size: 14px; cursor: pointer;
    color: var(--tg-theme-link-color, #2481cc); padding: 8px 12px;
  }
  .linkbtn:disabled { opacity: .4; cursor: default; }
  #toQuiz { margin-top: 2px; font-weight: 600; }
  #quizBox { display: none; width: 320px; max-width: 100%; margin: 0 auto; }
  #quizQ { font-size: 17px; font-weight: 600; margin: 10px 0 14px; }
  .quizOpt {
    display: block; width: 100%; margin: 8px 0; padding: 13px 10px;
    font-size: 16px; border-radius: 12px; cursor: pointer;
    border: 1px solid var(--tg-theme-hint-color, #cccccc);
    background: var(--tg-theme-secondary-bg-color, #f0f0f2);
    color: var(--tg-theme-text-color, #222222);
  }
  .quizOpt:active { background: var(--tg-theme-button-color, #2481cc); color: #fff; }
</style>
</head>
<body>
  <h1>🧩 真人验证</h1>
  <p class="sub" id="subtitle">先答一道算术题，答对即可通过验证</p>
  <div id="sliderBox">
    <div id="stage"><img id="bg" alt=""><img id="piece" alt=""></div>
    <div id="track"><div id="trackHint">拖动滑块完成拼图</div><div id="handle">⇆</div></div>
  </div>
  <div id="quizBox">
    <p id="quizQ"></p>
    <div id="quizOpts"></div>
  </div>
  <p id="status">加载中…</p>
  <button id="refresh" class="linkbtn" type="button">换一题</button>
  <button id="toQuiz" class="linkbtn" type="button">答题不方便？改用滑块验证</button>
<script>
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = tg ? (tg.initData || "") : "";
  var stage = document.getElementById("stage");
  var bg = document.getElementById("bg");
  var piece = document.getElementById("piece");
  var track = document.getElementById("track");
  var handle = document.getElementById("handle");
  var status = document.getElementById("status");
  var refreshBtn = document.getElementById("refresh");
  var toQuizBtn = document.getElementById("toQuiz");
  var sliderBox = document.getElementById("sliderBox");
  var quizBox = document.getElementById("quizBox");
  var quizQ = document.getElementById("quizQ");
  var quizOpts = document.getElementById("quizOpts");
  var subtitle = document.getElementById("subtitle");
  var S = null; // { nonce, w, h, piece, py }
  var mode = "quiz"; // "quiz" | "slider"：当前显示的验证方式（答题优先）
  var dragT = 0, dragging = false, busy = false;

  function setStatus(text, cls) {
    status.textContent = text;
    status.className = cls || "";
  }
  function layout() {
    if (!S) return;
    var stageW = stage.clientWidth;
    var scale = stageW / S.w;
    piece.style.top = (S.py * scale) + "px";
    piece.style.left = (dragT * (S.w - S.piece) * scale) + "px";
    var trackW = track.clientWidth;
    handle.style.left = (dragT * (trackW - handle.offsetWidth)) + "px";
  }
  function loadChallenge() {
    busy = true; refreshBtn.disabled = true;
    setStatus("加载中…");
    fetch("/verify/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initData })
    }).then(function (r) { return r.json(); }).then(function (data) {
      busy = false; refreshBtn.disabled = false;
      if (!data || !data.ok) {
        if (data && data.error === "cooldown") {
          setStatus("错误次数过多，请 1 分钟后再试。", "err");
        }
        else if (data && data.error === "banned") setStatus("你目前无法使用此机器人。", "err");
        else setStatus("加载失败，请关闭后重试。", "err");
        return;
      }
      S = data; dragT = 0;
      bg.src = "/verify/img?nonce=" + S.nonce + "&part=bg";
      piece.src = "/verify/img?nonce=" + S.nonce + "&part=piece";
      layout();
      setStatus("拖动滑块，把拼图块对准缺口。");
    }).catch(function () {
      busy = false; refreshBtn.disabled = false;
      setStatus("网络错误，请重试。", "err");
    });
  }
  function submit() {
    if (!S || busy) return;
    busy = true;
    var x = Math.round(dragT * (S.w - S.piece));
    fetch("/verify/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initData, nonce: S.nonce, x: x })
    }).then(function (r) { return r.json(); }).then(function (data) {
      busy = false;
      if (data && data.ok) {
        setStatus("✅ 验证通过！正在返回聊天…", "ok");
        if (tg) { try { tg.close(); } catch (e) {} }
        return;
      }
      if (data && data.error === "locked") {
        setStatus("滑块错误次数过多，请关闭页面改用答题验证，或 1 分钟后再试。", "err");
        S = null;
        return;
      }
      if (data && data.error === "expired") {
        setStatus("题目已过期，已为你换一题。", "err");
        loadChallenge();
        return;
      }
      setStatus("位置不对，再试一次。", "err");
      dragT = 0; layout();
    }).catch(function () {
      busy = false;
      setStatus("网络错误，请重试。", "err");
    });
  }
  function renderQuiz(data) {
    quizQ.textContent = data.q;
    quizOpts.innerHTML = "";
    data.options.forEach(function (opt, idx) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "quizOpt";
      b.textContent = opt;
      b.addEventListener("click", function () { submitQuiz(idx); });
      quizOpts.appendChild(b);
    });
  }
  function loadQuiz() {
    if (busy) return;
    busy = true; refreshBtn.disabled = true;
    fetch("/verify/quiz", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initData })
    }).then(function (r) { return r.json(); }).then(function (data) {
      busy = false; refreshBtn.disabled = false;
      if (!data || !data.ok) {
        if (data && data.error === "cooldown") setStatus("错误次数过多，请 1 分钟后再试。", "err");
        else if (data && data.error === "banned") setStatus("你目前无法使用此机器人。", "err");
        else setStatus("加载失败，请重试。", "err");
        return;
      }
      mode = "quiz";
      sliderBox.style.display = "none";
      quizBox.style.display = "block";
      renderQuiz(data);
      setStatus("点一个答案。");
    }).catch(function () {
      busy = false; refreshBtn.disabled = false;
      setStatus("网络错误，请重试。", "err");
    });
  }
  function showSlider() {
    if (busy) return;
    mode = "slider";
    quizBox.style.display = "none";
    toQuizBtn.style.display = "none";
    sliderBox.style.display = "block";
    subtitle.textContent = "拖动滑块，把拼图块对准图中的缺口";
    loadChallenge();
  }
  function submitQuiz(idx) {
    if (busy) return;
    busy = true;
    fetch("/verify/quiz/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initData, choice: idx })
    }).then(function (r) { return r.json(); }).then(function (data) {
      busy = false;
      if (data && data.ok) {
        setStatus("✅ 验证通过！正在返回聊天…", "ok");
        if (tg) { try { tg.close(); } catch (e) {} }
        return;
      }
      if (data && data.error === "locked") {
        setStatus("答错次数过多，请 1 分钟后再试。", "err");
        quizOpts.innerHTML = "";
        return;
      }
      if (data && data.error === "expired") {
        setStatus("题目已过期，已为你换一题。", "err");
        loadQuiz();
        return;
      }
      if (data && data.q) {
        renderQuiz(data);
        setStatus("答错了，换一题再试。", "err");
        return;
      }
      setStatus("出错了，请重试。", "err");
    }).catch(function () {
      busy = false;
      setStatus("网络错误，请重试。", "err");
    });
  }
  function pointerX(evt) {
    if (evt.touches && evt.touches.length) return evt.touches[0].clientX;
    return evt.clientX;
  }
  function onMove(evt) {
    if (!dragging || !S) return;
    var rect = track.getBoundingClientRect();
    var usable = rect.width - handle.offsetWidth;
    var t = (pointerX(evt) - rect.left - handle.offsetWidth / 2) / usable;
    dragT = Math.max(0, Math.min(1, t));
    layout();
    if (evt.cancelable) evt.preventDefault();
  }
  function onDown(evt) {
    if (!S || busy) return;
    dragging = true;
    onMove(evt);
    if (evt.cancelable) evt.preventDefault();
  }
  function onUp() {
    if (!dragging) return;
    dragging = false;
    submit();
  }
  [track, stage].forEach(function (el) {
    el.addEventListener("pointerdown", onDown);
  });
  window.addEventListener("pointermove", onMove, { passive: false });
  window.addEventListener("pointerup", onUp);
  window.addEventListener("resize", layout);
  refreshBtn.addEventListener("click", function () {
    if (busy) return;
    if (mode === "quiz") loadQuiz(); else loadChallenge();
  });
  toQuizBtn.addEventListener("click", showSlider);

  if (tg) { try { tg.ready(); tg.expand(); } catch (e) {} }
  if (!initData) {
    setStatus("请从 Telegram 里打开本页完成验证。", "err");
    refreshBtn.disabled = true;
    return;
  }
  loadQuiz();
})();
</script>
</body>
</html>
`;

// ================= 私聊真人验证（答题优先，滑块兜底） =================
// 流程：未验证用户（含老用户）私聊发消息 → 消息先扣在 KV（vhold:），
// 机器人回一条带 Web App 按钮的验证提示；用户点开小程序先答一道三数
// 加减题（答案 0–20，正确答案只存服务端 vquiz:，页面拿不到答案），
// 答对即通过；答题不方便可切换滑块拼图（/verify/submit 核对，拼图
// 缺口坐标只存服务端）。通过后写入 verified:（永久免验证），并把
// 扣下的消息按原顺序走正常流程补转发。
// BotFather 无需任何设置：内联按钮的 web_app 直接打开 Worker 的
// /verify 页面。答错 3 次与滑块共用 60 秒冷却（vcool:）；题目 5 分钟过期。
// KV 键：verified:<userId> / vhold:<userId> / vprompt:<userId> /
//       vchal:<nonce> / vchal_user:<userId> / vquiz:<userId> / vcool:<userId>

let selfOrigin = "";

async function isVerified(userId, env) {
  return (await env.BOT_DATA.get(`verified:${userId}`)) === "1";
}

async function holdMessage(message, env) {
  const userId = String(message.from.id);
  const key = `vhold:${userId}`;
  let list = [];
  try {
    list = JSON.parse((await env.BOT_DATA.get(key)) || "[]");
  } catch {
    list = [];
  }
  if (Array.isArray(list) && list.length < 5) {
    list.push(message);
    await env.BOT_DATA.put(key, JSON.stringify(list), { expirationTtl: 86400 });
  }
}

async function sendVerifyPrompt(message, env, force = false) {
  const userId = String(message.from.id);
  const now = Date.now();
  if (!force) {
    const last = Number((await env.BOT_DATA.get(`vprompt:${userId}`)) || 0);
    if (now - last < 10 * 60 * 1000) return;
  }
  await env.BOT_DATA.put(`vprompt:${userId}`, String(now), { expirationTtl: 3600 });
  const keyboard = {
    inline_keyboard: [
      ...(selfOrigin
        ? [[{ text: "🧮 答题验证（推荐）", web_app: { url: `${selfOrigin}/verify` } }]]
        : []),
      [{ text: "💬 直接在聊天里答题", callback_data: "vnet" }]
    ]
  };
  await tg("sendMessage", {
    chat_id: message.chat.id,
    text: [
      "👋 第一次联系需要先完成一次真人验证（防止广告机器人骚扰）。",
      "点下方第一个按钮，答一道算术题即可通过——只需这一次，之后直接聊天。",
      "如果验证页打不开（网络原因），点第二个按钮，直接在聊天里答题也可以。",
      "验证完成后，你刚才发送的消息会自动转给管理员。"
    ].join("\n"),
    reply_markup: keyboard
  }, env);
}

async function replayHeldMessages(userId, env) {
  const key = `vhold:${userId}`;
  let list = [];
  try {
    list = JSON.parse((await env.BOT_DATA.get(key)) || "[]");
  } catch {
    list = [];
  }
  if (!Array.isArray(list) || list.length === 0) return;
  // 成功一条才删一条：先转发、后清理。旧实现先删后转，一条失败
  // （如建话题撞上 Telegram 临时错误）整批扣留消息就永久卡死，
  // 用户却已收到「已转给管理员」的通知（2026-12-02 实测事故）。
  const doneIds = new Set();
  for (const held of list) {
    if (held && held.from && held.chat) {
      // 逐条隔离：一条补转发失败不能连累后面几条一起丢。
      try {
        await processUserMessage(held, env, { skipAck: true });
        doneIds.add(held.message_id);
      } catch (e) {
        console.error("replay held message failed", userId, e && e.message);
      }
    } else if (held) {
      doneIds.add(held.message_id);
    }
  }
  if (doneIds.size === 0) return;
  // 重新读取当前扣留列表再删已成功的：回放期间新扣下的消息
  // （如验证标记 KV 同步延迟导致的重复扣留）不能被误删。
  let current = [];
  try {
    current = JSON.parse((await env.BOT_DATA.get(key)) || "[]");
  } catch {
    current = [];
  }
  if (!Array.isArray(current)) current = [];
  const remaining = current.filter(m => !doneIds.has(m && m.message_id));
  if (remaining.length === 0) {
    await env.BOT_DATA.delete(key);
  } else if (remaining.length !== current.length) {
    await env.BOT_DATA.put(key, JSON.stringify(remaining), { expirationTtl: 86400 });
  }
}

// Telegram Web App initData 签名校验（HMAC-SHA256，密钥由 BOT_TOKEN 派生）。
async function validateInitData(initData, botToken) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const checkString = [...params.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const encoder = new TextEncoder();
    const secretKey = await crypto.subtle.importKey(
      "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const secretBytes = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));
    const key = await crypto.subtle.importKey(
      "raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(checkString));
    const hex = [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== hash) return null;
    const authDate = Number(params.get("auth_date") || 0);
    if (!authDate || Date.now() / 1000 - authDate > 3600) return null;
    const user = JSON.parse(params.get("user") || "null");
    if (!user || !user.id) return null;
    return user;
  } catch {
    return null;
  }
}

// ---------- 拼图图片生成（种子确定性渲染，Worker 本地出 PNG） ----------
const PUZZLE_W = 320;
const PUZZLE_H = 160;
const PIECE_SIZE = 48;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PUZZLE_PALETTES = [
  { top: [43, 72, 128], bottom: [122, 178, 224], accents: [[255, 183, 77], [129, 212, 250], [255, 138, 128], [179, 157, 217]] },
  { top: [27, 94, 79], bottom: [129, 199, 168], accents: [[255, 213, 79], [255, 138, 128], [144, 202, 249], [255, 255, 255]] },
  { top: [84, 52, 128], bottom: [186, 143, 216], accents: [[255, 171, 145], [128, 222, 234], [255, 241, 118], [255, 255, 255]] },
  { top: [146, 74, 42], bottom: [240, 178, 106], accents: [[129, 212, 250], [255, 255, 255], [179, 157, 217], [255, 110, 110]] }
];

function renderScene(seed) {
  const rnd = mulberry32(seed);
  const palette = PUZZLE_PALETTES[Math.floor(rnd() * PUZZLE_PALETTES.length)];
  const px = new Uint8Array(PUZZLE_W * PUZZLE_H * 4);
  for (let y = 0; y < PUZZLE_H; y++) {
    const t = y / (PUZZLE_H - 1);
    const r = Math.round(palette.top[0] + (palette.bottom[0] - palette.top[0]) * t);
    const g = Math.round(palette.top[1] + (palette.bottom[1] - palette.top[1]) * t);
    const b = Math.round(palette.top[2] + (palette.bottom[2] - palette.top[2]) * t);
    for (let x = 0; x < PUZZLE_W; x++) {
      const i = (y * PUZZLE_W + x) * 4;
      px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
    }
  }
  const blend = (x, y, color, alpha) => {
    if (x < 0 || y < 0 || x >= PUZZLE_W || y >= PUZZLE_H) return;
    const i = (y * PUZZLE_W + x) * 4;
    px[i] = Math.round(px[i] * (1 - alpha) + color[0] * alpha);
    px[i + 1] = Math.round(px[i + 1] * (1 - alpha) + color[1] * alpha);
    px[i + 2] = Math.round(px[i + 2] * (1 - alpha) + color[2] * alpha);
  };
  for (let c = 0; c < 26; c++) {
    const cx = Math.floor(rnd() * PUZZLE_W);
    const cy = Math.floor(rnd() * PUZZLE_H);
    const radius = 8 + Math.floor(rnd() * 34);
    const color = palette.accents[Math.floor(rnd() * palette.accents.length)];
    const alpha = 0.1 + rnd() * 0.2;
    for (let y = cy - radius; y <= cy + radius; y++) {
      for (let x = cx - radius; x <= cx + radius; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy <= radius * radius) blend(x, y, color, alpha);
      }
    }
  }
  for (let s = 0; s < 350; s++) {
    const x = Math.floor(rnd() * PUZZLE_W);
    const y = Math.floor(rnd() * PUZZLE_H);
    blend(x, y, rnd() > 0.5 ? [255, 255, 255] : [0, 0, 0], 0.05 + rnd() * 0.08);
  }
  return px;
}

function insideRoundedRect(x, y, rx, ry, w, h, r) {
  const cx = Math.max(rx + r, Math.min(x, rx + w - r));
  const cy = Math.max(ry + r, Math.min(y, ry + h - r));
  const dx = x - cx, dy = y - cy;
  return x >= rx && x < rx + w && y >= ry && y < ry + h && dx * dx + dy * dy <= r * r;
}

function drawGap(px, gx, gy) {
  for (let y = gy - 2; y < gy + PIECE_SIZE + 2; y++) {
    for (let x = gx - 2; x < gx + PIECE_SIZE + 2; x++) {
      if (x < 0 || y < 0 || x >= PUZZLE_W || y >= PUZZLE_H) continue;
      const outer = insideRoundedRect(x, y, gx, gy, PIECE_SIZE, PIECE_SIZE, 9);
      const inner = insideRoundedRect(x, y, gx + 2, gy + 2, PIECE_SIZE - 4, PIECE_SIZE - 4, 7);
      const i = (y * PUZZLE_W + x) * 4;
      if (outer && !inner) {
        px[i] = 255; px[i + 1] = 255; px[i + 2] = 255; px[i + 3] = 235;
      } else if (inner) {
        px[i] = Math.round(px[i] * 0.35);
        px[i + 1] = Math.round(px[i + 1] * 0.35);
        px[i + 2] = Math.round(px[i + 2] * 0.35);
      }
    }
  }
}

function cropPiece(px, gx, gy) {
  const out = new Uint8Array(PIECE_SIZE * PIECE_SIZE * 4);
  for (let y = 0; y < PIECE_SIZE; y++) {
    for (let x = 0; x < PIECE_SIZE; x++) {
      const oi = (y * PIECE_SIZE + x) * 4;
      if (!insideRoundedRect(x, y, 0, 0, PIECE_SIZE, PIECE_SIZE, 9)) {
        out[oi + 3] = 0;
        continue;
      }
      const si = ((gy + y) * PUZZLE_W + (gx + x)) * 4;
      out[oi] = px[si]; out[oi + 1] = px[si + 1]; out[oi + 2] = px[si + 2]; out[oi + 3] = 255;
      const inner = insideRoundedRect(x, y, 2, 2, PIECE_SIZE - 4, PIECE_SIZE - 4, 7);
      if (!inner) {
        out[oi] = 255; out[oi + 1] = 255; out[oi + 2] = 255; out[oi + 3] = 225;
      }
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcData = new Uint8Array(4 + data.length);
  crcData.set(out.subarray(4, 8), 0);
  crcData.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcData));
  return out;
}

async function encodePNG(width, height, rgba) {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const compressedStream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = new Uint8Array(await new Response(compressedStream).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [signature, pngChunk("IHDR", ihdr), pngChunk("IDAT", compressed), pngChunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

// ---------- 验证接口 ----------

// ---------- 答题验证（三数加减，优先推荐） ----------
// 题目由服务端随机生成：a ± b ± c = ?（a 取 2–12，b、c 取 1–9，两个
// 运算符随机、加法略多；中间结果与最终答案都必须 >= 0，最终答案
// <= 20，不满足就重新生成）。正确答案只存服务端 vquiz:；4 个选项是
// 答案加 3 个相近的干扰数（0–30 内、互不重复、顺序打乱）。页面答题
// 与聊天答题共用本生成器；答错换新题，答错 3 次与滑块共用 60 秒
// 冷却（vcool:）；题目 5 分钟过期。
function makeQuizQuestion() {
  let a, b, c, op1, op2, mid, ans;
  do {
    a = 2 + Math.floor(Math.random() * 11); // 2..12
    b = 1 + Math.floor(Math.random() * 9); // 1..9
    c = 1 + Math.floor(Math.random() * 9); // 1..9
    op1 = Math.random() < 0.6 ? 1 : -1;
    op2 = Math.random() < 0.6 ? 1 : -1;
    mid = a + op1 * b;
    ans = mid + op2 * c;
  } while (mid < 0 || ans < 0 || ans > 20);
  const picked = new Set();
  const offsets = [1, -1, 2, -2, 3, -3, 10, -10, 4, -4, 5, -5];
  for (let i = offsets.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [offsets[i], offsets[j]] = [offsets[j], offsets[i]];
  }
  for (const off of offsets) {
    if (picked.size >= 3) break;
    const v = ans + off;
    if (v >= 0 && v <= 30 && v !== ans) picked.add(v);
  }
  // 偏移凑不齐 3 个时从 0..30 顺序补足（ans <= 20，必然补得齐）。
  for (let v = 0; picked.size < 3 && v <= 30; v++) {
    if (v !== ans) picked.add(v);
  }
  const options = [String(ans), ...[...picked].map(String)];
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [options[i], options[j]] = [options[j], options[i]];
  }
  return {
    q: `${a} ${op1 > 0 ? "+" : "-"} ${b} ${op2 > 0 ? "+" : "-"} ${c} = ?`,
    options,
    correct: options.indexOf(String(ans))
  };
}

async function sliderFailTotal(userId, env) {
  return Number((await env.BOT_DATA.get(`vfail:${userId}`)) || 0);
}

async function handleVerifyQuiz(request, env) {
  const body = await request.json().catch(() => null);
  const user = body?.initData ? await validateInitData(body.initData, env.BOT_TOKEN) : null;
  if (!user) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const userId = String(user.id);
  if (await isBanned(userId, env)) {
    return Response.json({ ok: false, error: "banned" }, { status: 403 });
  }
  const cooldownUntil = Number((await env.BOT_DATA.get(`vcool:${userId}`)) || 0);
  if (Date.now() < cooldownUntil) {
    return Response.json({ ok: false, error: "cooldown" }, { status: 429 });
  }
  const question = makeQuizQuestion();
  // 保留已有题目的累计答错数：刷新或重开页面不能把防刷计数清零
  // （与聊天答题 sendChatQuiz 的处理一致）。
  let fails = 0;
  try {
    const existing = JSON.parse((await env.BOT_DATA.get(`vquiz:${userId}`)) || "null");
    if (existing && typeof existing.fails === "number") fails = existing.fails;
  } catch {}
  const record = { correct: question.correct, fails, exp: Date.now() + 5 * 60 * 1000 };
  await env.BOT_DATA.put(`vquiz:${userId}`, JSON.stringify(record), { expirationTtl: 360 });
  return Response.json({ ok: true, q: question.q, options: question.options });
}

async function handleVerifyQuizSubmit(request, env) {
  const body = await request.json().catch(() => null);
  const user = body?.initData ? await validateInitData(body.initData, env.BOT_TOKEN) : null;
  if (!user) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const userId = String(user.id);
  const raw = await env.BOT_DATA.get(`vquiz:${userId}`);
  if (!raw) return Response.json({ ok: false, error: "expired" });
  const record = JSON.parse(raw);
  if (Date.now() > record.exp) {
    await env.BOT_DATA.delete(`vquiz:${userId}`);
    return Response.json({ ok: false, error: "expired" });
  }
  if (Number(body?.choice) === record.correct) {
    await env.BOT_DATA.delete(`vquiz:${userId}`);
    await completeVerification(userId, env);
    return Response.json({ ok: true });
  }
  record.fails += 1;
  if (record.fails >= 3) {
    await env.BOT_DATA.delete(`vquiz:${userId}`);
    await env.BOT_DATA.put(`vcool:${userId}`, String(Date.now() + 60 * 1000), { expirationTtl: 120 });
    return Response.json({ ok: false, error: "locked" });
  }
  const question = makeQuizQuestion();
  const next = { correct: question.correct, fails: record.fails, exp: record.exp };
  await env.BOT_DATA.put(`vquiz:${userId}`, JSON.stringify(next), { expirationTtl: 360 });
  return Response.json({ ok: false, error: "wrong", q: question.q, options: question.options });
}

// 验证通过的统一收尾（滑块与答题共用）：打标、清失败计数、发确认、
// 补转发扣下的消息；封禁用户只清扣留并提示。
async function completeVerification(userId, env) {
  await env.BOT_DATA.put(`verified:${userId}`, "1");
  await env.BOT_DATA.delete(`vfail:${userId}`);
  if (await isBanned(userId, env)) {
    await env.BOT_DATA.delete(`vhold:${userId}`);
    await tg("sendMessage", {
      chat_id: Number(userId),
      text: "你目前无法向此机器人发送消息。"
    }, env);
    return;
  }
  // 先补转发再发通知：旧顺序先通知后补发，补发失败时用户已被告知
  // 「已转给管理员」而消息实际卡死（2026-12-02 实测）。补发后仍有
  // 残留时改用如实文案，残留会在用户下次发消息时自愈补发。
  await replayHeldMessages(userId, env);
  const stillHeld = await env.BOT_DATA.get(`vhold:${userId}`);
  await tg("sendMessage", {
    chat_id: Number(userId),
    text: stillHeld
      ? "✅ 验证通过！你的消息已收到，管理员会尽快查看。之后直接发消息即可，不用再验证。"
      : "✅ 验证通过！你的消息已转给管理员，之后直接发消息即可，不用再验证。"
  }, env);
}

// ---------- 聊天答题验证（验证页打不开时的全网通入口） ----------
// 验证页托管在 workers.dev，部分网络打不开。提示消息上的
// 「💬 直接在聊天里答题」按钮走 callback，全程在 Telegram
// 内出题点选，不依赖任何外部网络。与页面答题共用题目生成器、
// vquiz: 状态和 completeVerification 收尾，防刷规则一致。
async function sendChatQuiz(userId, chatId, env) {
  let fails = 0;
  try {
    const existing = JSON.parse((await env.BOT_DATA.get(`vquiz:${userId}`)) || "null");
    if (existing && typeof existing.fails === "number") fails = existing.fails;
  } catch {}
  const question = makeQuizQuestion();
  const record = { correct: question.correct, fails, exp: Date.now() + 5 * 60 * 1000 };
  await env.BOT_DATA.put(`vquiz:${userId}`, JSON.stringify(record), { expirationTtl: 360 });
  await tg("sendMessage", {
    chat_id: chatId,
    text: `答题验证（答对即可通过）：\n\n${question.q}`,
    reply_markup: {
      inline_keyboard: question.options.map((opt, i) => [{ text: opt, callback_data: `vq:${i}` }])
    }
  }, env);
}

async function handleCallbackQuery(query, env) {
  const userId = String(query.from?.id || "");
  const chat = query.message?.chat;
  const messageId = query.message?.message_id;
  const data = query.data || "";
  const answer = async (text) => {
    try {
      await tg("answerCallbackQuery", {
        callback_query_id: query.id,
        ...(text ? { text } : {})
      }, env);
    } catch {}
  };
  if (!userId || !chat || chat.type !== "private") {
    await answer();
    return;
  }
  if (await isVerified(userId, env)) {
    await answer("你已经验证过了，可以直接发消息。");
    return;
  }
  if (await isBanned(userId, env)) {
    await answer("你目前无法使用此机器人。");
    return;
  }
  if (data === "vnet") {
    const cooldownUntil = Number((await env.BOT_DATA.get(`vcool:${userId}`)) || 0);
    if (Date.now() < cooldownUntil) {
      await answer("错误次数过多，请 1 分钟后再试。");
      return;
    }
    await answer();
    await sendChatQuiz(userId, chat.id, env);
    return;
  }
  if (data.startsWith("vq:")) {
    const choice = Number(data.slice(3));
    const raw = await env.BOT_DATA.get(`vquiz:${userId}`);
    if (!raw) {
      await answer("题目已过期，请重新点验证按钮。");
      return;
    }
    const record = JSON.parse(raw);
    if (Date.now() > record.exp) {
      await env.BOT_DATA.delete(`vquiz:${userId}`);
      await answer("题目已过期，请重新点验证按钮。");
      return;
    }
    if (choice === record.correct) {
      await env.BOT_DATA.delete(`vquiz:${userId}`);
      await answer("✅ 答对了！");
      if (messageId) {
        try {
          await tg("editMessageText", {
            chat_id: chat.id,
            message_id: messageId,
            text: "✅ 答题验证通过！"
          }, env);
        } catch {}
      }
      await completeVerification(userId, env);
      return;
    }
    record.fails += 1;
    if (record.fails >= 3) {
      await env.BOT_DATA.delete(`vquiz:${userId}`);
      await env.BOT_DATA.put(`vcool:${userId}`, String(Date.now() + 60 * 1000), { expirationTtl: 120 });
      await answer("答错次数过多，请 1 分钟后再试。");
      if (messageId) {
        try {
          await tg("editMessageText", {
            chat_id: chat.id,
            message_id: messageId,
            text: "❌ 答错次数过多，请 1 分钟后重新验证。"
          }, env);
        } catch {}
      }
      return;
    }
    const question = makeQuizQuestion();
    const next = { correct: question.correct, fails: record.fails, exp: record.exp };
    await env.BOT_DATA.put(`vquiz:${userId}`, JSON.stringify(next), { expirationTtl: 360 });
    await answer("答错了，换一题再试。");
    if (messageId) {
      try {
        await tg("editMessageText", {
          chat_id: chat.id,
          message_id: messageId,
          text: `答题验证（答对即可通过）：\n\n${question.q}`,
          reply_markup: {
            inline_keyboard: question.options.map((opt, i) => [{ text: opt, callback_data: `vq:${i}` }])
          }
        }, env);
      } catch {}
    }
    return;
  }
  await answer();
}

async function handleVerifyChallenge(request, env) {
  const body = await request.json().catch(() => null);
  const user = body?.initData ? await validateInitData(body.initData, env.BOT_TOKEN) : null;
  if (!user) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const userId = String(user.id);
  if (await isBanned(userId, env)) {
    return Response.json({ ok: false, error: "banned" }, { status: 403 });
  }
  const cooldownUntil = Number((await env.BOT_DATA.get(`vcool:${userId}`)) || 0);
  if (Date.now() < cooldownUntil) {
    return Response.json({ ok: false, error: "cooldown" }, { status: 429 });
  }
  const oldNonce = await env.BOT_DATA.get(`vchal_user:${userId}`);
  if (oldNonce) await env.BOT_DATA.delete(`vchal:${oldNonce}`);
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  const gx = 56 + Math.floor(rnd() * (PUZZLE_W - PIECE_SIZE - 72));
  const gy = 14 + Math.floor(rnd() * (PUZZLE_H - PIECE_SIZE - 28));
  const record = {
    userId, seed, gx, gy,
    exp: Date.now() + 5 * 60 * 1000,
    fails: 0,
    createdAt: Date.now()
  };
  await env.BOT_DATA.put(`vchal:${nonce}`, JSON.stringify(record), { expirationTtl: 360 });
  await env.BOT_DATA.put(`vchal_user:${userId}`, nonce, { expirationTtl: 360 });
  // 只下发拼图块的纵向位置（gy），横向缺口坐标 gx 只存服务端。
  const failsTotal = await sliderFailTotal(userId, env);
  return Response.json({ ok: true, nonce, w: PUZZLE_W, h: PUZZLE_H, piece: PIECE_SIZE, py: gy, failsTotal });
}

async function handleVerifyImg(url, env) {
  const nonce = url.searchParams.get("nonce") || "";
  const part = url.searchParams.get("part");
  const raw = nonce ? await env.BOT_DATA.get(`vchal:${nonce}`) : null;
  if (!raw) return new Response("Not found", { status: 404 });
  const record = JSON.parse(raw);
  if (Date.now() > record.exp) return new Response("Gone", { status: 410 });
  const scene = renderScene(record.seed);
  let png;
  if (part === "piece") {
    png = await encodePNG(PIECE_SIZE, PIECE_SIZE, cropPiece(scene, record.gx, record.gy));
  } else {
    drawGap(scene, record.gx, record.gy);
    png = await encodePNG(PUZZLE_W, PUZZLE_H, scene);
  }
  return new Response(png, {
    headers: { "content-type": "image/png", "cache-control": "no-store" }
  });
}

async function handleVerifySubmit(request, env) {
  const body = await request.json().catch(() => null);
  const user = body?.initData ? await validateInitData(body.initData, env.BOT_TOKEN) : null;
  if (!user) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const userId = String(user.id);
  const nonce = String(body?.nonce || "");
  const raw = nonce ? await env.BOT_DATA.get(`vchal:${nonce}`) : null;
  if (!raw) return Response.json({ ok: false, error: "expired" });
  const record = JSON.parse(raw);
  if (record.userId !== userId || Date.now() > record.exp) {
    return Response.json({ ok: false, error: "expired" });
  }
  const x = Number(body?.x);
  const elapsed = Date.now() - record.createdAt;
  const passed = Number.isFinite(x) && Math.abs(x - record.gx) <= 8 && elapsed >= 700;
  if (!passed) {
    record.fails += 1;
    const failsTotal = (await sliderFailTotal(userId, env)) + 1;
    await env.BOT_DATA.put(`vfail:${userId}`, String(failsTotal), { expirationTtl: 3600 });
    if (record.fails >= 3) {
      await env.BOT_DATA.delete(`vchal:${nonce}`);
      await env.BOT_DATA.delete(`vchal_user:${userId}`);
      await env.BOT_DATA.put(`vcool:${userId}`, String(Date.now() + 60 * 1000), { expirationTtl: 120 });
      return Response.json({ ok: false, error: "locked", failsTotal });
    }
    await env.BOT_DATA.put(`vchal:${nonce}`, JSON.stringify(record), { expirationTtl: 360 });
    return Response.json({ ok: false, error: "wrong", fails: record.fails, failsTotal });
  }
  await env.BOT_DATA.delete(`vchal:${nonce}`);
  await env.BOT_DATA.delete(`vchal_user:${userId}`);
  await completeVerification(userId, env);
  return Response.json({ ok: true });
}

// 验证通过后的正常处理：存资料、建/取话题、关键词过滤、转发。
// handleMessage 在验证闸门之后调用；回放扣留消息时也走这里（skipAck）。
async function processUserMessage(message, env, opts = {}) {
  const userId = String(message.from.id);
  const adminId = adminChatId(env);

  const saved = await saveProfile(message.from, env);
  let threadId = await getTopicForUser(userId, message.from, env);

  if (!saved.isNew && saved.changed) {
    // 资料更新卡片：话题失效则重建后重发。
    const r = await withTopicRetry(userId, message.from, env, threadId, tid =>
      updateTopicProfile(userId, saved.profile, tid, env)
    );
    threadId = r.threadId;
  }

  // 刷屏计数：每条实际处理的消息计一次（验证回放的扣留消息不计，
  // 它们是同一批旧消息，不能在回放瞬间被压成刷屏）。触发禁言时
  // 本条不转发，并通知用户本人和其话题。
  if (!opts.skipAck) {
    const spam = await recordSpamMessage(userId, env);
    if (spam.muted) {
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: spam.config.muteMs > 0
          ? `你发送消息过于频繁，已被禁言 ${formatDuration(spam.config.muteMs)}。禁言期间的消息不会转发给管理员。`
          : "你发送消息过于频繁，已被永久禁言。如有疑问，请等待管理员处理。"
      }, env);
      const r = await withTopicRetry(userId, message.from, env, threadId, tid =>
        tg("sendMessage", {
          chat_id: adminId,
          message_thread_id: tid,
          text: [
            "🔇 用户触发刷屏禁言",
            `统计窗口：${formatDuration(spam.config.windowMs)} 内发送 ${spam.count} 条`,
            `禁言时长：${spam.config.muteMs > 0 ? formatDuration(spam.config.muteMs) : "永久"}`,
            `用户 ID：${userId}`,
            "解除：/spam_reset 用户ID"
          ].join("\n")
        }, env)
      );
      threadId = r.threadId;
      return;
    }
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

    const r = await withTopicRetry(userId, message.from, env, threadId, tid =>
      tg("sendMessage", {
        chat_id: adminId,
        message_thread_id: tid,
        text: adminNotice
      }, env)
    );
    threadId = r.threadId;
    return;
  }

  // 用户在私聊里引用了某条消息时，把它解析成话题里对应的消息 id，
  // 让转过去的副本在管理群那边也显示为对那条消息的引用。
  let replyToTopicMessageId = null;
  const userReplied = message.reply_to_message;
  if (userReplied && userReplied.message_id) {
    const target = await resolveReplyTarget(env, message.chat.id, userReplied.message_id);
    if (target && Number(target.c) === Number(adminId)) {
      replyToTopicMessageId = target.m;
    }
  }

  // 真正转发用户消息；话题被删时自动重建后再转一次。
  const forward = await withTopicRetry(userId, message.from, env, threadId, tid => {
    const body = {
      chat_id: adminId,
      from_chat_id: message.chat.id,
      message_id: message.message_id,
      message_thread_id: tid
    };
    if (replyToTopicMessageId) body.reply_to_message_id = replyToTopicMessageId;
    return tg("copyMessage", body, env);
  });
  if (forward.closed) {
    // 话题已被管理员关闭：不重建、不转发，告诉用户会话已关闭。
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "该会话已被管理员关闭，你目前无法发送消息。"
    }, env);
    return;
  }
  threadId = forward.threadId;
  const copied = forward.result;

  // 记录原消息与话题副本的对应关系，供编辑同步查找（见 handleEditedMessage）。
  await linkMessages(env, message.chat.id, message.message_id, adminId, copied?.message_id);

  if (saved.isNew && !opts.skipAck) {
    const ack = await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "已收到你的消息，请稍候，管理员会尽快回复。"
    }, env);
    // 这条提示 5 秒后自动删除，不留在用户聊天里。
    const ctx = opts.ctx;
    if (ack && ack.message_id && ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil((async () => {
        try {
          await new Promise(resolve => setTimeout(resolve, 5000));
          await tg("deleteMessage", {
            chat_id: message.chat.id,
            message_id: ack.message_id
          }, env);
        } catch (e) {
          // 删除失败不影响主流程（比如用户已先删了这条消息）。
          console.error("delete ack failed:", e?.message || String(e));
        }
      })());
    }
  }
}

async function handleMessage(message, env, ctx) {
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

  // 私聊 /start 返回说明。/help 已去掉，不再是用户指令。
  if (message.text) {
    const privateCommand = message.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase();
    if (privateCommand === "/start") {
      // 未验证用户发 /start：直接给验证提示（验证一次，之后免验证）。
      if (privateCommand === "/start" && !(await isVerified(userId, env))) {
        await sendVerifyPrompt(message, env, true);
        return;
      }
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: USER_HELP_TEXT
      }, env);
      return;
    }
    // /help 已去掉：用户发来就静默丢弃，不回复也不转发给管理员。
    if (privateCommand === "/help") {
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

  // 话题已关闭（= 封禁）：只回一句提醒，不转发、不重建。
  if ((await env.BOT_DATA.get(`topic_closed:${userId}`)) === "1") {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "该会话已被管理员关闭，你目前无法发送消息。"
    }, env);
    return;
  }

  // 刷屏禁言中：消息静默丢弃（不转发、不回复，避免越回越刷）。
  if (await isMuted(userId, env)) {
    return;
  }

  // 真人验证闸门：未验证（新老用户一视同仁）的消息先扣下，只发验证
  // 提示；通过验证后由回放逻辑走 processUserMessage 补转发。
  if (!(await isVerified(userId, env))) {
    await holdMessage(message, env);
    await sendVerifyPrompt(message, env);
    return;
  }

  // 自愈补发：扣留区有残留时先按原顺序补转发再处理本条。残留来源：
  // 回放中途失败、验证标记 KV 同步延迟导致刚通过验证的消息又被扣下。
  try {
    await replayHeldMessages(userId, env);
  } catch (e) {
    console.error("self-heal replay failed", userId, e && e.message);
  }

  await processUserMessage(message, env, { ctx });
}

// 话题关闭/解锁事件：关闭话题 = /ban，解锁话题 = /unban。
// Telegram 以服务消息下发 forum_topic_closed / forum_topic_reopened；
// message_thread_id 就是被操作的话题。收到后记一个 topic_closed 标记，
// 该用户再发消息时只回一句提醒，不转发、不重建。
async function handleTopicCloseEvent(message, env) {
  const closed = Boolean(message.forum_topic_closed);
  const reopened = Boolean(message.forum_topic_reopened);
  if (!closed && !reopened) return false;
  let userId = null;
  const threadId = message.message_thread_id;
  if (threadId) {
    userId = await env.BOT_DATA.get(`topic_user:${threadId}`);
  }
  if (!userId) {
    // 兜底：从话题名里取用户 ID（话题名格式是“昵称 · 用户ID”）。
    const name = (closed ? message.forum_topic_closed : message.forum_topic_reopened)?.name || "";
    const m = String(name).match(/(\d+)\s*$/);
    if (m) userId = m[1];
  }
  if (!userId) return true;
  if (closed) {
    await env.BOT_DATA.put(`topic_closed:${userId}`, "1");
    console.warn(`[topic] closed for user ${userId}, thread ${threadId}`);
  } else {
    await env.BOT_DATA.delete(`topic_closed:${userId}`);
    console.warn(`[topic] reopened for user ${userId}, thread ${threadId}`);
  }
  return true;
}

async function handleAdminMessage(message, env) {
  if (await handleTopicCloseEvent(message, env)) return;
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

  // 管理员在话题里引用了某条消息时，把它解析成用户侧对应的消息 id，
  // 让转过去的副本在用户那边也显示为对那条消息的引用。
  let replyToUserMessageId = null;
  const replied = message.reply_to_message;
  if (replied && replied.message_id) {
    const target = await resolveReplyTarget(env, adminChatId(env), replied.message_id);
    if (target && Number(target.c) === Number(userId)) {
      replyToUserMessageId = target.m;
    }
  }

  const copyBody = {
    chat_id: Number(userId),
    from_chat_id: adminChatId(env),
    message_id: message.message_id
  };
  if (replyToUserMessageId) copyBody.reply_to_message_id = replyToUserMessageId;
  const copied = await tg("copyMessage", copyBody, env);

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
    "/autoban_off", "/autoban_reset",
    "/spam_set", "/spam", "/spam_on",
    "/spam_off", "/spam_reset"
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
      `✅ 命令菜单已刷新\n管理员菜单（${result.adminCommands} 个命令）仅管理群管理员可见；\n普通用户只显示 /start。`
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

    const [userCount, banCount, words, filterEnabled, autoBan, spam] = await Promise.all([
      countKeys("profile:"),
      countKeys("ban:"),
      getWords(env),
      getFilterEnabled(env),
      getAutoBanConfig(env),
      getSpamConfig(env)
    ]);

    // 标签统一 4 个字，冒号自然对齐，不用空格补位。
    await reply([
      "📊 统计与设置",
      `注册用户：${userCount}`,
      `封禁用户：${banCount}`,
      `屏蔽词数：${words.length} 个`,
      `关键过滤：${filterEnabled ? "开启" : "关闭"}`,
      `自动封禁：${autoBan.enabled ? `开启（${formatDuration(autoBan.windowMs)}内命中 ${autoBan.threshold} 次）` : "关闭"}`,
      `刷屏禁言：${spam.enabled ? `开启（${formatDuration(spam.windowMs)}内 ${spam.threshold} 条，禁言 ${spam.muteMs > 0 ? formatDuration(spam.muteMs) : "永久"}）` : "关闭"}`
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
      await reply(`请提供用户名或 ID，例如：${command} 123456789 或 ${command} @用户名`);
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
      await env.BOT_DATA.delete(`topic_closed:${targetId}`);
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
    await reply("自动封禁设置已合并到 /stats，请使用 /stats 查看。");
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

  if (command === "/spam_set") {
    const match = arg.match(/^(\d+[smhd])\s+(\d+)(?:\s+(\d+[smhd]))?$/i);
    if (!match) {
      await reply("用法：/spam_set 1m 5 10m\n含义：1 分钟内发 5 条消息，禁言 10 分钟。\n禁言时长可省略，省略 = 永久禁言，如 /spam_set 1m 5。\n时间单位：s 秒、m 分钟、h 小时、d 天；最大 30 天。");
      return true;
    }

    const windowMs = parseDuration(match[1]);
    const threshold = Number(match[2]);
    const muteMs = match[3] ? parseDuration(match[3]) : 0;
    if (!windowMs || muteMs === null || !Number.isSafeInteger(threshold) || threshold < 2 || threshold > 1000) {
      await reply("规则无效：时间窗口与禁言时长最大 30 天，触发次数必须为 2 至 1000。");
      return true;
    }

    const old = await getSpamConfig(env);
    await saveSpamConfig({
      enabled: old.enabled,
      windowMs,
      threshold,
      muteMs
    }, env);

    await reply(
      `✅ 刷屏禁言规则已设置\n${formatDuration(windowMs)} 内发送 ${threshold} 条消息，禁言 ${muteMs > 0 ? formatDuration(muteMs) : "永久"}。\n当前状态：${old.enabled ? "已开启" : "未开启"}`
    );
    return true;
  }

  if (command === "/spam") {
    await reply("刷屏禁言设置已合并到 /stats，请使用 /stats 查看。");
    return true;
  }

  if (command === "/spam_on") {
    const config = await getSpamConfig(env);
    config.enabled = true;
    await saveSpamConfig(config, env);
    await reply("✅ 刷屏禁言已开启。");
    return true;
  }

  if (command === "/spam_off") {
    const config = await getSpamConfig(env);
    config.enabled = false;
    await saveSpamConfig(config, env);
    await reply("⏸ 刷屏禁言已关闭；已生效的禁言不会自动解除，可用 /spam_reset 解除。");
    return true;
  }

  if (command === "/spam_reset") {
    const target = arg || topicUserId || "";
    if (!target) {
      await reply("用法：/spam_reset 用户ID 或 @用户名（在用户话题里发可省略参数）");
      return true;
    }

    const targetId = await resolveUserId(target, env);
    if (!targetId) {
      await reply(`无法找到用户：${target}\n请确认该用户曾向机器人发送过消息，且用户名正确。`);
      return true;
    }

    await clearSpamState(targetId, env);
    await reply(`✅ 已清空用户 ${targetId} 的刷屏计数，并解除其禁言（如有）。`);
    return true;
  }

  return false;
}

