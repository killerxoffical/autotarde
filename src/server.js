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
const store = require('./store');
const telegramBot = require('./telegramBot');

process.on('uncaughtException', (err) => console.error('[UncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[UnhandledRejection]', err));

const app = express();
app.use(helmet({
  contentSecurityPolicy: false
}));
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
    const emailBan = decoded.email && (dynamicConfig.bannedEmails.has(String(decoded.email).toLowerCase()) || store.getUserByEmail(decoded.email)?.banned);
    if (emailBan || dynamicConfig.bannedUids.has(decoded.uid)) {
      return res.status(403).json({
        ok: false,
        error: 'APP_BANNED',
        caseId: `#ZT-${String(decoded.uid || '').slice(0, 5).toUpperCase()}`
      });
    }
    botManager.restoreSessionFromToken(decoded);
    if (decoded.email && !store.getUserByEmail(decoded.email)) {
      store.upsertUser({ email: decoded.email, uid: decoded.uid, deviceId: decoded.deviceId });
    }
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
  latestVersionCode: parseInt(process.env.APP_LATEST_VERSION_CODE || '25', 10),
  latestVersionName: process.env.APP_LATEST_VERSION_NAME || '2.1.0',
  apkUrl: process.env.APP_APK_URL || 'https://autotarde.onrender.com/download/app-release.apk',
  forceUpdate: process.env.APP_FORCE_UPDATE === 'true',
  bannedUids: new Set(String(process.env.BANNED_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean)),
  bannedEmails: new Set(String(process.env.BANNED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  bannedDevices: new Set(String(process.env.BANNED_DEVICES || '').split(',').map((s) => s.trim()).filter(Boolean))
};

function requireAdmin(_req, _res, next) {
  next();
}

app.get('/admin', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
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
  const email = String(req.query.email || '').trim().toLowerCase();
  const isBanned = Boolean(
    (deviceId && dynamicConfig.bannedDevices.has(deviceId)) ||
    (uid && dynamicConfig.bannedUids.has(uid)) ||
    (email && (dynamicConfig.bannedEmails.has(email) || store.getUserByEmail(email)?.banned))
  );

  res.json({
    ok: true,
    isBanned,
    banCaseId: isBanned ? `#ZT-${(uid || deviceId || email).slice(0, 5).toUpperCase()}` : null,
    maintenance: dynamicConfig.maintenance,
    maintenanceEta: dynamicConfig.maintenanceEta,
    latestVersionCode: dynamicConfig.latestVersionCode,
    latestVersionName: dynamicConfig.latestVersionName,
    apkUrl: dynamicConfig.apkUrl,
    forceUpdate: dynamicConfig.forceUpdate,
    license: email ? store.getLicenseInfo(email) : null,
    verifiedBadge: email ? store.getUserBadge(email) : 'red',
    dailyState: email ? store.getUserDailyState(email) : null,
    changelog: [
      'Smart Bangla/English Auto-Support + Live Admin Chat',
      'Real Trading License Gate + Light-Only 3D Interface'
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
  if (b.banEmail) {
    const em = String(b.banEmail).trim().toLowerCase();
    dynamicConfig.bannedEmails.add(em);
    store.setEmailBanned(em, true);
  }
  if (b.unbanEmail) {
    const em = String(b.unbanEmail).trim().toLowerCase();
    dynamicConfig.bannedEmails.delete(em);
    store.setEmailBanned(em, false);
  }
  res.json({ ok: true });
});

// Admin: Users & License Management
app.get('/api/admin/users', requireAdmin, (_req, res) => {
  const list = Array.from(store.users.values()).map((u) => ({
    email: u.email,
    uid: u.uid,
    banned: Boolean(u.banned || dynamicConfig.bannedEmails.has(u.email)),
    licenseActive: store.isLicenseValid(u.email),
    licenseExpiresAt: u.licenseExpiresAt,
    licenseKey: u.licenseKey,
    licenseGrantedBy: u.licenseGrantedBy,
    submittedUid: u.submittedUid,
    minBalance: store.getUserMinBalance(u.email),
    customMinBalance: u.minBalance,
    liveBalance: Number(u.liveBalance || 0),
    demoBalance: u.uid ? botManager.getDemoBalance(u.uid) : 10000,
    tradeFrequency: u.tradeFrequency || 'inherit',
    forcedSignal: u.forcedSignal || 'auto',
    mtgMode: u.mtgMode || 'auto',
    botControl: u.botControl || { mode: 'inherit' },
    verifiedBadge: store.getUserBadge(u.email),
    dailyTradeLimit: store.getUserDailyState(u.email).limit,
    dailyTradeCount: store.getUserDailyState(u.email).count,
    smartStakeRule: store.isSmartStakeRuleEnabled(u.email),
    lastLoginAt: u.lastLoginAt,
    createdAt: u.createdAt
  })).sort((a, b) => (b.lastLoginAt || 0) - (a.lastLoginAt || 0));
  res.json({ ok: true, users: list });
});

app.post('/api/admin/users/license', requireAdmin, (req, res) => {
  const { email, action, durationValue, durationUnit } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const norm = store.normEmail(email);
  let user;
  if (action === 'revoke') {
    user = store.revokeUserLicense(norm);
    if (user?.uid) {
      botManager.stopBot(user.uid, 'Real trading license turned off by admin');
      botManager.emitToUser(user.uid, 'bot:error', { code: 'LICENSE_REQUIRED' });
    }
  } else {
    user = store.grantUserLicense(norm, {
      durationValue: Number(durationValue || 30),
      durationUnit: durationUnit || 'days',
      grantedBy: 'admin'
    });
  }
  if (user?.uid) {
    botManager.emitToUser(user.uid, 'license:updated', store.getLicenseInfo(norm));
  }
  res.json({ ok: true, user, license: store.getLicenseInfo(norm) });
});

app.post('/api/admin/users/ban', requireAdmin, (req, res) => {
  const { email, banned } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const norm = store.normEmail(email);
  if (banned) dynamicConfig.bannedEmails.add(norm);
  else dynamicConfig.bannedEmails.delete(norm);
  const user = store.setEmailBanned(norm, Boolean(banned));
  if (banned && user?.uid) {
    botManager.stopBot(user.uid, 'Account banned by admin');
    botManager.emitToUser(user.uid, 'app:banned', { caseId: `#ZT-${user.uid.slice(0, 5).toUpperCase()}` });
  }
  res.json({ ok: true, user });
});

app.post('/api/admin/users/settings', requireAdmin, (req, res) => {
  const { email, minBalance, botControl, tradeFrequency, forcedSignal, mtgMode } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const user = store.updateUserSettings(email, { minBalance, botControl, tradeFrequency, forcedSignal, mtgMode });
  res.json({ ok: true, user, minBalance: store.getUserMinBalance(email) });
});

app.post('/api/admin/users/clear-data', requireAdmin, async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const u = store.getUserByEmail(email);
  if (u?.uid) {
    await botManager.clearUserAllData(u.uid);
  }
  res.json({ ok: true });
});

app.get('/api/admin/bot-control', requireAdmin, (_req, res) => {
  res.json({ ok: true, control: store.globalBotControl });
});

app.post('/api/admin/bot-control', requireAdmin, (req, res) => {
  const control = store.updateGlobalBotControl(req.body || {});
  res.json({ ok: true, control });
});

app.post('/api/admin/users/bulk-bot-control', requireAdmin, (req, res) => {
  const { botControl } = req.body || {};
  if (!botControl) return res.status(400).json({ ok: false, error: 'BOT_CONTROL_REQUIRED' });
  const updated = store.applyBotControlToAllUsers(botControl);
  res.json({ ok: true, updated });
});

app.post('/api/admin/users/badge', requireAdmin, (req, res) => {
  const { email, badge } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const user = store.setUserBadge(email, badge);
  res.json({ ok: true, verifiedBadge: store.getUserBadge(user.email) });
});

app.post('/api/admin/users/daily-limit', requireAdmin, (req, res) => {
  const { email, limit } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const user = store.setUserDailyLimit(email, limit);
  res.json({ ok: true, dailyState: store.getUserDailyState(user.email) });
});

app.post('/api/admin/users/smart-stake', requireAdmin, (req, res) => {
  const { email, enabled } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'EMAIL_REQUIRED' });
  const user = store.setUserSmartStakeRule(email, enabled);
  res.json({ ok: true, smartStakeRule: store.isSmartStakeRuleEnabled(user.email) });
});

