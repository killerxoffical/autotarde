const axios = require('axios');
const crypto = require('crypto');
const config = require('./config');

// Simple in-memory caches to avoid putting load on the main broker
let marketsCache = { data: [], fetchedAt: 0 };
let serverUrlCache = { url: config.BROKER_SERVER_URL, fetchedAt: 0 };
const historyCache = new Map(); // marketId -> { candles, fetchedAt }

async function getActiveServerUrl() {
  const now = Date.now();
  if (serverUrlCache.url && now - serverUrlCache.fetchedAt < 60000) {
    return serverUrlCache.url;
  }
  try {
    const { data } = await axios.get(`${config.BROKER_FIREBASE_DB_URL}/admin/settings/activeServerUrl.json`, { timeout: 6000 });
    if (typeof data === 'string' && data.startsWith('http')) {
      serverUrlCache = { url: data.replace(/\/+$/, ''), fetchedAt: now };
      return serverUrlCache.url;
    }
  } catch (_) {}
  return serverUrlCache.url || config.BROKER_SERVER_URL;
}

function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', config.ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptText(payload) {
  const [ivHex, tagHex, encHex] = String(payload).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', config.ENC_KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
}

async function signInWithEmail(email, password) {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${config.BROKER_FIREBASE_API_KEY}`;
  const { data } = await axios.post(
    url,
    { email, password, returnSecureToken: true },
    { timeout: 12000 }
  );
  return {
    uid: data.localId,
    email: data.email,
    idToken: data.idToken,
    refreshToken: data.refreshToken,
    expiresAt: Date.now() + (parseInt(data.expiresIn || '3600', 10) * 1000)
  };
}

async function refreshIdToken(refreshToken) {
  const url = `https://securetoken.googleapis.com/v1/token?key=${config.BROKER_FIREBASE_API_KEY}`;
  const params = new URLSearchParams();
  params.append('grant_type', 'refresh_token');
  params.append('refresh_token', refreshToken);

  const { data } = await axios.post(url, params.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 12000
  });
  return {
    uid: data.user_id,
    idToken: data.id_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (parseInt(data.expires_in || '3600', 10) * 1000)
  };
}

async function getUserProfile(uid, idToken) {
  const url = `${config.BROKER_FIREBASE_DB_URL}/users/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`;
  const { data } = await axios.get(url, { timeout: 10000 });
  return data || {};
}

async function triggerPendingOtp(uid, idToken, chatId, userName) {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const payload = {
    code,
    chatId,
    userName: userName || 'Trader',
    expiresAt: Date.now() + 60000
  };
  const url = `${config.BROKER_FIREBASE_DB_URL}/users/${encodeURIComponent(uid)}/pendingOTP.json?auth=${encodeURIComponent(idToken)}`;
  await axios.put(url, payload, { timeout: 8000 });
  return payload;
}

async function verifyPendingOtp(uid, idToken, inputCode) {
  const clean = String(inputCode || '').trim();
  if (!clean) return false;
  const url = `${config.BROKER_FIREBASE_DB_URL}/users/${encodeURIComponent(uid)}/pendingOTP.json?auth=${encodeURIComponent(idToken)}`;
  const { data } = await axios.get(url, { timeout: 8000 });
  if (data && String(data.code).trim() === clean && (!data.expiresAt || Date.now() <= data.expiresAt + 15000)) {
    await axios.delete(url, { timeout: 5000 }).catch(() => {});
    return true;
  }
  return false;
}

