"""КАЗИНО 777 — игровой Telegram-бот для группового чата.

Механика:
- Игрок отправляет в чат слово «казино» — бот крутит слот.
- Если выпало 777 — бот публикует «Результаты казино:» с кнопками-ячейками призов.
- Приз: звёзды (вирютальная валюта) от 15 до «NFT-подарков».
- Команды: /start, /help, /top, /stats.
"""
from __future__ import annotations

import logging
import os
import random
import re
import sqlite3
from datetime import datetime

from dotenv import load_dotenv
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ParseMode
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

load_dotenv()

BOT_TOKEN = os.getenv("BOT_TOKEN", "")
OWNER_ID = int(os.getenv("OWNER_ID", "0")) or None
DB_PATH = os.getenv("DB_PATH", "casino777.db")

logging.basicConfig(
    format="%(asctime)s %(name)s %(levelname)s %(message)s", level=logging.INFO
)
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("casino777")

# ---------------------------------------------------------------------------
# База данных
# ---------------------------------------------------------------------------


def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def db_init() -> None:
    with db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS players (
                user_id   INTEGER PRIMARY KEY,
                username  TEXT DEFAULT '',
                stars     INTEGER DEFAULT 0,
                spins     INTEGER DEFAULT 0,
                wins      INTEGER DEFAULT 0,
                is_vip    INTEGER DEFAULT 0
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS pending_games (
                game_id   TEXT PRIMARY KEY,
                user_id   INTEGER,
                chat_id   INTEGER,
                message_id INTEGER,
                kind      TEXT,
                created_at TEXT
            )
            """
        )


def player_get(user_id: int, username: str = "") -> sqlite3.Row:
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM players WHERE user_id = ?", (user_id,)
        ).fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO players (user_id, username) VALUES (?, ?)",
                (user_id, username),
            )
            row = conn.execute(
                "SELECT * FROM players WHERE user_id = ?", (user_id,)
            ).fetchone()
        elif username and row["username"] != username:
            conn.execute(
                "UPDATE players SET username = ? WHERE user_id = ?",
                (username, user_id),
            )
    return row


def player_add_stars(user_id: int, amount: int) -> None:
    with db() as conn:
        conn.execute(
            "UPDATE players SET stars = stars + ? WHERE user_id = ?",
            (amount, user_id),
        )


def player_bump_spin(user_id: int) -> None:
    with db() as conn:
        conn.execute(
            "UPDATE players SET spins = spins + 1 WHERE user_id = ?",
            (user_id,),
        )


def player_add_win(user_id: int) -> None:
    with db() as conn:
        conn.execute(
            "UPDATE players SET wins = wins + 1 WHERE user_id = ?",
            (user_id,),
        )


def top_players(limit: int = 10) -> list[sqlite3.Row]:
    with db() as conn:
        return conn.execute(
            "SELECT * FROM players ORDER BY stars DESC, wins DESC LIMIT ?",
            (limit,),
        ).fetchall()


def save_pending(game_id: str, user_id: int, chat_id: int, message_id: int, kind: str) -> None:
    with db() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO pending_games VALUES (?, ?, ?, ?, ?, ?)",
            (game_id, user_id, chat_id, message_id, kind, datetime.utcnow().isoformat()),
        )


def get_pending(game_id: str) -> sqlite3.Row | None:
    with db() as conn:
        return conn.execute(
            "SELECT * FROM pending_games WHERE game_id = ?", (game_id,)
        ).fetchone()


def drop_pending(game_id: str) -> None:
    with db() as conn:
        conn.execute("DELETE FROM pending_games WHERE game_id = ?", (game_id,))


# ---------------------------------------------------------------------------
# Игровая логика
# ---------------------------------------------------------------------------

# Призы казино: от 15 звёзд до NFT-подарка. weight — Chance выпадения ячейки.
PRIZES = [
    {"label": "⭐ 15 звёзд", "stars": 15, "weight": 30},
    {"label": "⭐ 25 звёзд", "stars": 25, "weight": 22},
    {"label": "⭐ 50 звёзд", "stars": 50, "weight": 15},
    {"label": "⭐ 100 звёзд", "stars": 100, "weight": 10},
    {"label": "🎁 NFT-подарок", "stars": 250, "weight": 8},
    {"label": "💎 NFT-премиум", "stars": 500, "weight": 5},
    {"label": "🕸 Пусто", "stars": 0, "weight": 10},
]

SLOT_REELS = ["🍒", "🍋", "🍉", "🔔", "💎", "7️⃣"]
JACKPOT_CHANCE = 0.12  # шанс, что слот покажет 777
DARTS_HITS_NEEDED = 5


def spin_slot() -> tuple[str, str, str, str]:
    """Крутдит слот: возвращает (р1, р2, р3, исход). исход = 'jackpot' иначе 'miss'."""
    if random.random() < JACKPOT_CHANCE:
        return "7️⃣", "7️⃣", "7️⃣", "jackpot"
    reels = [random.choice(SLOT_REELS) for _ in range(3)]
    return reels[0], reels[1], reels[2], "miss"


def pick_prize() -> dict:
    total = sum(p["weight"] for p in PRIZES)
    r = random.uniform(0, total)
    acc = 0.0
    for p in PRIZES:
        acc += p["weight"]
        if r <= acc:
            return p
    return PRIZES[0]


def menu_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [InlineKeyboardButton("🎰 Казино", callback_data="menu:casino"),
             InlineKeyboardButton("🎯 Дартс", callback_data="menu:darts")],
            [InlineKeyboardButton("🏆 Топ игроков", callback_data="menu:top"),
             InlineKeyboardButton("📊 Моя статистика", callback_data="menu:stats")],
            [InlineKeyboardButton("📖 Как играть", callback_data="menu:help")],
        ]
    )


HELP_TEXT = f""" КАЗИК ТОЯ. ГЛАВНОЕ МЕНЮ 🔹
━━━━━━━━━━━━━━━━━━━

🔹 ЧТО ЭТО ЗА БОТ?
Это игровой бот казино для Telegram.
Игроки крутят 🔹 в чате и получают призы:
звёзды 🔹 и NFT подарки 🔹.

━━━━━━━━━━━━━━━━━━━
🔹 КАК ИГРАТЬ?

🔹 КАЗИНО:
1. Отправь казино в чат
2. Если выпало 777, откроется поле
3. Выбери одну ячейку
4. Получи приз от 15 звезд(валюта) до NFT 🔹

🔹 ДАРТС:
1. Отправь дартс в чат
2. Нужно 5 раз выбить вылет дротика
3. Откроются 2 ячейки
4. Выбери 25 звезд или ПУСТО
5. Если 25 звезд, дополнительное казино!

━━━━━━━━━━━━━━━━━━━
🔹 КОМАНДЫ:
🔹 /start главное меню
🔹 /help эта справка
🔹 /top топ игроков
🔹 /stats твоя статистика

━━━━━━━━━━━━━━━━━━━
🛡 СТАТУС: ОБЫЧНЫЙ ИГРОК
ℹ️ Хочешь свою лудку и призы?
🔹 VIP можно купить у меня
━━━━━━━━━━━━━━━━━━━
🔹 ЧТО ТАКОЕ VIP?
VIP даёт право:
🔹 Создать свою игру (до 2 чатов)
🔹 Настроить призы и размер сетки
🔹 Включить или выключить дартс и мотивацию
🔹 Свой кабинет с полной статистикой

🔹 Покупка VIP: у меня
━━━━━━━━━━━━━━━━━━━
🔹 УДАЧИ В ИГРЕ! 🔹"""


def casino_spin_keyboard(game_id: str) -> InlineKeyboardMarkup:
    rows = []
    row = []
    for i, prize in enumerate(PRIZES):
        row.append(
            InlineKeyboardButton(
                prize["label"], callback_data=f"prize:{game_id}:{i}"
            )
        )
        if len(row) == 3:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    return InlineKeyboardMarkup(rows)


# ---------------------------------------------------------------------------
# Хендлеры команд
# ---------------------------------------------------------------------------


async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    player_get(user.id, user.username or "")
    row = player_get(user.id)
    status = "VIP" if row["is_vip"] else "ОБЫЧНЫЙ ИГРОК"
    await update.message.reply_text(
        f"🔹 КАЗИНО 777 🔹\nПривет, {user.first_name}!\n\n"
        "Отправь в чат слово «казино», чтобы крутить слот.\n"
        "Выпало 777 — забирай приз из ячеек!\n\n"
        f"🛡 Твой статус: {status}",
        reply_markup=menu_keyboard(),
    )


async def cmd_help(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await update.message.reply_text(HELP_TEXT)


async def cmd_top(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    rows = top_players()
    if not rows:
        await update.message.reply_text("Пока пусто — стань первым! Напиши «казино» в чат.")
        return
    medals = ["🥇", "🥈", "🥉"]
    lines = []
    for i, r in enumerate(rows):
        medal = medals[i] if i < 3 else f"{i + 1}."
        name = r["username"] or f"id{r['user_id']}"
        lines.append(f"{medal} @{name} — ⭐ {r['stars']} (побед: {r['wins']})")
    await update.message.reply_text(
        "🏆 ТОП ИГРОКОВ\n━━━━━━━━━━━━━━━━━━━\n" + "\n".join(lines)
    )


async def cmd_stats(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    r = player_get(user.id, user.username or "")
    winrate = (r["wins"] / r["spins"] * 100) if r["spins"] else 0
    status = "VIP" if r["is_vip"] else "ОБЫЧНЫЙ ИГРОК"
    await update.message.reply_text(
        f"📊 ТВОЯ СТАТИСТИКА\n━━━━━━━━━━━━━━━━━━━\n"
        f"⭐ Звёзды: {r['stars']}\n"
        f"🎰 Игр: {r['spins']}\n"
        f"🏆 Побед: {r['wins']} ({winrate:.0f}%)\n"
        f"🛡 Статус: {status}"
    )


# ---------------------------------------------------------------------------
# Кнопки меню
# ---------------------------------------------------------------------------


async def on_menu(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    q = update.callback_query
    await q.answer()
    action = q.data.split(":", 1)[1]
    if action == "help":
        await q.message.reply_text(HELP_TEXT)
    elif action == "top":
        await cmd_top(update, context)
    elif action == "stats":
        await cmd_stats(update, context)
    elif action in ("casino", "darts"):
        word = "казино" if action == "casino" else "дартс"
        await q.message.reply_text(
            f"Отправь в чат слово «{word}», чтобы начать игру! 🎰"
        )


# ---------------------------------------------------------------------------
# Игровые триггеры в чате
# ---------------------------------------------------------------------------


async def on_message(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    text = (update.message.text or "").strip().lower()
    if not text:
        return
    user = update.effective_user
    chat = update.effective_chat

    # Триггер 777 на смайлике: «🎰 777» тоже запускает казино
    if "казино" in text or ("🎰" in text and "777" in text):
        await start_casino(update, context)
    elif "дартс" in text:
        await start_darts(update, context)


async def start_casino(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    chat = update.effective_chat
    player_get(user.id, user.username or "")
    player_bump_spin(user.id)

    r1, r2, r3, result = spin_slot()
    slot_line = f"{r1} {r2} {r3}"

    if result == "jackpot":
        await update.message.reply_text(
            f"🎰 {slot_line}\n\n"
            f"🔥🔥🔥 777! ДЖЕКПОТ! 🔥🔥🔥\n"
            f"🎉 Результаты казино: @{user.username or user.first_name} выбивает 777!\n"
            "👇 Выбери ячейку с призом:"
        )
        # Отдельное сообщение с кнопками (id нужно для pending)
        game_id = f"{chat.id}:{user.id}:{random.randint(1000, 9999)}"
        msg = await update.message.reply_text(
            f"🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\nЯчейки призов (от 15⭐ до NFT):",
            reply_markup=casino_spin_keyboard(game_id),
        )
        save_pending(game_id, user.id, chat.id, msg.message_id, "casino")
    else:
        await update.message.reply_text(
            f"🎰 {slot_line}\n\nНе повезло — 777 не выпало. Попробуй ещё раз! 🍀"
        )


async def start_darts(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    player_get(user.id, user.username or "")
    player_bump_spin(user.id)

    hits = 0
    lines = []
    while hits < DARTS_HITS_NEEDED:
        hit = random.random() < 0.45
        if hit:
            hits += 1
            lines.append(f"🎯 дротик №{hits}: ПОПАДАНИЕ! ({hits}/{DARTS_HITS_NEEDED})")
        else:
            lines.append(f"🎯 дротик: мимо… (попаданий: {hits}/{DARTS_HITS_NEEDED})")
        if len(lines) > 14:  # защита от бесконечного цикла
            break

    await update.message.reply_text(
        f"🎯 ДАРТС — @{user.username or user.first_name}\n" + "\n".join(lines)
        + "\n\nВсе 5 попаданий! Открываются 2 ячейки:"
    )

    # 2 ячейки: 25 звёзд или ПУСТО; если 25 — дополнительное казино
    game_id = f"darts:{update.effective_chat.id}:{user.id}:{random.randint(1000, 9999)}"
    msg = await update.message.reply_text(
        "🎯 РЕЗУЛЬТАТЫ ДАРТС:\nВыбери ячейку:",
        reply_markup=InlineKeyboardMarkup(
            [[
                InlineKeyboardButton("⭐ 25 звёзд", callback_data=f"darts:{game_id}:win"),
                InlineKeyboardButton("🕸 Пусто", callback_data=f"darts:{game_id}:empty"),
            ]]
        ),
    )
    save_pending(game_id, user.id, update.effective_chat.id, msg.message_id, "darts")


# ---------------------------------------------------------------------------
# Нажатия ячеек приза
# ---------------------------------------------------------------------------


async def on_prize(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    q = update.callback_query
    _, game_id, idx = q.data.split(":")
    pending = get_pending(game_id)
    if pending is None:
        await q.answer("Это поле уже закрыто.", show_alert=False)
        return
    if q.from_user.id != pending["user_id"]:
        await q.answer("Это не твоя ячейка! 🚫", show_alert=True)
        return

    prize = PRIZES[int(idx)]
    drop_pending(game_id)
    if prize["stars"] > 0:
        player_add_stars(pending["user_id"], prize["stars"])
        player_add_win(pending["user_id"])
        await q.answer(f"🎉 Ты выиграл: {prize['label']}!")
        await q.edit_message_text(
            f"🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\n\n"
            f"🏆 Победитель: {q.from_user.first_name}\n"
            f"Приз: {prize['label']}\n"
            f"Баланс: ⭐ {player_get(pending['user_id'])['stars']}"
        )
    else:
        await q.answer("Увы, пусто… 🕸")
        await q.edit_message_text(
            f"🎰 РЕЗУЛЬТАТЫ КАЗИНО: 777\n\n"
            f"Игрок: {q.from_user.first_name}\n"
            f"Приз: 🕸 Пусто. В следующий раз повезёт больше!"
        )


async def on_darts(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    q = update.callback_query
    _, game_id, outcome = q.data.split(":")
    pending = get_pending(game_id)
    if pending is None:
        await q.answer("Это поле уже закрыто.", show_alert=False)
        return
    if q.from_user.id != pending["user_id"]:
        await q.answer("Это не твоя ячейка! 🚫", show_alert=True)
        return

    drop_pending(game_id)
    if outcome == "win":
        player_add_stars(pending["user_id"], 25)
        player_add_win(pending["user_id"])
        await q.answer("⭐ +25 звёзд! И тебе — дополнительное казино!")
        await q.edit_message_text(
            f"🎯 РЕЗУЛЬТАТЫ ДАРТС\n\n"
            f"🏆 {q.from_user.first_name} выбрал(а): ⭐ 25 звёзд!\n"
            f"Баланс: ⭐ {player_get(pending['user_id'])['stars']}\n\n"
            "🎰 БОНУС — ДОПОЛНИТЕЛЬНОЕ КАЗИНО!\n"
            "Отправь в чат «казино», чтобы забить ещё!"
        )
    else:
        await q.answer("Пусто… 🕸")
        await q.edit_message_text(
            f"🎯 РЕЗУЛЬТАТЫ ДАРТС\n\n"
            f"Игрок: {q.from_user.first_name}\n"
            f"Ячейка: 🕸 Пусто. Повезёт в следующий раз!"
        )


# ---------------------------------------------------------------------------
# Запуск
# ---------------------------------------------------------------------------


def main() -> None:
    if not BOT_TOKEN:
        raise SystemExit(
            "Не задан BOT_TOKEN. Создай файл .env (см. .env.example) и укажи токен бота."
        )
    db_init()
    app = Application.builder().token(BOT_TOKEN).build()
    app.add_handler(CommandHandler("start", cmd_start))
    app.add_handler(CommandHandler("help", cmd_help))
    app.add_handler(CommandHandler("top", cmd_top))
    app.add_handler(CommandHandler("stats", cmd_stats))
    app.add_handler(CallbackQueryHandler(on_menu, pattern=r"^menu:"))
    app.add_handler(CallbackQueryHandler(on_prize, pattern=r"^prize:"))
    app.add_handler(CallbackQueryHandler(on_darts, pattern=r"^darts:"))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, on_message))
    log.info("КАЗИНО 777 бот запущен")
    app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()