// Admin Telegram Bot Config & Broadcast
app.get('/api/admin/telegram', requireAdmin, (_req, res) => {
  const users = Array.from(store.telegramUsers.values()).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  res.json({
    ok: true,
    adminChatId: store.telegramConfig.adminChatId || '',
    totalUsers: users.length,
    users
  });
});

app.post('/api/admin/telegram/config', requireAdmin, (req, res) => {
  const adminChatId = store.setTelegramAdminChatId(req.body?.adminChatId || '');
  res.json({ ok: true, adminChatId });
});

app.post('/api/admin/telegram/broadcast', requireAdmin, async (req, res) => {
  const message = String(req.body?.message || '').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'MESSAGE_REQUIRED' });
  const result = await telegramBot.broadcastToAll(message);
  res.json({ ok: true, ...result });
});

app.get('/api/admin/licenses', requireAdmin, (_req, res) => {
  const list = Array.from(store.licenseKeys.values()).sort((a, b) => b.createdAt - a.createdAt);
  res.json({ ok: true, keys: list });
});

app.post('/api/admin/licenses/create', requireAdmin, (req, res) => {
  const { durationValue, durationUnit, assignedEmail } = req.body || {};
  const rec = store.createLicenseKey({ durationValue, durationUnit, assignedEmail });
  res.json({ ok: true, key: rec });
});

