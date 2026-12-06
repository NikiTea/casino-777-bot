# КАЗИНО 777 — Telegram-бот (Cloudflare Workers)

Игровой бот казино для группового чата: игрок пишет в чат «казино» — крутится слот;
выпало 777 → «Результаты казино:» и кнопки-ячейки с призами (⭐ от 15 до NFT-подарков).
Также есть «дартс»: 5 попаданий → 2 ячейки (⭐ 25 или ПУСТО; 25 звёзд → бонус-казино).

## Стек
- TypeScript + [grammy](https://grammy.dev)
- Cloudflare Workers (webhook) + KV (хранилище игроков и активных игр)

## Деплой
```bash
npm install
npx wrangler kv namespace create STATE   # id вставить в wrangler.toml (binding = "STATE")
npx wrangler secret put BOT_TOKEN        # токен от @BotFather
npx wrangler deploy
```

## Вебхук
После деплоя выставить вебхук (однократно):
```bash
npx wrangler secret list
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://casino-777.<твой-сабдомен>.workers.dev"
```
В группе у бота должен быть отключён privacy mode (@BotFather → /setprivacy → Disable),
чтобы он видел слова «казино» и «дартс» в чате.

## Команды
- `/start` — главное меню
- `/help` — справка
- `/top` — топ игроков
- `/stats` — твоя статистика

## Локальная Python-версия (опционально)
В репозитории также лежит рабочий Python-бот (`bot.py` + `run_bot.py`, библиотеки в `.libs`),
если нужно запускать его локально через polling вместо Workers.