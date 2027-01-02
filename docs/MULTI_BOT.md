# Multi-Bot Pool Setup (Teldrive-Style Parallel Speed)

SkyLocker works fine with **1 bot**, and scales horizontally when you add **4–5 extra bots** to share Telegram's per-bot rate limits.

## 1. Create 4–5 extra bots in `@BotFather`
1. Open Telegram → `@BotFather` → `/newbot`.
2. Repeat 4–5 times (e.g. `skylocker_io_1_bot`, `skylocker_io_2_bot`, …).
3. **Never** commit or paste these tokens in chat.

## 2. Add every bot as Admin to BOTH storage channels
- Add each new bot as **Administrator** in your `MAIN_CHANNEL_ID` and `BACKUP_CHANNEL_ID` private channels with permission to **Post messages** and **Delete messages**.

## 3. Add `BOT_TOKENS` to `.env`
Keep your existing `BOT_TOKEN` as-is, and add:
```env
BOT_TOKENS=bot1_token,bot2_token,bot3_token,bot4_token
```

## 4. Restart SkyLocker
```bash
sudo systemctl restart skylocker
```

SkyLocker automatically keeps **one warm connection per bot**, picks the **least-busy healthy bot** per request, pauses **only** a bot that hits a flood-wait, and shows live health (`bot-1`, `bot-2`, … — never tokens!) inside **Admin panel → Bot pool** (including a **Test bots (`getMe`)** button). A waiting request rechecks a bot’s latest cooldown deadline before starting; canceling a download releases its wait without shortening the server-directed cooldown.

> **Note on new bots:** Telegram sometimes applies stricter rate limits to brand-new bots created in `@BotFather` for the first ~24 hours. Use **Test bots (`getMe`)** in the Admin panel to confirm every bot is valid and reachable.