app.post('/api/admin/licenses/revoke', requireAdmin, (req, res) => {
  const { key } = req.body || {};
  const rec = store.revokeLicenseKey(key);
  if (!rec) return res.status(404).json({ ok: false, error: 'KEY_NOT_FOUND' });
  if (rec.claimedByEmail) {
    const u = store.getUserByEmail(rec.claimedByEmail);
    if (u?.uid) {
      botManager.stopBot(u.uid, 'License key revoked by admin');
      botManager.emitToUser(u.uid, 'license:updated', store.getLicenseInfo(rec.claimedByEmail));
    }
  }
  res.json({ ok: true, key: rec });
});

app.get('/api/admin/uid-requests', requireAdmin, (_req, res) => {
  res.json({ ok: true, requests: store.uidRequests });
});

app.post('/api/admin/uid-requests/resolve', requireAdmin, (req, res) => {
  const { id, approve, durationValue = 30, durationUnit = 'days' } = req.body || {};
  const out = store.resolveUidRequest(id, Boolean(approve), { durationValue, durationUnit });
  if (!out) return res.status(404).json({ ok: false, error: 'REQUEST_NOT_FOUND' });
  const { item, user } = out;
  const thread = store.getOrCreateThread(item.email, item.uid);
  const replyText = approve
    ? (thread.lang === 'bn'
      ? `অভিনন্দন! আপনার UID (${item.submittedUid}) অ্যাপ্রুভ করা হয়েছে। রিয়েল ট্রেডিং এখন আনলক হয়ে গেছে!`
      : `Congratulations! Your UID (${item.submittedUid}) has been approved. Real Trading is now unlocked!`)
    : (thread.lang === 'bn'
      ? `দুঃখিত, আপনার UID (${item.submittedUid}) যাচাই করা যায়নি। অনুগ্রহ করে সঠিক ডিপোজিট ও UID নিশ্চিত করে আবার পাঠান।`
      : `Sorry, your UID (${item.submittedUid}) could not be verified. Please check your deposit and try again.`);
  const { msg } = store.addAdminReply(item.email, replyText);
  const targetUid = user?.uid || item.uid;
  if (targetUid) {
    botManager.emitToUser(targetUid, 'support:message', msg);
    botManager.emitToUser(targetUid, 'license:updated', store.getLicenseInfo(item.email));
  }
  res.json({ ok: true, request: item, license: store.getLicenseInfo(item.email) });
});