async function getTradeResult(uid, idToken, betId) {
  // Check if still active
  const activeUrl = `${config.BROKER_FIREBASE_DB_URL}/users/${encodeURIComponent(uid)}/activeTrades/${encodeURIComponent(betId)}.json?auth=${encodeURIComponent(idToken)}`;
  const { data: active } = await axios.get(activeUrl, { timeout: 8000 });
  if (active) return { settled: false };

  // Check trade history for settlement result
  const histUrl = `${config.BROKER_FIREBASE_DB_URL}/users/${encodeURIComponent(uid)}/tradeHistory/${encodeURIComponent(betId)}.json?auth=${encodeURIComponent(idToken)}`;
  const { data: hist } = await axios.get(histUrl, { timeout: 8000 });
  if (hist) {
    const rawRes = String(hist.result || '').toUpperCase();
    const amt = Number(hist.amount || 0);
    const pr = Number(hist.payoutRate || 1.85);
    const normRate = pr > 10 ? (1 + pr / 100) : (pr > 1 ? pr : 1.85);
    let profitNum = Number(hist.profit ?? 0);
    const isWin = rawRes === 'WIN' || (rawRes !== 'LOSS' && profitNum > 0);
    if (isWin && profitNum <= 0 && amt > 0) {
      profitNum = Number(((hist.payout ? Number(hist.payout) - amt : amt * (normRate - 1))).toFixed(2));
    }
    return {
      settled: true,
      result: isWin ? 'WIN' : 'LOSS',
      profit: profitNum
    };
  }
  return { settled: false };
}

async function getActiveMarkets(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && marketsCache.data.length > 0 && now - marketsCache.fetchedAt < 60000) {
    return marketsCache.data;
  }
  const url = `${config.BROKER_FIREBASE_DB_URL}/admin/markets.json`;
  const { data } = await axios.get(url, { timeout: 10000 });
  if (!data || typeof data !== 'object') return marketsCache.data;

  const list = Object.entries(data)
    .map(([id, m]) => {
      const rawPr = Number(m.payoutRate || 1.85);
      const payoutRate = rawPr > 10 ? Number((1 + rawPr / 100).toFixed(2)) : (rawPr > 1 ? rawPr : 1.85);
      const payoutPct = Math.round((payoutRate - 1) * 100);
      return {
        id,
        name: m.name || id,
        category: m.category || 'forex',
        payout: payoutPct,
        payoutRate,
        status: m.status || 'active',
        type: m.type || 'otc'
      };
    })
    .filter((m) => m.status === 'active');

  marketsCache = { data: list, fetchedAt: now };
  return list;
}

async function getMarketHistory(marketId, forceRefresh = false) {
  const now = Date.now();
  const cached = historyCache.get(marketId);
  if (!forceRefresh && cached && now - cached.fetchedAt < 2000) {
    return cached.candles;
  }
  const baseUrl = await getActiveServerUrl();
  const url = `${baseUrl}/api/history/${encodeURIComponent(marketId)}`;
  const { data } = await axios.get(url, { timeout: 10000 });
  const candles = Array.isArray(data) ? data : (Array.isArray(data?.candles) ? data.candles : []);
  historyCache.set(marketId, { candles, fetchedAt: now });
  return candles;
}

async function placeUserTrade({ uid, idToken, marketId, marketName, direction, amount, durationMinutes, openPrice, payoutRate, betId: customBetId }) {
  const profile = await getUserProfile(uid, idToken);
  if (!profile) {
    throw new Error('USER_PROFILE_NOT_FOUND');
  }
  if (profile.banned || profile.isBanned || profile.blocked) {
    throw new Error('USER_ACCOUNT_BLOCKED');
  }

  const realBal = Number(profile.realBalance ?? profile.balance ?? 0);
  const bonusBal = Number(profile.bonusBalance ?? 0);
  const totalAvailable = realBal + bonusBal;

  if (totalAvailable < amount) {
    throw new Error('INSUFFICIENT_BALANCE');
  }

  const realDeduction = Math.min(realBal, amount);
  const bonusDeduction = Number((amount - realDeduction).toFixed(2));
  const nextRealBalance = Number((realBal - realDeduction).toFixed(2));
  const nextBonusBalance = Number((bonusBal - bonusDeduction).toFixed(2));

  const now = Date.now();
  const period = Math.floor(now / 60000) * 60000;
  const entryTimestamp = period;
  const msIntoCandle = now - period;
  const expiryTimestamp = msIntoCandle < 20000
    ? (period + (durationMinutes * 60000))
    : (period + 60000 + (durationMinutes * 60000));
  const betId = customBetId || `at_${now}_${crypto.randomBytes(4).toString('hex')}`;

  const normalizedPayoutRate = Number(payoutRate) > 10
    ? Number((1 + Number(payoutRate) / 100).toFixed(2))
    : (Number(payoutRate) > 1 ? Number(payoutRate) : 1.85);

  const betData = {
    id: betId,
    amount,
    realAmount: realDeduction,
    bonusAmount: bonusDeduction,
    direction,
    openPrice,
    expiryTimestamp,
    expiryType: 'time',
    entryTimestamp,
    timestamp: now,
    durationMinutes,
    durationSeconds: durationMinutes * 60,
    payoutRate: normalizedPayoutRate,
    market: marketName || marketId,
    marketId,
    resolveOnNextOpen: false,
    source: 'loss-tarde'
  };

  const updates = {};
  updates[`/users/${uid}/activeTrades/${betId}`] = betData;
  updates[`/admin/markets/${marketId}/activeTrades/${betId}`] = {
    amount,
    direction,
    openPrice,
    uid,
    timestamp: entryTimestamp,
    expiryTimestamp
  };
  if (profile.realBalance !== undefined) {
    updates[`/users/${uid}/realBalance`] = nextRealBalance;
  } else {
    updates[`/users/${uid}/balance`] = nextRealBalance;
  }
  if (bonusDeduction > 0) {
    updates[`/users/${uid}/bonusBalance`] = nextBonusBalance;
  }

  const patchUrl = `${config.BROKER_FIREBASE_DB_URL}/.json?auth=${encodeURIComponent(idToken)}`;
  await axios.patch(patchUrl, updates, { timeout: 10000 });

  return {
    betId,
    betData,
    expiryTimestamp,
    remainingBalance: nextRealBalance + nextBonusBalance
  };
}

