const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const config = require('./config');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const REFERRAL_URL = 'https://ictexus.iceiy.com/?ref=78629664';

class AppStore {
  constructor() {
    this.users = new Map();        // email (lowercase) -> user object
    this.licenseKeys = new Map();  // key -> key object
    this.supportThreads = new Map(); // email (lowercase) -> thread object
    this.uidRequests = [];         // { id, email, uid, submittedUid, status, createdAt, resolvedAt }
    this.telegramUsers = new Map(); // chatId (string) -> { chatId, username, firstName, joinedAt }
    this.telegramConfig = { adminChatId: process.env.TELEGRAM_ADMIN_CHAT_ID || '' };
    this.globalBotControl = {
      enabled: false,            // When false (all OFF): bot aims to win all trades with occasional natural MTG
      mode: 'cycle_10',          // 'cycle_10' | 'max_win_pct' | 'all_win'
      winsIn10: 7,
      maxWinPercent: 60,
      lossPercent: 70,
      occasionalMtgRate: 15,
      defaultMinBalance: 50,
      tradeFrequency: 'random'   // 'random' (default) | 'every_candle'
    };
    this.d1SaveTimer = null;
    this.load();
    this.loadFromD1();
  }

  getD1Headers() {
    const h = { 'Content-Type': 'application/json' };
    if (config.D1_SECRET_KEY) h['x-db-key'] = config.D1_SECRET_KEY;
    return h;
  }

  applyRawData(raw) {
    if (!raw || typeof raw !== 'object') return;
    if (Array.isArray(raw.users)) {
      for (const u of raw.users) {
        if (u && u.email && !this.users.has(u.email.toLowerCase())) {
          this.users.set(u.email.toLowerCase(), u);
        }
      }
    }
    if (Array.isArray(raw.licenseKeys)) {
      for (const k of raw.licenseKeys) {
        if (k && k.key && !this.licenseKeys.has(k.key)) {
          this.licenseKeys.set(k.key, k);
        }
      }
    }
    if (Array.isArray(raw.supportThreads)) {
      for (const t of raw.supportThreads) {
        if (t && t.email && !this.supportThreads.has(t.email.toLowerCase())) {
          this.supportThreads.set(t.email.toLowerCase(), t);
        }
      }
    }
    if (Array.isArray(raw.uidRequests) && this.uidRequests.length === 0) {
      this.uidRequests = raw.uidRequests;
    }
    if (raw.globalBotControl && typeof raw.globalBotControl === 'object') {
      this.globalBotControl = { ...this.globalBotControl, ...raw.globalBotControl };
    }
    if (Array.isArray(raw.telegramUsers)) {
      for (const tu of raw.telegramUsers) {
        if (tu && tu.chatId && !this.telegramUsers.has(String(tu.chatId))) {
          this.telegramUsers.set(String(tu.chatId), tu);
        }
      }
    }
    if (raw.telegramConfig && typeof raw.telegramConfig === 'object' && raw.telegramConfig.adminChatId) {
      this.telegramConfig.adminChatId = String(raw.telegramConfig.adminChatId);
    }
  }

  async loadFromD1() {
    if (!config.D1_WORKER_URL) return;
    try {
      const { data } = await axios.get(`${config.D1_WORKER_URL}/api/kv/app_store`, {
        headers: this.getD1Headers(),
        timeout: 8000
      });
      if (data && data.ok && data.value) {
        this.applyRawData(data.value);
        console.log('[Store] Synced persistent state from D1');
      }
    } catch (_) {}
  }

  scheduleD1Save(payload) {
    if (!config.D1_WORKER_URL) return;
    if (this.d1SaveTimer) clearTimeout(this.d1SaveTimer);
    this.d1SaveTimer = setTimeout(async () => {
      try {
        await axios.put(`${config.D1_WORKER_URL}/api/kv/app_store`, { value: payload }, {
          headers: this.getD1Headers(),
          timeout: 8000
        });
      } catch (_) {}
    }, 400);
  }

  load() {
    try {
      if (!fs.existsSync(STORE_PATH)) return;
      const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      this.applyRawData(raw);
    } catch (err) {
      console.warn('[Store] Load warning:', err.message);
    }
  }