// User License Claim endpoint
app.post('/api/license/claim', rateLimit(20), checkAppHeader, requireAuth, (req, res) => {
  const key = String(req.body?.key || '').trim();
  if (!key) return res.status(400).json({ ok: false, error: 'LICENSE_KEY_REQUIRED' });
  const result = store.claimLicenseKey(req.user.email, key);
  if (!result.ok) return res.status(400).json(result);
  res.json({ ok: true, license: result.license });
});

// User Live Support endpoints (with Bangla/English Auto-Bot + Live Admin Chat)
app.get('/api/support/messages', rateLimit(60), checkAppHeader, requireAuth, (req, res) => {
  const thread = store.getOrCreateThread(req.user.email, req.user.uid);
  res.json({
    ok: true,
    lang: thread.lang || 'bn',
    liveAdmin: Boolean(thread.liveAdmin),
    awaitingUid: Boolean(thread.awaitingUid),
    messages: thread.messages
  });
});

app.post('/api/support/lang', rateLimit(30), checkAppHeader, requireAuth, (req, res) => {
  const lang = req.body?.lang === 'en' ? 'en' : 'bn';
  const thread = store.getOrCreateThread(req.user.email, req.user.uid);
  thread.lang = lang;
  store.save();
  res.json({ ok: true, lang });
});

app.post('/api/support/send', rateLimit(40), checkAppHeader, requireAuth, (req, res) => {
  const text = String(req.body?.text || '').trim();
  const lang = req.body?.lang === 'en' ? 'en' : (req.body?.lang === 'bn' ? 'bn' : undefined);
  const action = req.body?.action ? String(req.body.action) : undefined;
  if (!text && !action) return res.status(400).json({ ok: false, error: 'MESSAGE_REQUIRED' });

  const out = store.handleSupportMessage({
    email: req.user.email,
    uid: req.user.uid,
    text: text || action,
    lang,
    action
  });

  if (text) {
    telegramBot.notifyAdminAppSupport({
      email: req.user.email,
      uid: req.user.uid,
      text,
      isLiveAdmin: Boolean(out.thread?.liveAdmin)
    });
  }
  res.json({
    ok: true,
    message: out.userMsg,
    botMessage: out.botMsg,
    liveAdmin: Boolean(out.thread.liveAdmin),
    awaitingUid: Boolean(out.thread.awaitingUid)
  });
});

// Admin Live Support endpoints (keyed by email)
app.get('/api/admin/support/threads', requireAdmin, (_req, res) => {
  const list = Array.from(store.supportThreads.values()).map((t) => ({
    email: t.email,
    uid: t.uid,
    lang: t.lang || 'bn',
    liveAdmin: Boolean(t.liveAdmin),
    lastMessage: t.messages.length ? t.messages[t.messages.length - 1].text : '',
    updatedAt: t.messages.length ? t.messages[t.messages.length - 1].ts : 0
  })).sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ ok: true, threads: list });
});

app.get('/api/admin/support/messages/:email', requireAdmin, (req, res) => {
  const email = decodeURIComponent(req.params.email || '');
  const thread = store.supportThreads.get(store.normEmail(email));
  res.json({ ok: true, messages: thread ? thread.messages : [], thread });
});

app.post('/api/admin/support/reply', requireAdmin, (req, res) => {
  const { email, uid, text } = req.body || {};
  const targetEmail = email || store.getUserByUid(uid)?.email;
  if (!targetEmail || !text) return res.status(400).json({ ok: false, error: 'EMAIL_AND_TEXT_REQUIRED' });

  const { msg, thread } = store.addAdminReply(targetEmail, text);
  const targetUid = uid || thread.uid || store.getUserByEmail(targetEmail)?.uid;
  if (targetUid) {
    botManager.emitToUser(targetUid, 'support:message', msg);
  }
  res.json({ ok: true, message: msg });
});