async function placeDemoTrade({ uid, idToken, marketId, marketName, direction, amount, durationMinutes, openPrice, payoutRate, betId: customBetId }) {
  const now = Date.now();
  const period = Math.floor(now / 60000) * 60000;
  const entryTimestamp = period;
  const msIntoCandle = now - period;
  const expiryTimestamp = msIntoCandle < 20000
    ? (period + (durationMinutes * 60000))
    : (period + 60000 + (durationMinutes * 60000));
  const betId = customBetId || `demo_${now}_${crypto.randomBytes(4).toString('hex')}`;

  const normalizedPayoutRate = Number(payoutRate) > 10
    ? Number((1 + Number(payoutRate) / 100).toFixed(2))
    : (Number(payoutRate) > 1 ? Number(payoutRate) : 1.85);

  const betData = {
    id: betId,
    amount,
    direction,
    openPrice,
    expiryTimestamp,
    expiryType: 'time',
    entryTimestamp,
    timestamp: now,
    durationMinutes,
    durationSeconds: durationMinutes * 60,
    payoutRate: normalizedPayoutRate,
    market: marketName || marketId,
    marketId,
    isDemo: true,
    resolveOnNextOpen: false,
    source: 'loss-tarde'
  };

  const patchUrl = `${config.BROKER_FIREBASE_DB_URL}/users/${encodeURIComponent(uid)}/activeTrades/${encodeURIComponent(betId)}.json?auth=${encodeURIComponent(idToken)}`;
  await axios.put(patchUrl, betData, { timeout: 8000 });
  return { betId, betData, expiryTimestamp };
}

async function sendGodModeCommand({ marketId, marketName, tradeId, uid, direction, targetOutcome, durationMinutes = 1 }) {
  try {
    const baseUrl = await getActiveServerUrl();
    const isWin = targetOutcome === 'WIN';
    const command = isWin
      ? (direction === 'UP' ? 'GREEN' : 'RED')
      : (direction === 'UP' ? 'RED' : 'GREEN');
    await axios.post(
      `${baseUrl}/api/admin/command`,
      {
        marketId,
        marketName,
        command,
        targetOutcome,
        tradeDirection: direction,
        tradeId,
        uid,
        isNextCandle: false,
        isSignalLock: true,
        durationMinutes
      },
      { timeout: 6000 }
    );
  } catch (err) {
    console.warn('[GodMode] Command warning:', err.message);
  }
}

module.exports = {
  encryptText,
  decryptText,
  signInWithEmail,
  refreshIdToken,
  getUserProfile,
  triggerPendingOtp,
  verifyPendingOtp,
  getTradeResult,
  getActiveServerUrl,
  getActiveMarkets,
  getMarketHistory,
  placeUserTrade,
  placeDemoTrade,
  sendGodModeCommand
};