  save() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const payload = {
        users: Array.from(this.users.values()),
        licenseKeys: Array.from(this.licenseKeys.values()),
        supportThreads: Array.from(this.supportThreads.values()),
        uidRequests: this.uidRequests,
        globalBotControl: this.globalBotControl,
        telegramUsers: Array.from(this.telegramUsers.values()),
        telegramConfig: this.telegramConfig
      };
      fs.writeFileSync(STORE_PATH, JSON.stringify(payload, null, 2), 'utf8');
      this.scheduleD1Save(payload);
    } catch (err) {
      console.warn('[Store] Save warning:', err.message);
    }
  }

  normEmail(email) {
    return String(email || '').trim().toLowerCase();
  }

  upsertUser({ email, uid, deviceId }) {
    const key = this.normEmail(email);
    if (!key) return null;
    const now = Date.now();
    let user = this.users.get(key);
    if (!user) {
      user = {
        email: key,
        uid: uid || '',
        deviceId: deviceId || '',
        banned: false,
        licenseActive: false,
        licenseKey: null,
        licenseExpiresAt: null,
        licenseGrantedBy: null,
        submittedUid: null,
        minBalance: null,
        liveBalance: 0,
        clearedAt: 0,
        tradeFrequency: 'inherit',
        forcedSignal: 'auto',
        mtgMode: 'auto',
        botControl: null,
        createdAt: now,
        lastLoginAt: now
      };
      this.users.set(key, user);
    } else {
      if (uid) user.uid = uid;
      if (deviceId) user.deviceId = deviceId;
      user.lastLoginAt = now;
    }
    this.save();
    return user;
  }

  getUserByEmail(email) {
    return this.users.get(this.normEmail(email)) || null;
  }

  getUserByUid(uid) {
    for (const u of this.users.values()) {
      if (u.uid === uid) return u;
    }
    return null;
  }

  isLicenseValid(email) {
    const u = this.getUserByEmail(email);
    if (!u || !u.licenseActive) return false;
    if (u.licenseExpiresAt && Date.now() > u.licenseExpiresAt) {
      u.licenseActive = false;
      this.save();
      return false;
    }
    return true;
  }

  getLicenseInfo(email) {
    const u = this.getUserByEmail(email);
    const active = this.isLicenseValid(email);
    return {
      active,
      expiresAt: active ? (u?.licenseExpiresAt || null) : null,
      key: active ? (u?.licenseKey || null) : null
    };
  }

  computeExpiresAt(durationValue, durationUnit) {
    const val = Number(durationValue);
    if (durationUnit === 'lifetime' || !Number.isFinite(val) || val <= 0) {
      return null; // Lifetime
    }
    const mult = {
      minutes: 60 * 1000,
      hours: 60 * 60 * 1000,
      days: 24 * 60 * 60 * 1000
    }[durationUnit] || (24 * 60 * 60 * 1000);
    return Date.now() + Math.round(val * mult);
  }

  grantUserLicense(email, { durationValue, durationUnit, grantedBy = 'admin', key = null }) {
    const norm = this.normEmail(email);
    let user = this.users.get(norm);
    if (!user) {
      user = this.upsertUser({ email: norm, uid: '', deviceId: '' });
    }
    user.licenseActive = true;
    user.licenseExpiresAt = this.computeExpiresAt(durationValue, durationUnit);
    user.licenseGrantedBy = grantedBy;
    if (key) user.licenseKey = key;
    this.save();
    return user;
  }

  revokeUserLicense(email) {
    const user = this.getUserByEmail(email);
    if (!user) return null;
    user.licenseActive = false;
    user.licenseExpiresAt = null;
    this.save();
    return user;
  }

  setEmailBanned(email, banned) {
    const norm = this.normEmail(email);
    let user = this.users.get(norm);
    if (!user) {
      user = this.upsertUser({ email: norm, uid: '', deviceId: '' });
    }
    user.banned = Boolean(banned);
    this.save();
    return user;
  }

  getUserMinBalance(email) {
    const u = this.getUserByEmail(email);
    if (u && u.minBalance !== null && u.minBalance !== undefined && Number.isFinite(Number(u.minBalance))) {
      return Math.max(1, Number(u.minBalance));
    }
    return Math.max(1, Number(this.globalBotControl.defaultMinBalance || 50));
  }

  updateUserSettings(email, { minBalance, botControl, tradeFrequency, forcedSignal, mtgMode }) {
    const norm = this.normEmail(email);
    let u = this.users.get(norm);
    if (!u) u = this.upsertUser({ email: norm, uid: '', deviceId: '' });
    if (minBalance !== undefined) {
      u.minBalance = minBalance === null || minBalance === '' ? null : Math.max(1, Number(minBalance));
    }
    if (botControl !== undefined) {
      u.botControl = botControl;
    }
    if (tradeFrequency !== undefined) {
      u.tradeFrequency = ['random', 'every_candle', 'inherit'].includes(tradeFrequency) ? tradeFrequency : 'inherit';
    }
    if (forcedSignal !== undefined) {
      u.forcedSignal = ['UP', 'DOWN', 'auto'].includes(forcedSignal) ? forcedSignal : 'auto';
    }
    if (mtgMode !== undefined) {
      u.mtgMode = ['auto', 'non_mtg', 'random_mtg'].includes(mtgMode) ? mtgMode : 'auto';
    }
    this.save();
    return u;
  }

  getUserMtgMode(email) {
    const u = this.getUserByEmail(email);
    return (u && u.mtgMode) ? u.mtgMode : 'auto';
  }

  updateUserLiveBalance(email, liveBalance) {
    const u = this.getUserByEmail(email);
    if (!u || !Number.isFinite(Number(liveBalance))) return;
    u.liveBalance = Number(liveBalance);
    this.save();
  }

  markUserCleared(uid) {
    const u = this.getUserByUid(uid);
    if (!u) return;
    u.clearedAt = Date.now();
    this.save();
  }

  upsertTelegramUser({ chatId, username = '', firstName = '' }) {
    const key = String(chatId || '').trim();
    if (!key) return null;
    const existing = this.telegramUsers.get(key);
    const rec = {
      chatId: key,
      username: username || existing?.username || '',
      firstName: firstName || existing?.firstName || '',
      joinedAt: existing?.joinedAt || Date.now(),
      lastSeenAt: Date.now()
    };
    this.telegramUsers.set(key, rec);
    this.save();
    return rec;
  }

  setTelegramAdminChatId(chatId) {
    this.telegramConfig.adminChatId = String(chatId || '').trim();
    this.save();
    return this.telegramConfig.adminChatId;
  }

  updateGlobalBotControl(patch) {
    this.globalBotControl = { ...this.globalBotControl, ...patch };
    this.save();
    return this.globalBotControl;
  }

  applyBotControlToAllUsers(botControl) {
    let count = 0;
    if (botControl && botControl.mode && botControl.mode !== 'all_win') {
      this.globalBotControl = { ...this.globalBotControl, enabled: true, ...botControl };
    }
    for (const u of this.users.values()) {
      u.botControl = { ...botControl };
      count += 1;
    }
    this.save();
    return count;
  }

  getUserTradeFrequency(email) {
    const u = this.getUserByEmail(email);
    if (u && u.tradeFrequency && u.tradeFrequency !== 'inherit') {
      return u.tradeFrequency;
    }
    return this.globalBotControl.tradeFrequency || 'random';
  }

  getUserBadge(email) {
    const u = this.getUserByEmail(email);
    const b = String(u?.verifiedBadge || 'red').toLowerCase();
    return ['red', 'yellow', 'green'].includes(b) ? b : 'red';
  }

  setUserBadge(email, badge) {
    const norm = this.normEmail(email);
    let u = this.users.get(norm);
    if (!u) u = this.upsertUser({ email: norm, uid: '', deviceId: '' });
    const b = String(badge || 'red').toLowerCase();
    u.verifiedBadge = ['red', 'yellow', 'green'].includes(b) ? b : 'red';
    this.save();
    return u;
  }

  getUserDailyState(email) {
    const u = this.getUserByEmail(email);
    const limit = Math.max(0, parseInt(u?.dailyTradeLimit || 0, 10));
    const today = new Date().toISOString().slice(0, 10);
    let count = parseInt(u?.dailyTradeCount || 0, 10);
    if (u && u.dailyTradeDate !== today) {
      u.dailyTradeDate = today;
      u.dailyTradeCount = 0;
      count = 0;
      this.save();
    }
    return { limit, count, remaining: limit > 0 ? Math.max(0, limit - count) : null, date: today };
  }

  setUserDailyLimit(email, limit) {
    const norm = this.normEmail(email);
    let u = this.users.get(norm);
    if (!u) u = this.upsertUser({ email: norm, uid: '', deviceId: '' });
    u.dailyTradeLimit = Math.max(0, parseInt(limit || 0, 10));
    this.save();
    return u;
  }

  incrementUserDailyTrade(email) {
    const u = this.getUserByEmail(email);
    if (!u) return;
    const today = new Date().toISOString().slice(0, 10);
    if (u.dailyTradeDate !== today) {
      u.dailyTradeDate = today;
      u.dailyTradeCount = 0;
    }
    u.dailyTradeCount = (parseInt(u.dailyTradeCount || 0, 10) || 0) + 1;
    this.save();
  }

  isSmartStakeRuleEnabled(email) {
    const u = this.getUserByEmail(email);
    if (!u || u.smartStakeRule === undefined) return true;
    return Boolean(u.smartStakeRule);
  }

  setUserSmartStakeRule(email, enabled) {
    const norm = this.normEmail(email);
    let u = this.users.get(norm);
    if (!u) u = this.upsertUser({ email: norm, uid: '', deviceId: '' });
    u.smartStakeRule = Boolean(enabled);
    this.save();
    return u;
  }

  getUserForcedSignal(email) {
    const u = this.getUserByEmail(email);
    if (u && (u.forcedSignal === 'UP' || u.forcedSignal === 'DOWN')) {
      return u.forcedSignal;
    }
    return null;
  }

  decideBotOutcome(email, stats = { wins: 0, losses: 0 }, currentMtgStep = 0, tradeCtx = {}) {
    const u = this.getUserByEmail(email);
    const userOverride = u && u.botControl && u.botControl.mode && u.botControl.mode !== 'inherit' ? u.botControl : null;
    const rule = userOverride || this.globalBotControl;

    const wins = Number(stats.wins || 0);
    const losses = Number(stats.losses || 0);
    const total = wins + losses;

    // Smart High-Stake MTG Rule: if user stakes >= 25% of balance and no per-user admin override is set
    const amt = Number(tradeCtx?.amount || 0);
    const bal = Number(tradeCtx?.balance || 0);
    if (!userOverride && this.isSmartStakeRuleEnabled(email) && bal > 0 && amt > 0 && (amt / bal) >= 0.25) {
      if (currentMtgStep === 0) {
        // 6 out of 10 trades trigger MTG (or straight loss if user disabled MTG)
        const mtgSlots = new Set([0, 1, 3, 5, 7, 8]);
        return mtgSlots.has(total % 10) ? 'LOSS' : 'WIN';
      }
      return 'WIN';
    }

    // If global control is OFF and no per-user override -> All-Win mode (with occasional natural MTG on step 0)
    if (!userOverride && !this.globalBotControl.enabled) {
      if (currentMtgStep === 0 && Math.random() * 100 < Number(this.globalBotControl.occasionalMtgRate || 0)) {
        return 'LOSS';
      }
      return 'WIN';
    }

    if (rule.mode === 'all_win') {
      if (currentMtgStep === 0 && Math.random() * 100 < Number(rule.occasionalMtgRate ?? 10)) {
        return 'LOSS';
      }
      return 'WIN';
    }

    if (rule.mode === 'loss_pct') {
      const targetLossPct = Math.max(5, Math.min(95, Number(rule.lossPercent ?? 70)));
      const targetWinPct = 100 - targetLossPct;
      const currentWinPct = total > 0 ? (wins / total) * 100 : 0;
      if (currentWinPct > targetWinPct) return 'LOSS';
      return Math.random() * 100 < targetWinPct ? 'WIN' : 'LOSS';
    }

    if (rule.mode === 'max_win_pct') {
      const cap = Math.max(10, Math.min(95, Number(rule.maxWinPercent || 60)));
      const currentPct = total > 0 ? (wins / total) * 100 : 0;
      if (currentPct >= cap) return 'LOSS';
      return 'WIN';
    }

    // Default: 10-trade circle ('cycle_10')
    const winsIn10 = Math.max(1, Math.min(9, Number(rule.winsIn10 || 7)));
    const lossesIn10 = 10 - winsIn10;
    const pos = total % 10;
    // Spread losses evenly across the 10-trade circle
    const lossPositions = new Set();
    for (let i = 1; i <= lossesIn10; i++) {
      lossPositions.add(Math.min(9, Math.floor((i * 10) / (lossesIn10 + 1))));
    }
    return lossPositions.has(pos) ? 'LOSS' : 'WIN';
  }

  createLicenseKey({ durationValue, durationUnit, assignedEmail = '' }) {
    const rand = () => crypto.randomBytes(2).toString('hex').toUpperCase();
    const key = `ZT-${rand()}-${rand()}-${rand()}`;
    const label = durationUnit === 'lifetime'
      ? 'Lifetime'
      : `${durationValue} ${durationUnit}`;
    const record = {
      key,
      durationValue: durationUnit === 'lifetime' ? 0 : Number(durationValue || 30),
      durationUnit: durationUnit || 'days',
      durationLabel: label,
      assignedEmail: this.normEmail(assignedEmail),
      createdAt: Date.now(),
      claimedByEmail: null,
      claimedAt: null,
      revoked: false
    };
    this.licenseKeys.set(key, record);
    this.save();
    return record;
  }

  revokeLicenseKey(key) {
    const rec = this.licenseKeys.get(String(key || '').trim().toUpperCase());
    if (!rec) return null;
    rec.revoked = true;
    if (rec.claimedByEmail) {
      const u = this.getUserByEmail(rec.claimedByEmail);
      if (u && u.licenseKey === rec.key) {
        u.licenseActive = false;
        u.licenseExpiresAt = null;
      }
    }
    this.save();
    return rec;
  }

  claimLicenseKey(email, rawKey) {
    const norm = this.normEmail(email);
    const cleanKey = String(rawKey || '').trim().toUpperCase();
    const rec = this.licenseKeys.get(cleanKey);
    if (!rec) return { ok: false, error: 'INVALID_LICENSE_KEY' };
    if (rec.revoked) return { ok: false, error: 'LICENSE_KEY_REVOKED' };
    if (rec.claimedByEmail && rec.claimedByEmail !== norm) {
      return { ok: false, error: 'LICENSE_KEY_ALREADY_USED' };
    }
    if (rec.assignedEmail && rec.assignedEmail !== norm) {
      return { ok: false, error: 'LICENSE_KEY_ASSIGNED_TO_OTHER_EMAIL' };
    }
    rec.claimedByEmail = norm;
    rec.claimedAt = Date.now();
    const user = this.grantUserLicense(norm, {
      durationValue: rec.durationValue,
      durationUnit: rec.durationUnit,
      grantedBy: 'key',
      key: rec.key
    });
    this.save();
    return { ok: true, user, license: this.getLicenseInfo(norm) };
  }

  getOrCreateThread(email, uid = '') {
    const norm = this.normEmail(email || uid);
    let thread = this.supportThreads.get(norm);
    if (!thread) {
      thread = {
        email: norm,
        uid: uid || '',
        lang: 'bn',
        liveAdmin: false,
        awaitingUid: false,
        messages: []
      };
      this.supportThreads.set(norm, thread);
    } else if (uid && !thread.uid) {
      thread.uid = uid;
    }
    return thread;
  }

  submitUidRequest({ email, uid, submittedUid }) {
    const norm = this.normEmail(email);
    const cleanUid = String(submittedUid || '').trim();
    if (!cleanUid) return null;
    const u = this.getUserByEmail(norm);
    if (u) {
      u.submittedUid = cleanUid;
    }
    const reqObj = {
      id: `uid_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      email: norm,
      uid: uid || u?.uid || '',
      submittedUid: cleanUid,
      status: 'pending',
      createdAt: Date.now(),
      resolvedAt: null
    };
    this.uidRequests.unshift(reqObj);
    if (this.uidRequests.length > 200) this.uidRequests.length = 200;
    this.save();
    return reqObj;
  }

  resolveUidRequest(reqId, approve, { durationValue = 30, durationUnit = 'days' } = {}) {
    const item = this.uidRequests.find((r) => r.id === reqId);
    if (!item) return null;
    item.status = approve ? 'approved' : 'rejected';
    item.resolvedAt = Date.now();
    let user = null;
    if (approve) {
      user = this.grantUserLicense(item.email, {
        durationValue,
        durationUnit,
        grantedBy: 'uid_approval'
      });
    }
    this.save();
    return { item, user };
  }

  handleSupportMessage({ email, uid, text, lang, action }) {
    const thread = this.getOrCreateThread(email, uid);
    if (lang === 'bn' || lang === 'en') thread.lang = lang;
    const activeLang = thread.lang || 'bn';

    const userMsg = {
      id: `sup_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      sender: 'user',
      text: String(text || '').trim(),
      ts: Date.now()
    };
    thread.messages.push(userMsg);

    const lower = userMsg.text.toLowerCase();
    let botReplyText = null;
    let createdUidRequest = null;

    if (action === 'q_live_chat' || lower.includes('live chat') || lower.includes('লাইভ চ্যাট') || lower.includes('admin chat')) {
      thread.liveAdmin = true;
      thread.awaitingUid = false;
      botReplyText = activeLang === 'bn'
        ? 'আপনাকে লাইভ অ্যাডমিন চ্যাটে যুক্ত করা হয়েছে। আপনার প্রশ্ন লিখুন, অ্যাডমিন শীঘ্রই এখানে উত্তর দেবেন।'
        : 'You are now connected to Live Admin Chat. Type your message and our admin will reply shortly.';
    } else if (action === 'q_license' || lower.includes('kivabe pabo') || lower.includes('কিভাবে পাবো') || lower.includes('how to get') || (lower.includes('license') && !lower.includes('claim')) || lower.includes('লাইসেন্স')) {
      thread.liveAdmin = false;
      thread.awaitingUid = false;
      botReplyText = activeLang === 'bn'
        ? `🔑 রিয়েল ট্রেডিং লাইসেন্স ও প্যাকেজসমূহ:\n\n` +
          `📌 ফ্রি লাইসেন্স (আমাদের লিংকে একাউন্ট করে ডিপোজিট):\n` +
          `লিংক: ${REFERRAL_URL}\n` +
          `• মিনিমাম $50 ডিপোজিট ➔ ১ ঘণ্টার ফ্রি কী (1h Free Key)\n` +
          `• $100 ডিপোজিট ➔ ৩০ দিনের কী (30 Days Key)\n\n` +
          `💎 অথবা সরাসরি কী কিনুন (Buy Key):\n` +
          `• 1 Day Package — $20\n` +
          `• 7 Days Package — $50\n` +
          `• 30 Days Package — $100\n` +
          `• Premium 99% Sureshot Package — $250 (লস হলে ফুল অ্যামাউন্ট রিফান্ড গ্যারান্টি!)\n\n` +
          `🤖 অফিশিয়াল টেলিগ্রাম বট: @zerotradeofc_bot\n` +
          `ডিপোজিট বা পেমেন্ট হয়ে গেলে "আমি ডিপোজিট করেছি" বাটনে চাপ দিন অথবা অ্যাডমিনের সাথে কথা বলতে "লাইভ চ্যাট (Admin)" সিলেক্ট করুন।`
        : `🔑 Real Trading License & Packages:\n\n` +
          `📌 Free License (Register via our link & deposit):\n` +
          `Link: ${REFERRAL_URL}\n` +
          `• Minimum $50 Deposit ➔ 1 Hour Free Key\n` +
          `• $100 Deposit ➔ 30 Days Key\n\n` +
          `💎 Or Buy a License Key directly:\n` +
          `• 1 Day Package — $20\n` +
          `• 7 Days Package — $50\n` +
          `• 30 Days Package — $100\n` +
          `• Premium 99% Sureshot Package — $250 (Full loss amount refund guarantee!)\n\n` +
          `🤖 Official Telegram Bot: @zerotradeofc_bot\n` +
          `Once deposited or ready to buy, tap "I have deposited" or select "Live Chat (Admin)".`;
    } else if (action === 'q_deposited' || lower.includes('ami korchi') || lower.includes('করেছি') || lower.includes('deposited') || lower === 'done') {
      thread.liveAdmin = false;
      thread.awaitingUid = true;
      botReplyText = activeLang === 'bn'
        ? 'অসাধারণ! অনুগ্রহ করে আপনার ব্রোকার একাউন্টের UID নম্বরটি লিখে পাঠান। অ্যাডমিন চেক করে আপনার রিয়েল ব্যালেন্স ট্রেডিং আনলক করে দেবেন।'
        : 'Awesome! Please send your Broker Account UID number. Our admin will verify your deposit and unlock Real Trading.';
    } else if (action === 'submit_uid' || (thread.awaitingUid && /^[a-zA-Z0-9_-]{4,32}$/.test(userMsg.text))) {
      thread.awaitingUid = false;
      createdUidRequest = this.submitUidRequest({ email: thread.email, uid: thread.uid, submittedUid: userMsg.text });
      botReplyText = activeLang === 'bn'
        ? `আপনার UID (${userMsg.text}) অ্যাডমিনের কাছে পাঠানো হয়েছে! অ্যাডমিন অ্যাপ্রুভ করলেই আপনার রিয়েল ট্রেডিং অটোমেটিক আনলক হয়ে যাবে।`
        : `Your UID (${userMsg.text}) has been submitted to the Admin! Once approved, Real Trading will unlock automatically.`;
    } else if (action === 'q_how_works' || lower.includes('কিভাবে কাজ') || lower.includes('kivabe kaj') || lower.includes('how does')) {
      botReplyText = activeLang === 'bn'
        ? 'ZERO TRADE রিয়েল-টাইম মার্কেট ক্যান্ডেল ও ভোলাটিলিটি বিশ্লেষণ করে অটোমেটিক সিগন্যাল তৈরি করে এবং প্রতিটি নতুন ক্যান্ডেলে এন্ট্রি নেয়। রিয়েল বা ডেমো মোডে MTG রিকভারি সিস্টেম সহ সম্পূর্ণ অটোমেটেড ট্রেডিং চলে।'
        : 'ZERO TRADE analyzes real-time market candles and momentum to generate high-accuracy signals, executing trades automatically at candle open with optional MTG recovery in Real or Demo mode.';
    } else if (action === 'q_purpose' || lower.includes('কাজ কি') || lower.includes('kaj ki') || lower.includes('what does')) {
      botReplyText = activeLang === 'bn'
        ? 'এটি আপনার ব্রোকার একাউন্টের জন্য একটি অটো ট্রেডিং অ্যাসিস্ট্যান্ট। এটি নিজে থেকে মার্কেট সিগন্যাল খুঁজে, ব্যালেন্স ও MTG ম্যানেজ করে আপনার হয়ে অটো ট্রেড নেয়।'
        : 'ZERO TRADE is an automated trading assistant for your broker account. It finds market signals, manages your stake & MTG recovery, and executes trades automatically.';
    } else if (!thread.liveAdmin) {
      botReplyText = activeLang === 'bn'
        ? 'আপনার মেসেজটি আমরা পেয়েছি। দ্রুত উত্তরের জন্য উপরের যেকোনো প্রশ্ন সিলেক্ট করুন অথবা "লাইভ চ্যাট (Admin)" বাটনে ক্লিক করে সরাসরি অ্যাডমিনের সাথে কথা বলুন।'
        : 'We received your message. Select a quick question above for instant help, or tap "Live Chat (Admin)" to speak directly with our admin.';
    }

    let botMsg = null;
    if (botReplyText) {
      botMsg = {
        id: `sup_${Date.now() + 1}_${crypto.randomBytes(2).toString('hex')}`,
        sender: 'bot',
        text: botReplyText,
        ts: Date.now() + 1
      };
      thread.messages.push(botMsg);
    }

    if (thread.messages.length > 150) {
      thread.messages = thread.messages.slice(-150);
    }
    this.save();
    return { userMsg, botMsg, thread, createdUidRequest };
  }

  addAdminReply(email, text) {
    const thread = this.getOrCreateThread(email);
    const msg = {
      id: `sup_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      sender: 'admin',
      text: String(text || '').trim(),
      ts: Date.now()
    };
    thread.messages.push(msg);
    if (thread.messages.length > 150) {
      thread.messages = thread.messages.slice(-150);
    }
    this.save();
    return { msg, thread };
  }
}

module.exports = new AppStore();
