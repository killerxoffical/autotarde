const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const helmet = require('helmet');
const jwt = require('jsonwebtoken');

const config = require('./config');
const broker = require('./brokerClient');
const botManager = require('./botManager');

process.on('uncaughtException', (err) => console.error('[UncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[UnhandledRejection]', err));

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '64kb' }));

// Simple IP rate limiter (no extra dependency needed)
const rateMap = new Map();
function rateLimit(maxPerMin = 60) {
  return (req, res, next) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const rec = rateMap.get(ip) || { count: 0, resetAt: now + 60000 };
    if (now > rec.resetAt) {
      rec.count = 0;
      rec.resetAt = now + 60000;
    }
    rec.count += 1;
    rateMap.set(ip, rec);
    if (rec.count > maxPerMin) {
      return res.status(429).json({ ok: false, error: 'TOO_MANY_REQUESTS' });
    }
    next();
  };
}

// Optional client integrity header check
function checkAppHeader(req, res, next) {
  if (config.APP_CLIENT_ID && req.headers['x-app-client'] !== config.APP_CLIENT_ID) {
    return res.status(403).json({ ok: false, error: 'INVALID_CLIENT' });
  }
  next();
}

// Per-user JWT authentication middleware (no static master API key in app)
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) return res.status(401).json({ ok: false, error: 'MISSING_TOKEN' });

  try {
    const decoded = jwt.verify(token, config.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, error: 'INVALID_OR_EXPIRED_TOKEN' });
  }
}

// Keep-alive endpoints for Render Free + Cron Job (cron-job.org / UptimeRobot)
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    uptimeSec: Math.floor(process.uptime()),
    ...botManager.getStats()
  });
});

app.get('/ping', (_req, res) => res.send('pong'));

// 1. Connect user broker account via Email & Password -> returns Per-User JWT
app.post('/api/auth/connect', rateLimit(20), checkAppHeader, async (req, res) => {
  try {
    const { email, password, deviceId } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'EMAIL_AND_PASSWORD_REQUIRED' });
    }

    const authData = await broker.signInWithEmail(String(email).trim(), String(password));
    const profile = await broker.getUserProfile(authData.uid, authData.idToken);

    if (profile.banned || profile.isBanned || profile.blocked) {
      return res.status(403).json({ ok: false, error: 'ACCOUNT_BLOCKED' });
    }

    botManager.saveUserSession({
      uid: authData.uid,
      email: authData.email,
      idToken: authData.idToken,
      refreshToken: authData.refreshToken,
      expiresAt: authData.expiresAt,
      deviceId
    });

    const appToken = jwt.sign(
      { uid: authData.uid, email: authData.email, deviceId: deviceId || '' },
      config.JWT_SECRET,
      { expiresIn: config.JWT_EXPIRES_IN }
    );

    const realBal = Number(profile.realBalance ?? profile.balance ?? 0);
    const bonusBal = Number(profile.bonusBalance ?? 0);

    return res.json({
      ok: true,
      token: appToken,
      user: {
        uid: authData.uid,
        email: authData.email,
        balance: realBal + bonusBal,
        realBalance: realBal,
        bonusBalance: bonusBal
      }
    });
  } catch (err) {
    const fbErr = err.response?.data?.error?.message;
    if (fbErr) {
      return res.status(401).json({ ok: false, error: fbErr });
    }
    return res.status(500).json({ ok: false, error: 'AUTH_FAILED' });
  }
});

// 2. Get cached active markets (shared cache so main broker is never spammed)
app.get('/api/markets', rateLimit(60), checkAppHeader, requireAuth, async (_req, res) => {
  try {
    const markets = await broker.getActiveMarkets();
    res.json({ ok: true, markets });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'MARKETS_FETCH_FAILED' });
  }
});

// 3. Start Auto-Trade Bot for the user's selected market
app.post('/api/bot/start', rateLimit(30), checkAppHeader, requireAuth, async (req, res) => {
  try {
    const { marketId, marketName, amount, durationMinutes } = req.body || {};
    const tradeAmount = Number(amount);
    if (!marketId || !Number.isFinite(tradeAmount) || tradeAmount <= 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_MARKET_OR_AMOUNT' });
    }

    const markets = await broker.getActiveMarkets();
    const matched = markets.find((m) => m.id === marketId || m.name === marketId);
    const status = botManager.startBot(req.user.uid, {
      marketId: matched ? matched.id : marketId,
      marketName: marketName || (matched ? matched.name : marketId),
      amount: tradeAmount,
      durationMinutes: Number(durationMinutes) || 1,
      payoutRate: matched ? matched.payout : 85
    });

    res.json({ ok: true, bot: status });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'BOT_START_FAILED' });
  }
});

// 4. Stop Auto-Trade Bot
app.post('/api/bot/stop', rateLimit(30), checkAppHeader, requireAuth, (req, res) => {
  const result = botManager.stopBot(req.user.uid, 'Stopped by user');
  res.json({ ok: true, bot: result || { status: 'stopped', active: false } });
});

// 5. Get current bot status & user balance
app.get('/api/bot/status', rateLimit(60), checkAppHeader, requireAuth, async (req, res) => {
  try {
    let balance = null;
    try {
      const idToken = await botManager.ensureValidIdToken(req.user.uid);
      const profile = await broker.getUserProfile(req.user.uid, idToken);
      balance = Number(profile.realBalance ?? profile.balance ?? 0) + Number(profile.bonusBalance ?? 0);
    } catch (_) {}

    res.json({
      ok: true,
      balance,
      bot: botManager.getBotStatus(req.user.uid)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'STATUS_FETCH_FAILED' });
  }
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws, req) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token') || '';
    const decoded = jwt.verify(token, config.JWT_SECRET);
    botManager.registerWsClient(decoded.uid, ws);
    ws.send(JSON.stringify({ event: 'bot:status', data: botManager.getBotStatus(decoded.uid) }));
  } catch (_) {
    ws.close(4001, 'UNAUTHORIZED');
  }
});

server.listen(config.PORT, () => {
  console.log(`[AutoTarde] Server running on port ${config.PORT}`);
  botManager.startMarketFeed();
});
