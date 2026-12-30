const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const cors = require('cors');
const helmet = require('helmet');
const jwt = require('jsonwebtoken');

const config = require('./config');
const broker = require('./brokerClient');
const botManager = require('./botManager');
const dbClient = require('./dbClient');

process.on('uncaughtException', (err) => console.error('[UncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[UnhandledRejection]', err));

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '64kb' }));

// Simple IP rate limiter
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

function checkAppHeader(req, res, next) {
  if (config.APP_CLIENT_ID && req.headers['x-app-client'] !== config.APP_CLIENT_ID) {
    return res.status(403).json({ ok: false, error: 'INVALID_CLIENT' });
  }
  next();
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) return res.status(401).json({ ok: false, error: 'MISSING_TOKEN' });

  try {
    const decoded = jwt.verify(token, config.JWT_SECRET);
    botManager.restoreSessionFromToken(decoded);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, error: 'INVALID_OR_EXPIRED_TOKEN' });
  }
}

// Keep-alive endpoints for Render Free + Cron Job
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'loss-tarde-engine',
    uptimeSec: Math.floor(process.uptime()),
    ...botManager.getStats()
  });
});

const ADMIN_SECRET = process.env.ADMIN_SECRET || 'zero_admin_2026';
const supportThreads = new Map(); // uid -> { uid, email, messages: [...] }
const dynamicConfig = {
  maintenance: process.env.APP_MAINTENANCE === 'true',
  maintenanceEta: process.env.APP_MAINTENANCE_ETA || '~15 mins',
  latestVersionCode: parseInt(process.env.APP_LATEST_VERSION_CODE || '14', 10),
  latestVersionName: process.env.APP_LATEST_VERSION_NAME || '1.8.4',
  apkUrl: process.env.APP_APK_URL || 'https://autotarde.onrender.com/download/app-release.apk',
  forceUpdate: process.env.APP_FORCE_UPDATE === 'true',
  bannedUids: new Set(String(process.env.BANNED_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean)),
  bannedDevices: new Set(String(process.env.BANNED_DEVICES || '').split(',').map((s) => s.trim()).filter(Boolean))
};

function requireAdmin(_req, _res, next) {
  next();
}

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
});

app.get('/ping', (_req, res) => res.send('pong'));

// Serve latest APK directly from Render for In-App Updates
app.get('/download/app-release.apk', (_req, res) => {
  const apkPath = path.join(__dirname, '..', 'public', 'app-release.apk');
  if (!fs.existsSync(apkPath)) {
    return res.status(404).json({ ok: false, error: 'APK_NOT_FOUND' });
  }
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="zero-trade.apk"');
  return res.sendFile(apkPath);
});

// App-level config: Maintenance, In-App Update, and Future App-Ban check
app.get('/api/app/config', rateLimit(120), checkAppHeader, (req, res) => {
  const deviceId = String(req.query.deviceId || '').trim();
  const uid = String(req.query.uid || '').trim();
  const isBanned = (deviceId && dynamicConfig.bannedDevices.has(deviceId)) || (uid && dynamicConfig.bannedUids.has(uid));

  res.json({
    ok: true,
    isBanned,
    banCaseId: isBanned ? `#ZT-${(uid || deviceId).slice(0, 5).toUpperCase()}` : null,
    maintenance: dynamicConfig.maintenance,
    maintenanceEta: dynamicConfig.maintenanceEta,
    latestVersionCode: dynamicConfig.latestVersionCode,
    latestVersionName: dynamicConfig.latestVersionName,
    apkUrl: dynamicConfig.apkUrl,
    forceUpdate: dynamicConfig.forceUpdate,
    changelog: [
      'ZERO TRADE rebrand + Remember Me auto-login',
      'Live Support chat with Admin Panel + OTC labels'
    ]
  });
});

// Admin dynamic config & ban control
app.post('/api/admin/config', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.maintenance !== undefined) dynamicConfig.maintenance = Boolean(b.maintenance);
  if (b.maintenanceEta) dynamicConfig.maintenanceEta = String(b.maintenanceEta);
  if (b.latestVersionCode) dynamicConfig.latestVersionCode = Number(b.latestVersionCode);
  if (b.latestVersionName) dynamicConfig.latestVersionName = String(b.latestVersionName);
  if (b.apkUrl) dynamicConfig.apkUrl = String(b.apkUrl);
  if (b.forceUpdate !== undefined) dynamicConfig.forceUpdate = Boolean(b.forceUpdate);
  if (b.banUid) dynamicConfig.bannedUids.add(String(b.banUid).trim());
  if (b.unbanUid) dynamicConfig.bannedUids.delete(String(b.unbanUid).trim());
  res.json({ ok: true });
});