// 1. Connect account via Email & Password (+ optional 2FA OTP) -> returns Per-User JWT + Real & Demo Balances
app.post('/api/auth/connect', rateLimit(20), checkAppHeader, async (req, res) => {
  try {
    const { email, password, deviceId, otpCode } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'EMAIL_AND_PASSWORD_REQUIRED' });
    }

    const cleanEmail = store.normEmail(email);
    if (dynamicConfig.bannedEmails.has(cleanEmail) || store.getUserByEmail(cleanEmail)?.banned) {
      return res.status(403).json({
        ok: false,
        error: 'APP_BANNED',
        caseId: `#ZT-${cleanEmail.slice(0, 5).toUpperCase()}`
      });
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

    store.upsertUser({ email: authData.email, uid: authData.uid, deviceId });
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
    store.updateUserLiveBalance(authData.email, realBal + bonusBal);

    return res.json({
      ok: true,
      token: appToken,
      license: store.getLicenseInfo(authData.email),
      verifiedBadge: store.getUserBadge(authData.email),
      dailyState: store.getUserDailyState(authData.email),
      minStartBalance: store.getUserMinBalance(authData.email),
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

    if (accountType === 'demo') {
      return res.status(403).json({ ok: false, error: 'DEMO_MODE_DISABLED' });
    }
    const mode = 'live';

    if (!store.isLicenseValid(req.user.email)) {
      return res.status(403).json({ ok: false, error: 'LICENSE_REQUIRED' });
    }

    const dailyState = store.getUserDailyState(req.user.email);
    if (dailyState.limit > 0 && dailyState.count >= dailyState.limit) {
      return res.status(400).json({ ok: false, error: `Daily trade limit reached (${dailyState.count}/${dailyState.limit})` });
    }

    const minStartBalance = store.getUserMinBalance(req.user.email);

    // Pre-check Real balance before starting bot
    const idToken = await botManager.ensureValidIdToken(req.user.uid);
    const profile = await broker.getUserProfile(req.user.uid, idToken);
    const liveBal = Number(profile.realBalance ?? profile.balance ?? 0) + Number(profile.bonusBalance ?? 0);
    if (liveBal < minStartBalance) {
      return res.status(400).json({ ok: false, error: `Minimum $${minStartBalance} balance required to start bot` });
    }
    if (liveBal < tradeAmount) {
      return res.status(400).json({ ok: false, error: 'INSUFFICIENT_LIVE_BALANCE' });
    }

    const markets = await broker.getActiveMarkets();
    const matched = markets.find((m) => m.id === marketId || m.name === marketId);

    const status = botManager.startBot(req.user.uid, {
      marketId: matched ? matched.id : marketId,
      marketName: matched ? matched.name : String(marketName || marketId).replace(/\s*\(OTC\)\s*$/i, ''),
      amount: tradeAmount,
      durationMinutes: Number(durationMinutes) || 1,
      payoutRate: matched ? (matched.payoutRate || 1.85) : 1.85,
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
  const u = store.getUserByEmail(req.user.email) || store.getUserByUid(req.user.uid);
  const clearedAt = Number(u?.clearedAt || 0);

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

  if (clearedAt > 0 && Array.isArray(data.trades)) {
    const filtered = data.trades.filter((t) => Number(t.created_at || 0) > clearedAt);
    const wins = filtered.filter((t) => String(t.result || '').toUpperCase() === 'WIN').length;
    const losses = filtered.filter((t) => String(t.result || '').toUpperCase() === 'LOSS').length;
    const netProfit = Number(filtered.reduce((acc, t) => acc + Number(t.profit || 0), 0).toFixed(2));
    return res.json({
      ok: true,
      stats: {
        uid: req.user.uid,
        demo_balance: data.stats?.demo_balance ?? botManager.getDemoBalance(req.user.uid),
        total_trades: filtered.length,
        wins,
        losses,
        net_profit: netProfit
      },
      trades: filtered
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
      store.updateUserLiveBalance(req.user.email, liveBalance);
    } catch (_) {}

    res.json({
      ok: true,
      liveBalance,
      demoBalance: botManager.getDemoBalance(req.user.uid),
      license: store.getLicenseInfo(req.user.email),
      verifiedBadge: store.getUserBadge(req.user.email),
      dailyState: store.getUserDailyState(req.user.email),
      minStartBalance: store.getUserMinBalance(req.user.email),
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
  telegramBot.setVersionResolver(() => dynamicConfig.latestVersionName);
  telegramBot.start();
});
