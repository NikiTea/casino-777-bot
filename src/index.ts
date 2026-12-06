/**
 * КАЗИНО 777 — игровой Telegram-бот для группового чата (Cloudflare Workers + grammy + KV).
 *
 * Механика:
 * - Игрок отправляет в чат слово «казино» — бот крутит слот.
 * - Если выпало 777 — бот публикует «Результаты казино:» с кнопками-ячейками призов.
 * - «дартс» — 5 попаданий, 2 ячейки: 25 звёзд или ПУСТО (25 звёзд => бонус-казино).
 * - Команды: /start, /help, /top, /stats.
 *
 * Секреты ставятся через: npx wrangler secret put BOT_TOKEN
 */
import { Bot, webhookCallback, InlineKeyboard } from "grammy";

export interface Env {
  BOT_TOKEN: string;
  STATE: KVNamespace;
  ADMIN_SECRET?: string;
}

// ---------------------------------------------------------------------------
// Игровая логика
// ---------------------------------------------------------------------------

interface Prize {
  label: string;
  stars: number;
  weight: number;
}

// Призы казино: от 15 звёзд до NFT-подарка. weight — шанс выпадения ячейки.
export const PRIZES: Prize[] = [
  { label: "⭐ 15 звёзд", stars: 15, weight: 30 },
  { label: "⭐ 25 звёзд", stars: 25, weight: 22 },
  { label: "⭐ 50 звёзд", stars: 50, weight: 15 },
  { label: "⭐ 100 звёзд", stars: 100, weight: 10 },
  { label: "🎁 NFT-подарок", stars: 250, weight: 8 },
  { label: "💎 NFT-премиум", stars: 500, weight: 5 },
  { label: "🕸 Пусто", stars: 0, weight: 10 },
];

const SLOT_REELS = ["🍒", "🍋", "🍉", "🔔", "💎", "7️⃣"];
const JACKPOT_CHANCE = 0.12; // шанс, что слот покажет 777
const DARTS_HITS_NEEDED = 5;
const DARTS_HIT_CHANCE = 0.45;

export function spinSlot(): { reels: string[]; result: "jackpot" | "miss" } {
  if (Math.random() < JACKPOT_CHANCE) {
    return { reels: ["7️⃣", "7️⃣", "7️⃣"], result: "jackpot" };
  }
  const reels = Array.from(
    { length: 3 },
    () => SLOT_REELS[Math.floor(Math.random() * SLOT_REELS.length)],
  );
  return { reels, result: "miss" };
}

export function pickPrize(): Prize {
  const total = PRIZES.reduce((s, p) => s + p.weight, 0);
  let r = Math.random() * total;
  for (const p of PRIZES) {
    r -= p.weight;
    if (r <= 0) return p;
  }
  return PRIZES[0];
}

export interface Player {
  user_id: number;
  username: string;
  first_name: string;
  stars: number;
  spins: number;
  wins: number;
  is_vip: number;
}

// ---------------------------------------------------------------------------
// KV helpers (вместо SQLite)
// ---------------------------------------------------------------------------

async function getPlayer(env: Env, userId: number): Promise<Player> {
  const raw = await env.STATE.get(`player:${userId}`);
  if (raw) {
    try {
      return JSON.parse(raw) as Player;
    } catch {
      /* повреждённые данные — пересоздаём */
    }
  }
  return { user_id: userId, username: "", first_name: "", stars: 0, spins: 0, wins: 0, is_vip: 0 };
}

async function savePlayer(env: Env, p: Player): Promise<void> {
  await env.STATE.put(`player:${p.user_id}`, JSON.stringify(p), { expirationTtl: 365 * 86400 });
}

async function ensurePlayer(
  env: Env,
  userId: number,
  username: string,
  firstName: string,
): Promise<Player> {
  const p = await getPlayer(env, userId);
  let changed = false;
  if (username && p.username !== username) {
    p.username = username;
    changed = true;
  }
  if (firstName && p.first_name !== firstName) {
    p.first_name = firstName;
    changed = true;
  }
  if (changed) await savePlayer(env, p);
  return p;
}

async function bumpSpins(env: Env, userId: number): Promise<void> {
  const p = await getPlayer(env, userId);
  p.spins += 1;
  await savePlayer(env, p);
}

