/**
 * КАЗИНО 777 — фоновый игровой Telegram-бот для группового чата
 * (Cloudflare Workers + grammy + KV).
 *
 * Механика:
 * - 🎰 казино: игрок отправляет 🎰. Если value === 64 (777) — приходит
 *   сетка из закрытых ячеек (🎁 1 … 🎁 7), порядок призов перемешан.
 *   Игрок выбирает любую → видит приз; владельцу уходит DM с кнопками
 *   [✅ Выдать] [❌ Отклонить]. Реальная выдача — вручную.
 * - value 56–63 (две семёрки) — с шансом 25% подбадривающее сообщение.
 * - Остальное — молчит.
 *
 * Команды: /start, /help, /top, /stats, /buyvip, /shop, /give (owner).
 * Cron: каждые 15 мин — «подталкивание» застоявшихся чатов;
 *       каждый день в 00:00 UTC — лидерборд дня.
 *
 * ⚠️ В BotFather → /setprivacy → Disable.
 *
 * Переменные окружения:
 *   BOT_TOKEN     — токен бота (secret)
 *   STATE         — KV-биндинг
 *   ADMIN_SECRET  — секрет для /admin/* (secret, опционально)
 *   OWNER_ID      — Telegram ID владельца (secret). Если не задан —
 *                   призы начисляются автоматически (fallback).
 */
import { Bot, webhookCallback, InlineKeyboard } from "grammy";

export interface Env {
  BOT_TOKEN: string;
  STATE: KVNamespace;
  ADMIN_SECRET?: string;
  OWNER_ID?: string;
}

// ---------------------------------------------------------------------------
// Призы — порядок перемешивается каждую игру
// ---------------------------------------------------------------------------

interface Prize {
  label: string;
  stars: number;
}

export const PRIZES: Prize[] = [
  { label: "⭐ 15 звёзд", stars: 15 },
  { label: "⭐ 25 звёзд", stars: 25 },
  { label: "⭐ 50 звёзд", stars: 50 },
  { label: "⭐ 100 звёзд", stars: 100 },
  { label: "🎁 NFT-подарок", stars: 250 },
  { label: "💎 NFT-премиум", stars: 500 },
  { label: "🕸 Пусто", stars: 0 },
];

function shuffle<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Застой в чате
const IDLE_MINUTES = 15;
const IDLE_MS = IDLE_MINUTES * 60 * 1000;

// Рефералка + приветственный бонус
const REF_BONUS_INVITER = 50;
const REF_BONUS_NEW = 25;
const WELCOME_BONUS = 10;

// Экономика
const VIP_PRICE = 500;
const MIN_WITHDRAW_STARS = 50;
const PREMIUM_PRICE = 1000;

export interface Player {
  user_id: number;
  username: string;
  first_name: string;
  stars: number;
  spins: number;
  wins: number;
  is_vip: number;
}

function getOwnerId(env: Env): number {
  return env.OWNER_ID ? Number(env.OWNER_ID) || 0 : 0;
}

// ---------------------------------------------------------------------------
// KV helpers
// ---------------------------------------------------------------------------

async function getPlayer(env: Env, userId: number): Promise<Player> {
  const raw = await env.STATE.get(`player:${userId}`);
  if (raw) { try { return JSON.parse(raw) as Player; } catch { /* */ } }
  return { user_id: userId, username: "", first_name: "", stars: 0, spins: 0, wins: 0, is_vip: 0 };
}

async function savePlayer(env: Env, p: Player): Promise<void> {
  await env.STATE.put(`player:${p.user_id}`, JSON.stringify(p), { expirationTtl: 365 * 86400 });
}

async function ensurePlayer(env: Env, userId: number, username: string, firstName: string): Promise<Player> {
  const p = await getPlayer(env, userId);
  let changed = false;
  if (username && p.username !== username) { p.username = username; changed = true; }
  if (firstName && p.first_name !== firstName) { p.first_name = firstName; changed = true; }
  if (changed) await savePlayer(env, p);
  return p;
}

async function bumpSpins(env: Env, userId: number): Promise<void> {
  const p = await getPlayer(env, userId);
  p.spins += 1;
  await savePlayer(env, p);
}

async function bumpWins(env: Env, userId: number): Promise<void> {
  const p = await getPlayer(env, userId);
  p.wins += 1;
  await savePlayer(env, p);
}