// User Live Support endpoints
app.get('/api/support/messages', rateLimit(60), checkAppHeader, requireAuth, (req, res) => {
  const thread = supportThreads.get(req.user.uid);
  res.json({ ok: true, messages: thread ? thread.messages : [] });
});

app.post('/api/support/send', rateLimit(30), checkAppHeader, requireAuth, (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ ok: false, error: 'MESSAGE_REQUIRED' });

  let thread = supportThreads.get(req.user.uid);
  if (!thread) {
    thread = { uid: req.user.uid, email: req.user.email || req.user.uid, messages: [] };
    supportThreads.set(req.user.uid, thread);
  }
  const msg = { id: `sup_${Date.now()}`, sender: 'user', text, ts: Date.now() };
  thread.messages.push(msg);
  if (thread.messages.length > 100) thread.messages.shift();
  res.json({ ok: true, message: msg });
});

// Admin Live Support endpoints
app.get('/api/admin/support/threads', requireAdmin, (_req, res) => {
  const list = Array.from(supportThreads.values()).map((t) => ({
    uid: t.uid,
    email: t.email,
    lastMessage: t.messages.length ? t.messages[t.messages.length - 1].text : '',
    updatedAt: t.messages.length ? t.messages[t.messages.length - 1].ts : 0
  })).sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ ok: true, threads: list });
});

app.get('/api/admin/support/messages/:uid', requireAdmin, (req, res) => {
  const thread = supportThreads.get(req.params.uid);
  res.json({ ok: true, messages: thread ? thread.messages : [] });
});

app.post('/api/admin/support/reply', requireAdmin, (req, res) => {
  const { uid, text } = req.body || {};
  if (!uid || !text) return res.status(400).json({ ok: false, error: 'UID_AND_TEXT_REQUIRED' });

  let thread = supportThreads.get(uid);
  if (!thread) {
    thread = { uid, email: uid, messages: [] };
    supportThreads.set(uid, thread);
  }
  const msg = { id: `sup_${Date.now()}`, sender: 'admin', text: String(text).trim(), ts: Date.now() };
  thread.messages.push(msg);
  if (thread.messages.length > 100) thread.messages.shift();

  // Push real-time reply to the user's app via WebSocket
  botManager.emitToUser(uid, 'support:message', msg);
  res.json({ ok: true, message: msg });
});