async function addStarsAndWin(env: Env, userId: number, stars: number): Promise<Player> {
  const p = await getPlayer(env, userId);
  p.stars += stars;
  p.wins += 1;
  await savePlayer(env, p);
  return p;
}

async function getTop(env: Env, limit = 10): Promise<Player[]> {
  const list = await env.STATE.list({ prefix: "player:" });
  const players: Player[] = [];
  for (const key of list.keys.slice(0, 200)) {
    const raw = await env.STATE.get(key.name);
    if (raw) {
      try {
        players.push(JSON.parse(raw) as Player);
      } catch {
        /* пропуск */
      }
    }
  }
  players.sort((a, b) => b.stars - a.stars || b.wins - a.wins);
  return players.slice(0, limit);
}

interface PendingGame {
  user_id: number;
  chat_id: number;
  kind: "casino" | "darts";
  created_at: number;
}

const PENDING_TTL = 30 * 60; // ячейки живут 30 минут

async function savePending(
  env: Env,
  gameId: string,
  game: Omit<PendingGame, "created_at">,
): Promise<void> {
  await env.STATE.put(`game:${gameId}`, JSON.stringify({ ...game, created_at: Date.now() }), {
    expirationTtl: PENDING_TTL,
  });
}

async function getPending(env: Env, gameId: string): Promise<PendingGame | null> {
  const raw = await env.STATE.get(`game:${gameId}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingGame;
  } catch {
    return null;
  }
}

async function dropPending(env: Env, gameId: string): Promise<void> {
  await env.STATE.delete(`game:${gameId}`);
}

function newGameId(prefix: string, chatId: number, userId: number): string {
  return `${prefix}:${chatId}:${userId}:${Math.floor(1000 + Math.random() * 9000)}`;
}

// ---------------------------------------------------------------------------
// Клавиатуры и тексты
// ---------------------------------------------------------------------------

function menuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🎰 Казино", "menu:casino").text("🎯 Дартс", "menu:darts").row()
    .text("🏆 Топ игроков", "menu:top").text("📊 Моя статистика", "menu:stats").row()
    .text("📖 Как играть", "menu:help");
}

function casinoSpinKeyboard(gameId: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  PRIZES.forEach((prize, i) => {
    kb.text(prize.label, `prize:${gameId}:${i}`);
    if (i % 3 === 2) kb.row();
  });
  return kb;
}

function dartsKeyboard(gameId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text("⭐ 25 звёзд", `darts:${gameId}:win`)
    .text("🕸 Пусто", `darts:${gameId}:empty`);
}

const HELP_TEXT = ` КАЗИК ТОЯ. ГЛАВНОЕ МЕНЮ 🔹
━━━━━━━━━━━━━━━━━━━

🔹 ЧТО ЭТО ЗА БОТ?
Это игровой бот казино для Telegram.
Игроки крутят слот в чате и получают призы:
звёзды ⭐ и NFT подарки 🎁.

━━━━━━━━━━━━━━━━━━━
🔹 КАК ИГРАТЬ?

🔹 КАЗИНО:
1. Отправь в чат слово «казино»
2. Если выпало 777, откроется поле
3. Выбери одну ячейку
4. Получи приз от 15 звёзд (валюта) до NFT 🎁

🔹 ДАРТС:
1. Отправь в чат «дартс»
2. Нужно 5 раз выбить попадание дротика
3. Откроются 2 ячейки
4. Выбери 25 звёзд или ПУСТО
5. Если 25 звёзд — дополнительное казино!

━━━━━━━━━━━━━━━━━━━
🔹 КОМАНДЫ:
🔹 /start — главное меню
🔹 /help — эта справка
🔹 /top — топ игроков
🔹 /stats — твоя статистика

━━━━━━━━━━━━━━━━━━━
🛡 СТАТУС: ОБЫЧНЫЙ ИГРОК
ℹ️ Хочешь свою лудку и призы?
🔹 VIP можно купить у меня
━━━━━━━━━━━━━━━━━━━
🔹 УДАЧИ В ИГРЕ! 🔹`;

// ---------------------------------------------------------------------------
// Бот
// ---------------------------------------------------------------------------

function buildBot(env: Env): Bot {
  const bot = new Bot(env.BOT_TOKEN);

  bot.command("start", async (ctx) => {
    const user = ctx.from!;
    const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
    const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";
    await ctx.reply(
      `🔹 КАЗИНО 777 🔹\nПривет, ${user.first_name}!\n\n` +
        "Отправь в чат слово «казино», чтобы крутить слот.\n" +
        "Выпало 777 — забирай приз из ячеек!\n\n" +
        `🛡 Твой статус: ${status}`,
      { reply_markup: menuKeyboard() },
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(HELP_TEXT);
  });

  bot.command("top", async (ctx) => {
    const players = await getTop(env);
    if (!players.length) {
      await ctx.reply("Пока пусто — стань первым! Напиши «казино» в чат.");
      return;
    }
    const medals = ["🥇", "🥈", "🥉"];
    const lines = players.map((p, i) => {
      const medal = medals[i] ?? `${i + 1}.`;
      const name = p.username || `id${p.user_id}`;
      return `${medal} @${name} — ⭐ ${p.stars} (побед: ${p.wins})`;
    });
    await ctx.reply("🏆 ТОП ИГРОКОВ\n━━━━━━━━━━━━━━━━━━━\n" + lines.join("\n"));
  });

  bot.command("stats", async (ctx) => {
    const user = ctx.from!;
    const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
    const winrate = p.spins ? Math.round((p.wins / p.spins) * 100) : 0;
    const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";
    await ctx.reply(
      `📊 ТВОЯ СТАТИСТИКА\n━━━━━━━━━━━━━━━━━━━\n` +
        `⭐ Звёзды: ${p.stars}\n` +
        `🎰 Игр: ${p.spins}\n` +
        `🏆 Побед: ${p.wins} (${winrate}%)\n` +
        `🛡 Статус: ${status}`,
    );
  });

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const q = ctx.callbackQuery;
    const [kind, a, b] = data.split(":");

    try {
      if (kind === "menu") {
        await ctx.answerCallbackQuery();
        if (a === "help") {
          await ctx.reply(HELP_TEXT);
        } else if (a === "top") {
          const players = await getTop(env);
          if (!players.length) {
            await ctx.reply("Пока пусто — стань первым! Напиши «казино» в чат.");
          } else {
            const medals = ["🥇", "🥈", "🥉"];
            const lines = players.map((p, i) => {
              const medal = medals[i] ?? `${i + 1}.`;
              const name = p.username || `id${p.user_id}`;
              return `${medal} @${name} — ⭐ ${p.stars} (побед: ${p.wins})`;
            });
            await ctx.reply("🏆 ТОП ИГРОКОВ\n━━━━━━━━━━━━━━━━━━━\n" + lines.join("\n"));
          }
        } else if (a === "stats") {
          const user = ctx.from!;
          const p = await ensurePlayer(env, user.id, user.username || "", user.first_name);
          const winrate = p.spins ? Math.round((p.wins / p.spins) * 100) : 0;
          const status = p.is_vip ? "VIP" : "ОБЫЧНЫЙ ИГРОК";
          await ctx.reply(
            `📊 ТВОЯ СТАТИСТИКА\n━━━━━━━━━━━━━━━━━━━\n` +
              `⭐ Звёзды: ${p.stars}\n` +
              `🎰 Игр: ${p.spins}\n` +
              `🏆 Побед: ${p.wins} (${winrate}%)\n` +
              `🛡 Статус: ${status}`,
          );
        } else if (a === "casino" || a === "darts") {
          const word = a === "casino" ? "казино" : "дартс";
          await ctx.reply(`Отправь в чат слово «${word}», чтобы начать игру! 🎰`);
        }
        return;
      }

      if (kind === "prize") {
        const gameId = a;
        const idx = Number(b);
        const pending = await getPending(env, gameId);
        if (!pending) {
          await ctx.answerCallbackQuery("Это поле уже закрыто.");
          return;
        }
        if (q.from.id !== pending.user_id) {
          await ctx.answerCallbackQuery({ text: "Это не твоя ячейка! 🚫", show_alert: true });
          return;
        }
        const prize = PRIZES[idx] ?? PRIZES[0];
        await dropPending(env, gameId);
        if (prize.stars > 0) {
          const p = await addStarsAndWin(env, pending.user_id, prize.stars);
          await ctx.answerCallbackQuery(`🎉 Ты выиграл: ${prize.label}!`);
          await ctx.editMessageText(
            `🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\n\n` +
              `🏆 Победитель: ${q.from.first_name}\n` +
              `Приз: ${prize.label}\n` +
              `Баланс: ⭐ ${p.stars}`,
          );
        } else {
          await ctx.answerCallbackQuery("Увы, пусто… 🕸");
          await ctx.editMessageText(
            `🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\n\n` +
              `Игрок: ${q.from.first_name}\n` +
              `Приз: 🕸 Пусто. В следующий раз повезёт больше!`,
          );
        }
        return;
      }

      if (kind === "darts") {
        const gameId = a;
        const outcome = b;
        const pending = await getPending(env, gameId);
        if (!pending) {
          await ctx.answerCallbackQuery("Это поле уже закрыто.");
          return;
        }
        if (q.from.id !== pending.user_id) {
          await ctx.answerCallbackQuery({ text: "Это не твоя ячейка! 🚫", show_alert: true });
          return;
        }
        await dropPending(env, gameId);
        if (outcome === "win") {
          const p = await addStarsAndWin(env, pending.user_id, 25);
          await ctx.answerCallbackQuery("⭐ +25 звёзд! И тебе — дополнительное казино!");
          await ctx.editMessageText(
            `🎯 РЕЗУЛЬТАТЫ ДАРТС\n\n` +
              `🏆 ${q.from.first_name} выбрал(а): ⭐ 25 звёзд!\n` +
              `Баланс: ⭐ ${p.stars}\n\n` +
              "🎰 БОНУС — ДОПОЛНИТЕЛЬНОЕ КАЗИНО!\n" +
              "Отправь в чат «казино», чтобы забить ещё!",
          );
        } else {
          await ctx.answerCallbackQuery("Пусто… 🕸");
          await ctx.editMessageText(
            `🎯 РЕЗУЛЬТАТЫ ДАРТС\n\n` +
              `Игрок: ${q.from.first_name}\n` +
              `Ячейка: 🕸 Пусто. Повезёт в следующий раз!`,
          );
        }
        return;
      }
    } catch (e) {
      try {
        await ctx.answerCallbackQuery("Ошибка, попробуй ещё раз.");
      } catch {
        /* уже отвечено */
      }
      console.error("callback error:", e);
    }
  });

  // Игровые триггеры — по отправленным смайликам-играм (message:dice):
  // 🎰 = казино (выпало 64 = 777 = джекпот), 🎯 = дартс (value 1–6).
  bot.on("message:dice", async (ctx) => {
    const dice = ctx.message.dice;
    const user = ctx.from!;
    const chat = ctx.chat!;

    if (dice.emoji === "🎰") {
      if (dice.value === 64) {
        // 777 выпало прямо в смайле — джекпот
        await startCasino(ctx, env, user, chat, true);
      } else {
        await ctx.reply(
          `🎰 Выпало: ${dice.value}. Не 777 — не повезло. Попробуй ещё раз! 🍀`,
        );
      }
    } else if (dice.emoji === "🎯") {
      await startDarts(ctx, env, user, chat);
    }
    // Для других эмодзи (🎲, ⚽, 🏀) — без реакции, как и раньше.
  });

  return bot;
}

async function startCasino(
  ctx: any,
  env: Env,
  user: { id: number; username?: string; first_name: string },
  chat: { id: number },
  forcedJackpot = false,
): Promise<void> {
  await ensurePlayer(env, user.id, user.username || "", user.first_name);
  await bumpSpins(env, user.id);

  const { reels, result } = spinSlot();
  const finalResult = forcedJackpot ? "jackpot" : result;
  const slotLine = reels.join(" ");
  const name = user.username || user.first_name;

  if (finalResult === "jackpot") {
    // При 777 на самом смайле показываем его же в барабанах.
    const displayLine = forcedJackpot ? "7️⃣ 7️⃣ 7️⃣" : slotLine;
    await ctx.reply(
      `🎰 ${displayLine}\n\n` +
        `🔥🔥🔥 777! ДЖЕКПОТ! 🔥🔥🔥\n` +
        `🎉 Результаты казино: @${name} выбивает 777!\n` +
        "👇 Выбери ячейку с призом:",
    );
    const gameId = newGameId("casino", chat.id, user.id);
    await savePending(env, gameId, { user_id: user.id, chat_id: chat.id, kind: "casino" });
    await ctx.reply(
      "🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\nЯчейки призов (от 15⭐ до NFT):",
      { reply_markup: casinoSpinKeyboard(gameId) },
    );
  } else {
    await ctx.reply(`🎰 ${slotLine}\n\nНе повезло — 777 не выпало. Попробуй ещё раз! 🍀`);
  }
}

async function startDarts(
  ctx: any,
  env: Env,
  user: { id: number; username?: string; first_name: string },
  chat: { id: number },
): Promise<void> {
  await ensurePlayer(env, user.id, user.username || "", user.first_name);
  await bumpSpins(env, user.id);

  let hits = 0;
  const lines: string[] = [];
  let guard = 0;
  while (hits < DARTS_HITS_NEEDED && guard < 15) {
    guard += 1;
    if (Math.random() < DARTS_HIT_CHANCE) {
      hits += 1;
      lines.push(`🎯 дротик №${hits}: ПОПАДАНИЕ! (${hits}/${DARTS_HITS_NEEDED})`);
    } else {
      lines.push(`🎯 дротик: мимо… (попаданий: ${hits}/${DARTS_HITS_NEEDED})`);
    }
  }
  const name = user.username || user.first_name;
  await ctx.reply(
    `🎯 ДАРТС — @${name}\n` +
      lines.join("\n") +
      "\n\nВсе 5 попаданий! Открываются 2 ячейки:",
  );

  const gameId = newGameId("darts", chat.id, user.id);
  await savePending(env, gameId, { user_id: user.id, chat_id: chat.id, kind: "darts" });
  await ctx.reply("🎯 РЕЗУЛЬТАТЫ ДАРТС:\nВыбери ячейку:", { reply_markup: dartsKeyboard(gameId) });
}

// ---------- Singleton handler (создаётся 1 раз на isolate) ----------
let cachedHandler: ((req: Request) => Promise<Response>) | null = null;
let cachedEnvRef: Env | null = null;

function getHandler(env: Env) {
  if (!cachedHandler || cachedEnvRef !== env) {
    cachedEnvRef = env;
    cachedHandler = webhookCallback(buildBot(env), "cloudflare-mod");
  }
  return cachedHandler!;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Одноразовая админ-настройка вебхука (закрыта секретом из env).
    if (url.pathname === "/admin/setwebhook" && request.method === "GET") {
      if (!env.ADMIN_SECRET || url.searchParams.get("key") !== env.ADMIN_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const target = `https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook?url=${encodeURIComponent("https://casino-777.nikitea.workers.dev")}&drop_pending_updates=true`;
      const r = await fetch(target);
      return new Response(await r.text(), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/admin/webhookinfo" && request.method === "GET") {
      if (!env.ADMIN_SECRET || url.searchParams.get("key") !== env.ADMIN_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getWebhookInfo`);
      return new Response(await r.text(), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/admin/setcommands" && request.method === "GET") {
      if (!env.ADMIN_SECRET || url.searchParams.get("key") !== env.ADMIN_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const commands = [
        { command: "start", description: "Главное меню" },
        { command: "help", description: "Как играть" },
        { command: "top", description: "Топ игроков" },
        { command: "stats", description: "Твоя статистика" },
      ];
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setMyCommands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands }),
      });
      return new Response(await r.text(), { headers: { "Content-Type": "application/json" } });
    }
    if (!env.BOT_TOKEN) {
      return new Response("Не задан BOT_TOKEN (npx wrangler secret put BOT_TOKEN)", { status: 500 });
    }
    if (request.method !== "POST") {
      return new Response("КАЗИНО 777 bot работает. Webhook принимает POST от Telegram.", { status: 200 });
    }
    return getHandler(env)(request);
  },
};