async function addStars(env: Env, userId: number, stars: number): Promise<Player> {
  const p = await getPlayer(env, userId);
  const bonus = p.is_vip ? Math.floor(stars * 1.1) : stars;
  p.stars += bonus;
  await savePlayer(env, p);
  if (bonus > 0) {
    await incrKV(env, `top:day:${dayBucket()}:${userId}`, bonus, 2 * 86400);
    await incrKV(env, `top:week:${weekBucket()}:${userId}`, bonus, 15 * 86400);
  }
  return p;
}

function dayBucket(): number { return Math.floor(Date.now() / 86400000); }
function weekBucket(): number { return Math.floor(Date.now() / (7 * 86400000)); }

async function incrKV(env: Env, key: string, delta: number, ttlSec: number): Promise<void> {
  const raw = await env.STATE.get(key);
  const curr = raw ? Number(raw) || 0 : 0;
  await env.STATE.put(key, String(curr + delta), { expirationTtl: ttlSec });
}

// ---------------------------------------------------------------------------
// Топы
// ---------------------------------------------------------------------------

interface TopEntry { user_id: number; username: string; stars: number; wins: number; }

async function getTop(env: Env, limit = 10): Promise<Player[]> {
  const list = await env.STATE.list({ prefix: "player:", limit: 500 });
  const players: Player[] = [];
  for (const key of list.keys) {
    const raw = await env.STATE.get(key.name);
    if (raw) { try { players.push(JSON.parse(raw) as Player); } catch { /* */ } }
  }
  players.sort((a, b) => b.stars - a.stars || b.wins - a.wins);
  return players.slice(0, limit);
}

async function getTopByPeriod(env: Env, period: "day" | "week" | "all", limit = 10): Promise<TopEntry[]> {
  if (period === "all") {
    const players = await getTop(env, limit);
    return players.map((p) => ({ user_id: p.user_id, username: p.username, stars: p.stars, wins: p.wins }));
  }
  const prefix = period === "day" ? `top:day:${dayBucket()}:` : `top:week:${weekBucket()}:`;
  const list = await env.STATE.list({ prefix, limit: 200 });
  const out: TopEntry[] = [];
  for (const key of list.keys) {
    const userId = Number(key.name.slice(prefix.length));
    if (!userId) continue;
    const raw = await env.STATE.get(key.name);
    const stars = raw ? Number(raw) || 0 : 0;
    const p = await getPlayer(env, userId);
    out.push({ user_id: userId, username: p.username, stars, wins: p.wins });
  }
  out.sort((a, b) => b.stars - a.stars || b.wins - a.wins);
  return out.slice(0, limit);
}

function topPeriodKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("📅 Топ дня", "menu:top:day").text("📆 Топ недели", "menu:top:week").row()
    .text("🏆 Топ за всё время", "menu:top:all").row()
    .text("⬅️ В меню", "menu:back");
}