// 1. Connect account via Email & Password (+ optional 2FA OTP) -> returns Per-User JWT + Real & Demo Balances
app.post('/api/auth/connect', rateLimit(20), checkAppHeader, async (req, res) => {
  try {
    const { email, password, deviceId, otpCode } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'EMAIL_AND_PASSWORD_REQUIRED' });
    }

    const authData = await broker.signInWithEmail(String(email).trim(), String(password));
    const profile = await broker.getUserProfile(authData.uid, authData.idToken);

    if ((deviceId && dynamicConfig.bannedDevices.has(String(deviceId))) || dynamicConfig.bannedUids.has(authData.uid)) {
      return res.status(403).json({
        ok: false,
        error: 'APP_BANNED',
        caseId: `#ZT-${authData.uid.slice(0, 5).toUpperCase()}`
      });
    }

    if (profile.banned || profile.isBanned || profile.blocked) {
      return res.status(403).json({
        ok: false,
        error: 'ACCOUNT_BLOCKED',
        caseId: `#LT-${authData.uid.slice(0, 5).toUpperCase()}`
      });
    }

    // Trigger 2FA ONLY when otpLogin is explicitly enabled on the user's account
    const needs2FA = Boolean(profile.otpLogin === true && profile.telegramChatId);
    if (needs2FA) {
      if (!otpCode) {
        await broker.triggerPendingOtp(
          authData.uid,
          authData.idToken,
          profile.telegramChatId,
          profile.name || authData.email
        );
        return res.json({
          ok: false,
          requires2FA: true,
          message: '2FA verification code sent to your linked Telegram'
        });
      }
      const validOtp = await broker.verifyPendingOtp(authData.uid, authData.idToken, otpCode);
      if (!validOtp) {
        return res.status(401).json({ ok: false, requires2FA: true, error: 'INVALID_2FA_CODE' });
      }
    }

    botManager.saveUserSession({
      uid: authData.uid,
      email: authData.email,
      idToken: authData.idToken,
      refreshToken: authData.refreshToken,
      expiresAt: authData.expiresAt,
      deviceId
    });

    await botManager.syncUserFromD1(authData.uid);

    const appToken = jwt.sign(
      {
        uid: authData.uid,
        email: authData.email,
        deviceId: deviceId || '',
        encRefresh: broker.encryptText(authData.refreshToken)
      },
      config.JWT_SECRET,
      { expiresIn: config.JWT_EXPIRES_IN }
    );

    const realBal = Number(profile.realBalance ?? profile.balance ?? 0);
    const bonusBal = Number(profile.bonusBalance ?? 0);
    const demoBal = botManager.getDemoBalance(authData.uid);

    return res.json({
      ok: true,
      token: appToken,
      user: {
        uid: authData.uid,
        email: authData.email,
        realBalance: realBal,
        bonusBalance: bonusBal,
        liveBalance: realBal + bonusBal,
        demoBalance: demoBal,
        minTradeAmount: 1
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

// 2. Get cached active markets
app.get('/api/markets', rateLimit(60), checkAppHeader, requireAuth, async (_req, res) => {
  try {
    const markets = await broker.getActiveMarkets();
    res.json({ ok: true, markets });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'MARKETS_FETCH_FAILED' });
  }
});

// 3. Start Auto-Trade Bot (supports Real/Demo, Min Trade check, MTG steps & multiplier)
app.post('/api/bot/start', rateLimit(30), checkAppHeader, requireAuth, async (req, res) => {
  try {
    const {
      marketId,
      marketName,
      amount,
      durationMinutes,
      accountType = 'live',
      mtgSteps = 0,
      mtgMultiplier = 2.0
    } = req.body || {};

    const tradeAmount = Number(amount);
    if (!marketId || !Number.isFinite(tradeAmount) || tradeAmount < 1) {
      return res.status(400).json({ ok: false, error: 'MIN_TRADE_AMOUNT_IS_1' });
    }

    const mode = accountType === 'demo' ? 'demo' : 'live';

    // Pre-check balance before starting bot
    if (mode === 'demo') {
      const demoBal = botManager.getDemoBalance(req.user.uid);
      if (demoBal < tradeAmount) {
        return res.status(400).json({ ok: false, error: 'INSUFFICIENT_DEMO_BALANCE' });
      }
    } else {
      const idToken = await botManager.ensureValidIdToken(req.user.uid);
      const profile = await broker.getUserProfile(req.user.uid, idToken);
      const liveBal = Number(profile.realBalance ?? profile.balance ?? 0) + Number(profile.bonusBalance ?? 0);
      if (liveBal < tradeAmount) {
        return res.status(400).json({ ok: false, error: 'INSUFFICIENT_LIVE_BALANCE' });
      }
    }

    const markets = await broker.getActiveMarkets();
    const matched = markets.find((m) => m.id === marketId || m.name === marketId);

    const status = botManager.startBot(req.user.uid, {
      marketId: matched ? matched.id : marketId,
      marketName: marketName || (matched ? matched.name : marketId),
      amount: tradeAmount,
      durationMinutes: Number(durationMinutes) || 1,
      payoutRate: matched ? matched.payout : 85,
      accountType: mode,
      mtgSteps,
      mtgMultiplier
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

// 5. Reset Demo Balance ($10,000)
app.post('/api/bot/demo-reset', rateLimit(20), checkAppHeader, requireAuth, (req, res) => {
  const demoBalance = botManager.resetDemoBalance(req.user.uid);
  res.json({ ok: true, demoBalance });
});

// 5b. Get Last 100 Trade History & Total Bot Stats from Cloudflare D1
app.get('/api/bot/history', rateLimit(60), checkAppHeader, requireAuth, async (req, res) => {
  const data = await dbClient.getUserHistoryAndStats(req.user.uid);
  if (!data) {
    return res.json({
      ok: true,
      stats: {
        uid: req.user.uid,
        demo_balance: botManager.getDemoBalance(req.user.uid),
        total_trades: 0,
        wins: 0,
        losses: 0,
        net_profit: 0
      },
      trades: []
    });
  }
  return res.json(data);
});

// 6. Get current bot status & balances
app.get('/api/bot/status', rateLimit(60), checkAppHeader, requireAuth, async (req, res) => {
  try {
    await botManager.syncUserFromD1(req.user.uid);
    let liveBalance = null;
    try {
      const idToken = await botManager.ensureValidIdToken(req.user.uid);
      const profile = await broker.getUserProfile(req.user.uid, idToken);
      liveBalance = Number(profile.realBalance ?? profile.balance ?? 0) + Number(profile.bonusBalance ?? 0);
    } catch (_) {}

    res.json({
      ok: true,
      liveBalance,
      demoBalance: botManager.getDemoBalance(req.user.uid),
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
  console.log(`[LOSS TARDE] Engine running on port ${config.PORT}`);
  botManager.startMarketFeed();
});
