# AutoTarde Backend (Render Free + Cron Job)

Standalone backend for the Native Auto-Trade App. Runs completely isolated from the main broker codebase and hosting.

## API Endpoints
- `GET /health` & `GET /ping` — Keep-alive endpoints for `cron-job.org` / `UptimeRobot`
- `POST /api/auth/connect` — `{ email, password, deviceId }` -> returns Per-User `JWT`
- `GET /api/markets` — Cached list of active markets (`Authorization: Bearer <JWT>`)
- `POST /api/bot/start` — `{ marketId, marketName, amount, durationMinutes }`
- `POST /api/bot/stop` — Stops active auto-trade bot
- `GET /api/bot/status` — Current bot state, signal, last trade, logs, and balance
- `WSS /?token=<JWT>` — Real-time signal & trade stream for Native App

## Render Free Deployment
1. Push this repo to `https://github.com/killerxoffical/autotarde`.
2. On Render, create **1 Web Service** (Free plan) connected to the repo.
3. Build command: `npm install`, Start command: `npm start`.
4. Set environment variables (`JWT_SECRET`, `TOKEN_ENC_KEY`, `APP_CLIENT_ID`).
5. Set up a free cron job on `cron-job.org` to ping `https://<your-service>.onrender.com/health` every 5 minutes.