function formatTop(entries: TopEntry[], title: string): string {
  if (!entries.length) return `${title}\n━━━━━━━━━━━━━━━━━━━\nПока пусто — стань первым!`;
  const medals = ["🥇", "🥈", "🥉"];
  const lines = entries.map((e, i) => {
    const medal = medals[i] ?? `${i + 1}.`;
    const name = e.username || `id${e.user_id}`;
    return `${medal} @${name} — ⭐ ${e.stars} (побед: ${e.wins})`;
  });
  return `${title}\n━━━━━━━━━━━━━━━━━━━\n${lines.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Pending games (только казино)
// ---------------------------------------------------------------------------

interface PendingGame {
  user_id: number;
  chat_id: number;
  prize_order: number[]; // порядок индексов в PRIZES (перемешанный)
  created_at: number;
}

const PENDING_TTL = 30 * 60;

async function savePending(env: Env, gameId: string, game: Omit<PendingGame, "created_at">): Promise<void> {
  await env.STATE.put(`game:${gameId}`, JSON.stringify({ ...game, created_at: Date.now() }), { expirationTtl: PENDING_TTL });
}

async function getPending(env: Env, gameId: string): Promise<PendingGame | null> {
  const raw = await env.STATE.get(`game:${gameId}`);
  if (!raw) return null;
  try { return JSON.parse(raw) as PendingGame; } catch { return null; }
}

async function dropPending(env: Env, gameId: string): Promise<void> {
  await env.STATE.delete(`game:${gameId}`);
}

function newGameId(prefix: string, chatId: number, userId: number): string {
  return `${prefix}:${chatId}:${userId}:${Math.floor(1000 + Math.random() * 9000)}`;
}

// ---------------------------------------------------------------------------
// Активность чатов
// ---------------------------------------------------------------------------

async function touchChat(env: Env, chatId: number): Promise<void> {
  await env.STATE.put(`chat:active:${chatId}`, String(Date.now()), { expirationTtl: 2 * 86400 });
}

async function getActiveChats(env: Env): Promise<number[]> {
  const list = await env.STATE.list({ prefix: "chat:active:", limit: 100 });
  return list.keys.map((k) => Number(k.name.slice("chat:active:".length))).filter((id) => id && !Number.isNaN(id));
}

// ---------------------------------------------------------------------------
// Разовый приветственный бонус
// ---------------------------------------------------------------------------

async function claimWelcomeBonus(env: Env, userId: number): Promise<boolean> {
  const key = `bonus:once:${userId}`;
  const already = await env.STATE.get(key);
  if (already) return false;
  await env.STATE.put(key, "1", { expirationTtl: 365 * 86400 });
  await addStars(env, userId, WELCOME_BONUS);
  return true;
}

// ---------------------------------------------------------------------------
// Клавиатуры
// ---------------------------------------------------------------------------

function menuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🎰 Как играть", "menu:casino").text("🏆 Топ", "menu:top").row()
    .text("📊 Статистика", "menu:stats").text("📖 Помощь", "menu:help").row()
    .text("🔗 Пригласить", "menu:ref").text("🛒 Магазин", "menu:shop");
}

// Ячейки ЗАКРЫТЫ — только номера, без подписей призов.
function casinoSpinKeyboard(gameId: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  PRIZES.forEach((_, i) => {
    kb.text(`🎁 ${i + 1}`, `prize:${gameId}:${i}`);
    if (i % 3 === 2) kb.row();
  });
  return kb;
}

function shopKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text(`🎁 Подарок (${MIN_WITHDRAW_STARS} ⭐)`, "shop:gift")
    .text(`💎 Premium (${PREMIUM_PRICE} ⭐)`, "shop:premium").row()
    .text("⬅️ В меню", "menu:back");
}

const HELP_TEXT = ` КАЗИК ТОЯ. ГЛАВНОЕ МЕНЮ 🔹
━━━━━━━━━━━━━━━━━━━

🔹 ЧТО ЭТО ЗА БОТ?
Игровой бот казино для Telegram.
Кидай 🎰 в чат — выбивай 777 и забирай призы 🎁.

━━━━━━━━━━━━━━━━━━━
🔹 КАК ИГРАТЬ?

🔹 КАЗИНО:
1. Отправь смайлик 🎰 отдельным сообщением
2. Если выпало 777 — придут закрытые ячейки (🎁 1 … 🎁 7)
3. Выбери любую — приз раскроется
4. Владелец выдаст его лично в течение дня

━━━━━━━━━━━━━━━━━━━
🔹 КОМАНДЫ:
🔹 /start — меню
🔹 /help — справка
🔹 /top — топы (день / неделя / всё время)
🔹 /stats — твоя статистика
🔹 /buyvip — VIP за ${VIP_PRICE} ⭐ (+10% к выигрышу)
🔹 /shop — обмен ⭐ на подарки (от ${MIN_WITHDRAW_STARS} ⭐)

━━━━━━━━━━━━━━━━━━━
🔹 УДАЧИ В ИГРЕ! 🔹`;

// ---------------------------------------------------------------------------
// Отправка Telegram-подарков (только для /shop)
// ---------------------------------------------------------------------------

async function sendRandomGift(bot: Bot, userId: number, text?: string): Promise<boolean> {
  try {
    const { gifts } = await bot.api.getAvailableGifts();
    if (!gifts.length) return false;
    const sorted = [...gifts].sort((a, b) => a.star_count - b.star_count);
    const gift = sorted[0];
    await bot.api.sendGift(userId, gift.id, { text: text ?? "🎁 Подарок за игру!", pay_for_upgrade: false });
    return true;
  } catch (e) { console.error("sendGift failed:", e); return false; }
}

async function sendPremium(bot: Bot, userId: number, months: 3 | 6 | 12): Promise<boolean> {
  const costMap: Record<3 | 6 | 12, 1000 | 1500 | 2500> = { 3: 1000, 6: 1500, 12: 2500 };
  const cost = costMap[months];
  try {
    await bot.api.giftPremiumSubscription(userId, months, cost, { text: `🎁 Premium на ${months} мес.!` });
    return true;
  } catch (e) { console.error("giftPremiumSubscription failed:", e); return false; }
}

// ---------------------------------------------------------------------------
// Уведомление владельца о выигрыше (DM с кнопками)
// ---------------------------------------------------------------------------

async function notifyOwnerOrFallback(
  bot: Bot, env: Env,
  pending: PendingGame, prize: Prize,
  winner: { id: number; username?: string; first_name: string },
): Promise<void> {
  if (prize.stars <= 0) return; // пусто — владельцу не пишем

  const ownerId = getOwnerId(env);
  if (!ownerId) {
    // Fallback: если владелец не настроен — начисляем автоматически
    await addStars(env, winner.id, prize.stars);
    console.warn("OWNER_ID не задан — приз начислен автоматически");
    return;
  }

  const kb = new InlineKeyboard()
    .text(`✅ Выдать ${prize.stars} ⭐`, `admin:give:${winner.id}:${prize.stars}:${pending.chat_id}`)
    .text("❌ Отклонить", `admin:deny:${winner.id}`);

  const text =
    `🎉 Новый выигрыш в казино!\n\n` +
    `👤 Игрок: ${winner.first_name}${winner.username ? ` (@${winner.username})` : ""}\n` +
    `🆔 ID: ${winner.id}\n` +
    `🎁 Приз: ${prize.label}\n` +
    `💬 Чат: ${pending.chat_id}`;

  try {
    await bot.api.sendMessage(ownerId, text, { reply_markup: kb });
  } catch (e) {
    console.error("owner notify failed — fallback auto-credit:", e);
    await addStars(env, winner.id, prize.stars);
  }
}

// ---------------------------------------------------------------------------
// Бот
// ---------------------------------------------------------------------------

function buildBot(env: Env): Bot {
  const bot = new Bot(env.BOT_TOKEN);

  // ---------- /start ----------
  bot.command("start", async (ctx) => {
    const user = ctx.from!;
    const payload = ctx.match?.trim();

    if (payload?.startsWith("ref_")) {
      const referrerId = Number(payload.slice(4));
      if (referrerId && referrerId !== user.id) {
        const refKey = `ref:${user.id}`;
        if (!(await env.STATE.get(refKey))) {
          await addStars(env, referrerId, REF_BONUS_INVITER);
          await env.STATE.put(refKey, String(referrerId), { expirationTtl: 365 * 86400 });
          await addStars(env, user.id, REF_BONUS_NEW);
          try {
            await ctx.api.sendMessage(referrerId, `🎉 По твоей ссылке пришёл новый игрок! +${REF_BONUS_INVITER} ⭐`);
          } catch { /* */ }
        }
      }
    }

    const gotBonus = await claimWelcomeBonus(env, user.id);
    const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
    const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";

    await ctx.reply(
      `🔹 КАЗИНО 777 🔹\nПривет, ${user.first_name}!\n\n` +
        (gotBonus ? `🎁 Стартовый бонус: +${WELCOME_BONUS} ⭐\n\n` : "") +
        "Отправь в чат смайлик 🎰. Выпало 777 — открывай ячейку!\n\n" +
        `🛡 Твой статус: ${status}`,
      { reply_markup: menuKeyboard() },
    );
  });

  // ---------- /help ----------
  bot.command("help", async (ctx) => {
    await ctx.reply(HELP_TEXT, { reply_markup: menuKeyboard() });
  });

  // ---------- /top ----------
  bot.command("top", async (ctx) => {
    const players = await getTopByPeriod(env, "all");
    await ctx.reply(formatTop(players, "🏆 ТОП ЗА ВСЁ ВРЕМЯ"), { reply_markup: topPeriodKeyboard() });
  });

  // ---------- /stats ----------
  bot.command("stats", async (ctx) => {
    const user = ctx.from!;
    const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
    const winrate = p.spins ? Math.round((p.wins / p.spins) * 100) : 0;
    const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";
    await ctx.reply(
      `📊 ТВОЯ СТАТИСТИКА\n━━━━━━━━━━━━━━━━━━━\n` +
        `⭐ Звёзды: ${p.stars}\n🎰 Игр: ${p.spins}\n` +
        `🏆 Побед: ${p.wins} (${winrate}%)\n🛡 Статус: ${status}`,
    );
  });

  // ---------- /buyvip ----------
  bot.command("buyvip", async (ctx) => {
    const user = ctx.from!;
    const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
    if (p.is_vip) { await ctx.reply("🛡 У тебя уже есть VIP."); return; }
    if (p.stars < VIP_PRICE) { await ctx.reply(`❌ Нужно ${VIP_PRICE} ⭐. У тебя: ${p.stars} ⭐.`); return; }
    p.stars -= VIP_PRICE; p.is_vip = 1; await savePlayer(env, p);
    await ctx.reply(`🛡 Поздравляю, теперь ты VIP! +10% к выигрышу.\nОстаток: ⭐ ${p.stars}`);
  });

  // ---------- /shop ----------
  bot.command("shop", async (ctx) => {
    await ctx.reply(
      `🛒 МАГАЗИН ПРИЗОВ\n━━━━━━━━━━━━━━━━━━━\n` +
        `Обменивай внутренние ⭐ на Telegram-подарки.\n` +
        `Минимум: ${MIN_WITHDRAW_STARS} ⭐.`,
      { reply_markup: shopKeyboard() },
    );
  });

  // ---------- /give (только владелец) ----------
  bot.command("give", async (ctx) => {
    const ownerId = getOwnerId(env);
    if (!ownerId || ctx.from!.id !== ownerId) return;
    const reply = ctx.message!.reply_to_message;
    const args = (ctx.message!.text || "").split(/\s+/).slice(1);
    const targetId = reply ? reply.from!.id : Number(args[0]);
    const amount = Number(reply ? args[0] : args[1]);
    if (!targetId || !amount || Number.isNaN(amount)) {
      await ctx.reply("Формат: `/give 123456789 50` или ответом + `/give 50`");
      return;
    }
    const p = await addStars(env, targetId, amount);
    await ctx.reply(`✅ Выдано ${amount} ⭐ игроку ID ${targetId}. Баланс: ${p.stars}`);
  });

  // ---------- callbacks ----------
  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const q = ctx.callbackQuery;
    const parts = data.split(":");
    const [kind, a, b] = parts;

    try {
      // ========== admin:give / admin:deny (только владелец) ==========
      if (kind === "admin") {
        const ownerId = getOwnerId(env);
        if (!ownerId || q.from.id !== ownerId) {
          await ctx.answerCallbackQuery({ text: "Только владелец может это сделать", show_alert: true });
          return;
        }
        if (a === "give") {
          const userId = Number(parts[2]);
          const stars = Number(parts[3]);
          const chatId = Number(parts[4]);
          if (!userId || !stars) { await ctx.answerCallbackQuery("Ошибка данных"); return; }
          const p = await addStars(env, userId, stars);
          try {
            await ctx.editMessageText(
              `✅ Выдано ${stars} ⭐ игроку ID ${userId}.\nНовый баланс: ${p.stars}.`,
            );
          } catch { /* */ }
          if (chatId) {
            try {
              const pInfo = await getPlayer(env, userId);
              const name = pInfo.username ? `@${pInfo.username}` : pInfo.first_name || `ID${userId}`;
              await ctx.api.sendMessage(chatId, `🎉 ${name} получил приз: ⭐ ${stars}!`);
            } catch (e) { console.error("chat notify failed:", e); }
          }
          await ctx.answerCallbackQuery("✅ Выдано");
          return;
        }
        if (a === "deny") {
          try { await ctx.editMessageText("❌ Приз отклонён."); } catch { /* */ }
          await ctx.answerCallbackQuery("Отклонено");
          return;
        }
        return;
      }

      // ========== menu ==========
      if (kind === "menu") {
        await ctx.answerCallbackQuery();

        if (a === "help") { await ctx.reply(HELP_TEXT, { reply_markup: menuKeyboard() }); return; }

        if (a === "top") {
          const period = (b ?? "all") as "day" | "week" | "all";
          const players = await getTopByPeriod(env, period);
          const title = period === "day" ? "📅 ТОП ДНЯ" : period === "week" ? "📆 ТОП НЕДЕЛИ" : "🏆 ТОП ЗА ВСЁ ВРЕМЯ";
          const text = formatTop(players, title);
          try { await ctx.editMessageText(text, { reply_markup: topPeriodKeyboard() }); }
          catch { await ctx.reply(text, { reply_markup: topPeriodKeyboard() }); }
          return;
        }

        if (a === "stats") {
          const user = ctx.from!;
          const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
          const winrate = p.spins ? Math.round((p.wins / p.spins) * 100) : 0;
          const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";
          const text =
            `📊 ТВОЯ СТАТИСТИКА\n━━━━━━━━━━━━━━━━━━━\n` +
            `⭐ Звёзды: ${p.stars}\n🎰 Игр: ${p.spins}\n` +
            `🏆 Побед: ${p.wins} (${winrate}%)\n🛡 Статус: ${status}`;
          try { await ctx.editMessageText(text, { reply_markup: menuKeyboard() }); }
          catch { await ctx.reply(text, { reply_markup: menuKeyboard() }); }
          return;
        }

        if (a === "ref") {
          const botInfo = await ctx.api.getMe();
          const link = `https://t.me/${botInfo.username}?start=ref_${ctx.from!.id}`;
          await ctx.reply(
            `🔗 Твоя реферальная ссылка:\n${link}\n\n` +
              `За нового игрока: +${REF_BONUS_INVITER} ⭐ тебе и +${REF_BONUS_NEW} ⭐ ему.`,
            { reply_markup: menuKeyboard() },
          );
          return;
        }

        if (a === "shop") {
          await ctx.reply(
            `🛒 МАГАЗИН ПРИЗОВ\nМинимум: ${MIN_WITHDRAW_STARS} ⭐.\nВыбери:`,
            { reply_markup: shopKeyboard() },
          );
          return;
        }

        if (a === "back") {
          const user = ctx.from!;
          const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
          const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";
          const text =
            `🔹 КАЗИНО 777 🔹\nПривет, ${user.first_name}!\n\n` +
            "Отправь 🎰. Выпало 777 — открывай ячейку!\n\n" +
            `🛡 Твой статус: ${status}`;
          try { await ctx.editMessageText(text, { reply_markup: menuKeyboard() }); }
          catch { await ctx.reply(text, { reply_markup: menuKeyboard() }); }
          return;
        }

        if (a === "casino") {
          await ctx.reply("🎰 Отправь в чат смайлик 🎰 — если выпадет 777, придут закрытые ячейки.");
          return;
        }
        return;
      }

      // ========== shop ==========
      if (kind === "shop") {
        const user = ctx.from!;
        const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);

        if (a === "gift") {
          if (p.stars < MIN_WITHDRAW_STARS) {
            await ctx.answerCallbackQuery({ text: `❌ Нужно ${MIN_WITHDRAW_STARS} ⭐. У тебя: ${p.stars} ⭐.`, show_alert: true });
            return;
          }
          p.stars -= MIN_WITHDRAW_STARS; await savePlayer(env, p);
          const sent = await sendRandomGift(bot, user.id, "🎁 Подарок за игру в казино!");
          if (sent) {
            await ctx.answerCallbackQuery({ text: "🎁 Подарок отправлен!", show_alert: true });
            await ctx.reply(`✅ Подарок отправлен! Остаток: ⭐ ${p.stars}`);
          } else {
            p.stars += MIN_WITHDRAW_STARS; await savePlayer(env, p);
            await ctx.answerCallbackQuery({ text: "⚠️ Не удалось отправить. Попробуй позже.", show_alert: true });
          }
          return;
        }

        if (a === "premium") {
          if (p.stars < PREMIUM_PRICE) {
            await ctx.answerCallbackQuery({ text: `❌ Нужно ${PREMIUM_PRICE} ⭐. У тебя: ${p.stars} ⭐.`, show_alert: true });
            return;
          }
          p.stars -= PREMIUM_PRICE; await savePlayer(env, p);
          const sent = await sendPremium(bot, user.id, 3);
          if (sent) {
            await ctx.answerCallbackQuery({ text: "💎 Premium на 3 мес. отправлен!", show_alert: true });
            await ctx.reply(`✅ Premium на 3 месяца отправлен! Остаток: ⭐ ${p.stars}`);
          } else {
            p.stars += PREMIUM_PRICE; await savePlayer(env, p);
            await ctx.answerCallbackQuery({ text: "⚠️ Не удалось. Попробуй позже.", show_alert: true });
          }
          return;
        }
        return;
      }

      // ========== prize (игрок открыл ячейку) ==========
      if (kind === "prize") {
        const gameId = a;
        const idx = Number(b);
        const pending = await getPending(env, gameId);
        if (!pending) { await ctx.answerCallbackQuery("Это поле уже закрыто."); return; }
        if (q.from.id !== pending.user_id) {
          await ctx.answerCallbackQuery({ text: "Это не твоя ячейка! 🚫", show_alert: true });
          return;
        }

        // Раскрываем приз по перемешанному порядку
        const order = pending.prize_order ?? PRIZES.map((_, i) => i);
        const realIdx = order[idx] ?? 0;
        const prize = PRIZES[realIdx] ?? PRIZES[0];

        await dropPending(env, gameId);

        if (prize.stars > 0) {
          // Уведомляем владельца (или авто-начисляем, если OWNER_ID не задан)
          await notifyOwnerOrFallback(bot, env, pending, prize, {
            id: q.from.id,
            username: q.from.username,
            first_name: q.from.first_name,
          });

          await ctx.answerCallbackQuery(`🎁 Ты открыл ячейку #${idx + 1}: ${prize.label}`);
          await ctx.editMessageText(
            `🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\n\n` +
              `🏆 Игрок: ${q.from.first_name}\n` +
              `🎁 Ячейка #${idx + 1}\n` +
              `✨ Приз: ${prize.label}\n\n` +
              `⏳ Владелец выдаст приз в ближайшее время.`,
          );
        } else {
          await ctx.answerCallbackQuery("🕸 Пусто…");
          await ctx.editMessageText(
            `🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\n\n` +
              `🏆 Игрок: ${q.from.first_name}\n` +
              `🎁 Ячейка #${idx + 1}\n` +
              `🕸 Пусто. В следующий раз повезёт больше!`,
          );
        }
        return;
      }
    } catch (e) {
      try { await ctx.answerCallbackQuery("Ошибка, попробуй ещё раз."); } catch { /* */ }
      console.error("callback error:", e);
    }
  });

  // -------------------------------------------------------------------------
  // 🎰 — единственный триггер
  // -------------------------------------------------------------------------
  bot.on("message:dice", async (ctx) => {
    const dice = ctx.message?.dice;
    if (!dice) return;
    if (dice.emoji !== "🎰") return; // только казино
    const user = ctx.from;
    const chat = ctx.chat;
    if (!user || !chat) return;

    await ensurePlayer(env, user.id, user.username || "", user.first_name);
    await touchChat(env, chat.id);
    await bumpSpins(env, user.id);

    const name = user.username || user.first_name;

    // Две семёрки (56–63) — с шансом 25% подбадриваем
    if (dice.value >= 56 && dice.value <= 63) {
      if (Math.random() < 0.25) {
        await ctx.reply(`🎰 Совсем чуть-чуть не хватило до 777! В следующий раз точно повезёт 🍀`);
      }
      return;
    }

    // Не 777 — молчим
    if (dice.value !== 64) return;

    // 777 — джекпот
    await bumpWins(env, user.id);

    // Перемешанный порядок призов — игрок не знает, где что
    const prizeOrder = shuffle(PRIZES.map((_, i) => i));

    const gameId = newGameId("casino", chat.id, user.id);
    await savePending(env, gameId, {
      user_id: user.id,
      chat_id: chat.id,
      prize_order: prizeOrder,
    });

    await ctx.reply(
      `🎰 7️⃣ 7️⃣ 7️⃣\n\n` +
        `🔥🔥🔥 777! ДЖЕКПОТ! 🔥🔥🔥\n` +
        `🎉 @${name}, выбери ячейку:\n\n` +
        `👇 Кнопки ниже — призы спрятаны`,
      { reply_markup: casinoSpinKeyboard(gameId) },
    );
  });

  return bot;
}

