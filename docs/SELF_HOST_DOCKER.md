# One-Command Docker Self-Host & Offline Laptop Use

Run your own private SkyLocker on a laptop, home server, or VPS in 3 steps.

## 1. Clone and configure
```bash
git clone https://github.com/tanmayxverma/skylocker.git
cd skylocker
cp .env.example .env
```
Fill in `.env` with your own:
- `API_ID`, `API_HASH` (from [my.telegram.org](https://my.telegram.org))
- `BOT_TOKEN` (from `@BotFather`)
- `MAIN_CHANNEL_ID`, `BACKUP_CHANNEL_ID` (two private Telegram channels where your bot is admin)
- `SESSION_SECRET`, `DB_BACKUP_KEY` (generate two different random strings with `openssl rand -hex 32`)

## 2. Start SkyLocker
```bash
docker compose up -d --build
```
Open **`http://localhost:3000`** in your browser! Your database stays safe in `./data`.

### Optional: Public HTTPS with Caddy
Update `Caddyfile` with your domain, then run:
```bash
docker compose --profile https up -d --build
```

Compose sets `SKYLOCKER_UPSTREAM=skylocker:3000` so the Caddy container reaches the application by its service name. If you run Caddy directly on the host instead, the same Caddyfile defaults to `localhost:3000`. To validate both upstream settings without starting Caddy, install Caddy 2 and run `node scripts/check-caddy-upstream.mjs`.

## 3. Export your data anytime
Inside SkyLocker: **Settings → Export my data** downloads a JSON snapshot of all your folders, file metadata, share links, and activity log so you are never locked into any host.

## Stopping or updating
```bash
docker compose down
git pull
docker compose up -d --build
```