// ---------- Singleton ----------
let cachedHandler: ((req: Request) => Promise<Response>) | null = null;
let cachedEnvRef: Env | null = null;

function getHandler(env: Env) {
  if (!cachedHandler || cachedEnvRef !== env) {
    cachedEnvRef = env;
    cachedHandler = webhookCallback(buildBot(env), "cloudflare-mod");
  }
  return cachedHandler!;
}

// ---------- Cron ----------
export async function scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
  const bot = new Bot(env.BOT_TOKEN);

  if (event.cron === "0 0 * * *") {
    const yesterdayBucket = dayBucket() - 1;
    const prefix = `top:day:${yesterdayBucket}:`;
    const list = await env.STATE.list({ prefix, limit: 100 });
    const entries: { userId: number; stars: number }[] = [];
    for (const key of list.keys) {
      const userId = Number(key.name.slice(prefix.length));
      const raw = await env.STATE.get(key.name);
      const stars = raw ? Number(raw) : 0;
      if (userId && stars > 0) entries.push({ userId, stars });
    }
    entries.sort((a, b) => b.stars - a.stars);
    const top3 = entries.slice(0, 3);
    if (top3.length) {
      const lines = await Promise.all(top3.map(async (e, i) => {
        const p = await getPlayer(env, e.userId);
        const name = p.username ? `@${p.username}` : p.first_name || `id${e.userId}`;
        return `${["🥇","🥈","🥉"][i]} ${name} — ⭐ ${e.stars}`;
      }));
      const chatIds = await getActiveChats(env);
      for (const chatId of chatIds) {
        try {
          await bot.api.sendMessage(chatId, `🏆 ИТОГИ ДНЯ\n━━━━━━━━━━━━━━━━━━━\n${lines.join("\n")}\n\nНовый день — новые шансы! 🎰`);
        } catch { /* */ }
      }
    }
  }

  if (event.cron === "*/15 * * * *") {
    const now = Date.now();
    const chatIds = await getActiveChats(env);
    for (const chatId of chatIds) {
      const raw = await env.STATE.get(`chat:active:${chatId}`);
      const last = raw ? Number(raw) : 0;
      if (last && now - last >= IDLE_MS) {
        try {
          await bot.api.sendMessage(chatId, "🎰 Что-то тихо... Кидайте 🎰 — может, именно сейчас выбьете 777! 🍀");
          await touchChat(env, chatId);
        } catch { /* */ }
      }
    }
  }
}

// ---------- HTTP ----------
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/admin/setwebhook" && request.method === "GET") {
      if (!env.ADMIN_SECRET || url.searchParams.get("key") !== env.ADMIN_SECRET) return new Response("Forbidden", { status: 403 });
      const target = `https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook?url=${encodeURIComponent("https://casino-777.nikitea.workers.dev")}&drop_pending_updates=true`;
      const r = await fetch(target);
      return new Response(await r.text(), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/admin/webhookinfo" && request.method === "GET") {
      if (!env.ADMIN_SECRET || url.searchParams.get("key") !== env.ADMIN_SECRET) return new Response("Forbidden", { status: 403 });
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getWebhookInfo`);
      return new Response(await r.text(), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/admin/setcommands" && request.method === "GET") {
      if (!env.ADMIN_SECRET || url.searchParams.get("key") !== env.ADMIN_SECRET) return new Response("Forbidden", { status: 403 });
      const commands = [
        { command: "start", description: "Главное меню" },
        { command: "help", description: "Как играть" },
        { command: "top", description: "Топ игроков" },
        { command: "stats", description: "Твоя статистика" },
        { command: "buyvip", description: "Купить VIP" },
        { command: "shop", description: "Магазин призов" },
        { command: "give", description: "Выдать звёзды (владелец)" },
      ];
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setMyCommands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands }),
      });
      return new Response(await r.text(), { headers: { "Content-Type": "application/json" } });
    }
    if (!env.BOT_TOKEN) return new Response("Не задан BOT_TOKEN", { status: 500 });
    if (request.method !== "POST") return new Response("КАЗИНО 777 bot работает.", { status: 200 });
    return getHandler(env)(request);
  },
};