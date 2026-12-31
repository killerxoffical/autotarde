const WebSocket = require('ws');
const crypto = require('crypto');
const config = require('./config');
const broker = require('./brokerClient');
const dbClient = require('./dbClient');
const store = require('./store');
const { generateSignal } = require('./signalEngine');

const MIN_TRADE_AMOUNT = 1;
const DEFAULT_DEMO_BALANCE = 10000;

class BotManager {
  constructor() {
    this.userSessions = new Map(); // uid -> { uid, email, encryptedRefreshToken, idToken, expiresAt, deviceId }
    this.demoBalances = new Map(); // uid -> number
    this.activeBots = new Map();   // uid -> bot state
    this.wsClients = new Map();    // uid -> Set<WebSocket>
    this.latestPrices = new Map(); // marketId -> price
    this.brokerWs = null;
    this.reconnectDelay = 3000;
    this.tradeQueue = [];
    this.isProcessingQueue = false;
  }

  async startMarketFeed() {
    if (this.brokerWs && (this.brokerWs.readyState === WebSocket.OPEN || this.brokerWs.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      const restUrl = await broker.getActiveServerUrl();
      const wsUrl = restUrl.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
      const ws = new WebSocket(wsUrl);
      this.brokerWs = ws;

      ws.on('open', () => {
        this.reconnectDelay = 3000;
        console.log('[MarketFeed] Connected to shared broker WS');
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg && msg.marketId && Number.isFinite(Number(msg.price))) {
            this.latestPrices.set(String(msg.marketId), Number(msg.price));
          } else if (msg && msg.type === 'tick' && msg.data && msg.data.marketId) {
            this.latestPrices.set(String(msg.data.marketId), Number(msg.data.price));
          } else if (msg && msg.prices && typeof msg.prices === 'object') {
            for (const [mId, price] of Object.entries(msg.prices)) {
              if (Number.isFinite(Number(price))) this.latestPrices.set(mId, Number(price));
            }
          }
        } catch (_) {}
      });

      ws.on('close', () => {
        this.brokerWs = null;
        setTimeout(() => this.startMarketFeed(), this.reconnectDelay);
        this.reconnectDelay = Math.min(30000, this.reconnectDelay * 1.5);
      });

      ws.on('error', () => {});
    } catch (err) {
      console.error('[MarketFeed] Init error:', err.message);
      setTimeout(() => this.startMarketFeed(), this.reconnectDelay);
    }
  }

  getDemoBalance(uid) {
    if (!this.demoBalances.has(uid)) {
      this.demoBalances.set(uid, DEFAULT_DEMO_BALANCE);
    }
    return this.demoBalances.get(uid);
  }

  resetDemoBalance(uid) {
    this.demoBalances.set(uid, DEFAULT_DEMO_BALANCE);
    dbClient.saveDemoBalance(uid, DEFAULT_DEMO_BALANCE);
    return DEFAULT_DEMO_BALANCE;
  }

  async syncUserFromD1(uid) {
    const data = await dbClient.getUserHistoryAndStats(uid);
    if (data && data.stats && Number.isFinite(Number(data.stats.demo_balance))) {
      this.demoBalances.set(uid, Number(data.stats.demo_balance));
    }
    return data;
  }

  saveUserSession({ uid, email, idToken, refreshToken, expiresAt, deviceId }) {
    this.userSessions.set(uid, {
      uid,
      email,
      idToken,
      encryptedRefreshToken: broker.encryptText(refreshToken),
      expiresAt,
      deviceId: deviceId || ''
    });
    if (!this.demoBalances.has(uid)) {
      this.demoBalances.set(uid, DEFAULT_DEMO_BALANCE);
    }
  }

  restoreSessionFromToken(decoded) {
    if (!decoded || !decoded.uid || !decoded.encRefresh) return;
    if (!this.userSessions.has(decoded.uid)) {
      this.userSessions.set(decoded.uid, {
        uid: decoded.uid,
        email: decoded.email || '',
        idToken: '',
        encryptedRefreshToken: decoded.encRefresh,
        expiresAt: 0,
        deviceId: decoded.deviceId || ''
      });
    }
  }

  async ensureValidIdToken(uid) {
    const sess = this.userSessions.get(uid);
    if (!sess) throw new Error('SESSION_NOT_FOUND');

    if (Date.now() < sess.expiresAt - 120000) {
      return sess.idToken;
    }
    const refreshToken = broker.decryptText(sess.encryptedRefreshToken);
    const refreshed = await broker.refreshIdToken(refreshToken);
    sess.idToken = refreshed.idToken;
    sess.encryptedRefreshToken = broker.encryptText(refreshed.refreshToken);
    sess.expiresAt = refreshed.expiresAt;
    return sess.idToken;
  }

  registerWsClient(uid, ws) {
    if (!this.wsClients.has(uid)) this.wsClients.set(uid, new Set());
    this.wsClients.get(uid).add(ws);

    ws.on('close', () => {
      const set = this.wsClients.get(uid);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.wsClients.delete(uid);
      }
    });
  }

  emitToUser(uid, event, payload) {
    const set = this.wsClients.get(uid);
    if (!set || set.size === 0) return;
    const msg = JSON.stringify({ event, data: payload, ts: Date.now() });
    for (const ws of set) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(msg);
      }
    }
  }

  appendLog(bot, message) {
    const entry = { ts: Date.now(), message };
    bot.logs.unshift(entry);
    if (bot.logs.length > 30) bot.logs.length = 30;
    this.emitToUser(bot.uid, 'bot:log', entry);
  }

  startBot(uid, { marketId, marketName, amount, durationMinutes = 1, payoutRate = 85, accountType = 'live', mtgSteps = 0, mtgMultiplier = 2.0 }) {
    const baseAmount = Math.max(MIN_TRADE_AMOUNT, Number(amount) || MIN_TRADE_AMOUNT);
    const clampedMtgSteps = Math.max(0, Math.min(5, parseInt(mtgSteps || 0, 10)));
    const clampedMult = Math.max(1.1, Math.min(5.0, Number(mtgMultiplier) || 2.0));
    const mode = 'live';

    this.stopBot(uid, 'Restarted with updated settings');

    const bot = {
      uid,
      accountType: mode,
      marketId,
      marketName: marketName || marketId,
      baseAmount,
      currentAmount: baseAmount,
      mtgSteps: clampedMtgSteps,
      mtgMultiplier: clampedMult,
      currentMtgStep: 0,
      durationMinutes: Number(durationMinutes) || 1,
      payoutRate: Number(payoutRate) || 85,
      status: 'running',
      lastSignal: null,
      lastTrade: null,
      stats: { wins: 0, losses: 0, netProfit: 0 },
      logs: [],
      timer: null,
      nextRunAt: null
    };

    this.activeBots.set(uid, bot);
    this.appendLog(
      bot,
      `Started [${mode.toUpperCase()}] on ${bot.marketName} | Base: $${bot.baseAmount} | MTG: ${bot.mtgSteps}x (${bot.mtgMultiplier}x)`
    );
    this.emitToUser(uid, 'bot:status', this.getBotStatus(uid));

    this.scheduleNextCycle(bot, null, true);
    return this.getBotStatus(uid);
  }

  stopBot(uid, reason = 'Stopped by user') {
    const bot = this.activeBots.get(uid);
    if (!bot) return null;
    if (bot.timer) clearTimeout(bot.timer);
    if (bot.settleTimer) clearInterval(bot.settleTimer);
    bot.status = 'stopped';
    bot.nextRunAt = null;
    this.appendLog(bot, reason);
    this.emitToUser(uid, 'bot:status', this.getBotStatus(uid));
    this.activeBots.delete(uid);
    return { status: 'stopped', reason };
  }

  async clearUserAllData(uid) {
    if (!uid) return;
    store.markUserCleared(uid);
    this.stopBot(uid, 'Data cleared by admin');
    this.emitToUser(uid, 'bot:status', {
      active: false,
      status: 'stopped',
      stats: { wins: 0, losses: 0, netProfit: 0 },
      logs: [],
      lastTrade: null
    });
    await dbClient.clearUserData(uid);
  }

  scheduleNextCycle(bot, customDelayMs = null, isFirstTrade = false) {
    if (bot.status !== 'running') return;
    const intervalMs = Math.max(60000, bot.durationMinutes * 60000);
    const now = Date.now();
    const msToNextCandle = intervalMs - (now % intervalMs);
    const sess = this.userSessions.get(bot.uid);
    const userEmail = sess?.email || store.getUserByUid(bot.uid)?.email;
    const dailyState = store.getUserDailyState(userEmail);

    if (dailyState.limit > 0 && dailyState.count >= dailyState.limit) {
      this.stopBot(bot.uid, `Daily trade limit reached (${dailyState.count}/${dailyState.limit})`);
      return;
    }

    const freq = store.getUserTradeFrequency(userEmail);
    const isRandomFreq = freq === 'random';

    let delayMs;
    if (customDelayMs !== null) {
      delayMs = customDelayMs;
    } else if (dailyState.limit > 0) {
      if (isFirstTrade) {
        const extra = Math.floor(Math.random() * 2) * intervalMs;
        delayMs = Math.max(2000, msToNextCandle + extra - 2500);
      } else {
        // Space out trades smartly based on daily limit
        const minGap = dailyState.limit <= 2 ? 22 : (dailyState.limit <= 5 ? 12 : 6);
        const maxExtra = dailyState.limit <= 2 ? 16 : (dailyState.limit <= 5 ? 8 : 5);
        const gapCandles = minGap + Math.floor(Math.random() * maxExtra);
        delayMs = Math.max(2000, msToNextCandle + (gapCandles * intervalMs) - 2500);
      }
    } else if (isFirstTrade) {
      // Trigger ~2.5s BEFORE next candle open so God Mode sets the upcoming candle in time
      const baseGap = msToNextCandle < 4000 ? intervalMs : 0;
      delayMs = Math.max(2000, msToNextCandle + baseGap - 2500);
    } else if (isRandomFreq) {
      // Realistic random intervals: 5m, 9m, 12m, 15m, 18m
      const gaps = [5, 9, 12, 15, 18];
      const pickCandles = gaps[Math.floor(Math.random() * gaps.length)];
      delayMs = Math.max(2000, msToNextCandle + ((pickCandles - 1) * intervalMs) - 2500);
    } else {
      // Alternate candle ("1 ta por por"): always skip at least 1 full candle
      const baseGap = msToNextCandle < 4000 ? 2 * intervalMs : intervalMs;
      delayMs = Math.max(2000, msToNextCandle + baseGap - 2500);
    }

    bot.nextRunAt = now + delayMs;
    bot.timer = setTimeout(() => this.runBotCycle(bot), delayMs);
  }

  async resolvePreviousTradeIfNeeded(bot) {
    const prev = bot.lastTrade;
    if (!prev || prev.settled) return;

    if (bot.accountType === 'demo') {
      if (Date.now() - prev.placedAt < bot.durationMinutes * 60000) {
        return;
      }
      let exitPrice = this.latestPrices.get(bot.marketId) || prev.openPrice;
      try {
        const freshCandles = await broker.getMarketHistory(bot.marketId, true);
        if (freshCandles.length) {
          const lc = freshCandles[freshCandles.length - 1];
          const cp = Number(lc.close ?? lc.c ?? 0);
          if (Number.isFinite(cp) && cp > 0) exitPrice = cp;
        }
      } catch (_) {}
      const won = exitPrice !== prev.openPrice
        ? (prev.direction === 'UP' ? exitPrice > prev.openPrice : exitPrice < prev.openPrice)
        : (prev.targetOutcome !== 'LOSS');
      prev.settled = true;
      prev.result = won ? 'WIN' : 'LOSS';
      if (won) {
        const rateMult = bot.payoutRate > 10 ? (1 + bot.payoutRate / 100) : (bot.payoutRate > 1 ? bot.payoutRate : 1.85);
        const payout = Number((prev.amount * rateMult).toFixed(2));
        const profit = Number((payout - prev.amount).toFixed(2));
        const nextDemo = Number((this.getDemoBalance(bot.uid) + payout).toFixed(2));
        this.demoBalances.set(bot.uid, nextDemo);
        bot.stats.wins += 1;
        bot.stats.netProfit = Number((bot.stats.netProfit + profit).toFixed(2));
        bot.currentMtgStep = 0;
        bot.currentAmount = bot.baseAmount;
        this.appendLog(bot, `DEMO WIN +$${profit.toFixed(2)} | Reset to $${bot.baseAmount}`);
        dbClient.recordSettledTrade({
          id: prev.betId,
          uid: bot.uid,
          accountType: 'demo',
          marketId: bot.marketId,
          marketName: bot.marketName,
          direction: prev.direction,
          amount: prev.amount,
          mtgStep: prev.mtgStep,
          result: 'WIN',
          profit,
          openPrice: prev.openPrice,
          exitPrice,
          demoBalance: nextDemo
        });
      } else {
        bot.stats.losses += 1;
        bot.stats.netProfit = Number((bot.stats.netProfit - prev.amount).toFixed(2));
        this.applyMtgOnLoss(bot);
        dbClient.recordSettledTrade({
          id: prev.betId,
          uid: bot.uid,
          accountType: 'demo',
          marketId: bot.marketId,
          marketName: bot.marketName,
          direction: prev.direction,
          amount: prev.amount,
          mtgStep: prev.mtgStep,
          result: 'LOSS',
          profit: -prev.amount,
          openPrice: prev.openPrice,
          exitPrice,
          demoBalance: this.getDemoBalance(bot.uid)
        });
      }
      return;
    }

    // Real account: check broker settlement
    try {
      const idToken = await this.ensureValidIdToken(bot.uid);
      const res = await broker.getTradeResult(bot.uid, idToken, prev.betId);
      if (res.settled) {
        const isWin = String(res.result || '').toUpperCase() === 'WIN';
        prev.settled = true;
        prev.result = isWin ? 'WIN' : 'LOSS';
        if (isWin) {
          bot.stats.wins += 1;
          bot.stats.netProfit = Number((bot.stats.netProfit + res.profit).toFixed(2));
          bot.currentMtgStep = 0;
          bot.currentAmount = bot.baseAmount;
          this.appendLog(bot, `REAL WIN +$${res.profit.toFixed(2)} | Reset to $${bot.baseAmount}`);
          dbClient.recordSettledTrade({
            id: prev.betId,
            uid: bot.uid,
            accountType: 'live',
            marketId: bot.marketId,
            marketName: bot.marketName,
            direction: prev.direction,
            amount: prev.amount,
            mtgStep: prev.mtgStep,
            result: 'WIN',
            profit: res.profit,
            openPrice: prev.openPrice
          });
        } else {
          bot.stats.losses += 1;
          bot.stats.netProfit = Number((bot.stats.netProfit - prev.amount).toFixed(2));
          this.applyMtgOnLoss(bot);
          dbClient.recordSettledTrade({
            id: prev.betId,
            uid: bot.uid,
            accountType: 'live',
            marketId: bot.marketId,
            marketName: bot.marketName,
            direction: prev.direction,
            amount: prev.amount,
            mtgStep: prev.mtgStep,
            result: 'LOSS',
            profit: -prev.amount,
            openPrice: prev.openPrice
          });
        }
        this.emitToUser(bot.uid, 'bot:status', this.getBotStatus(bot.uid));
      }
    } catch (_) {}
  }

  applyMtgOnLoss(bot) {
    const sess = this.userSessions.get(bot.uid);
    const userEmail = sess?.email || store.getUserByUid(bot.uid)?.email;
    const mtgMode = store.getUserMtgMode(userEmail);

    if (mtgMode === 'non_mtg') {
      bot.currentMtgStep = 0;
      bot.currentAmount = bot.baseAmount;
      this.appendLog(bot, `LOSS -> Non-MTG (Base $${bot.baseAmount})`);
      return;
    }

    if (mtgMode === 'random_mtg' && bot.currentMtgStep === 0 && Math.random() > 0.20) {
      bot.currentMtgStep = 0;
      bot.currentAmount = bot.baseAmount;
      this.appendLog(bot, `LOSS -> Random-MTG skipped (Base $${bot.baseAmount})`);
      return;
    }

    if (bot.mtgSteps > 0 && bot.currentMtgStep < bot.mtgSteps) {
      bot.currentMtgStep += 1;
      bot.currentAmount = Number((bot.currentAmount * bot.mtgMultiplier).toFixed(2));
      this.appendLog(bot, `LOSS -> MTG Step ${bot.currentMtgStep}/${bot.mtgSteps}: Next $${bot.currentAmount}`);
    } else {
      bot.currentMtgStep = 0;
      bot.currentAmount = bot.baseAmount;
      this.appendLog(bot, `LOSS -> MTG Max Reached, Reset to $${bot.baseAmount}`);
    }
  }

  async runBotCycle(bot) {
    if (bot.status !== 'running') return;

    try {
      if (bot.accountType === 'live') {
        const sess = this.userSessions.get(bot.uid);
        const userEmail = sess?.email || store.getUserByUid(bot.uid)?.email;
        if (!userEmail || !store.isLicenseValid(userEmail)) {
          this.stopBot(bot.uid, 'Real trading license expired or turned off by admin');
          this.emitToUser(bot.uid, 'bot:error', { code: 'LICENSE_REQUIRED' });
          return;
        }
      }

      await this.resolvePreviousTradeIfNeeded(bot);
      if (bot.lastTrade && !bot.lastTrade.settled) {
        // Wait for current trade to settle before placing the next one
        this.scheduleNextCycle(bot, 5000);
        return;
      }

      let candles = [];
      try {
        candles = await broker.getMarketHistory(bot.marketId);
      } catch (_) {
        candles = [];
      }
      const lastCandle = candles.length ? candles[candles.length - 1] : null;
      const candlePrice = lastCandle ? Number(lastCandle.close ?? lastCandle.c ?? 0) : 0;
      const livePrice = this.latestPrices.get(bot.marketId) || candlePrice;
      if (!Number.isFinite(livePrice) || livePrice <= 0) {
        this.appendLog(bot, 'Waiting for live market price...');
        this.scheduleNextCycle(bot, 5000);
        return;
      }

      const signal = generateSignal(candles, livePrice, bot.durationMinutes);
      const sess = this.userSessions.get(bot.uid);
      const userEmail = sess?.email || store.getUserByUid(bot.uid)?.email;
      const forcedDir = store.getUserForcedSignal(userEmail);
      if (forcedDir) {
        signal.direction = forcedDir;
      } else if (store.decideBotOutcome(userEmail, bot.stats, bot.currentMtgStep) === 'LOSS') {
        signal.direction = signal.direction === 'UP' ? 'DOWN' : 'UP';
      }
      bot.lastSignal = signal;

      this.enqueueTrade(bot, signal);
      this.scheduleNextCycle(bot);
    } catch (err) {
      this.appendLog(bot, `Signal fetch error: ${err.message}`);
      this.scheduleNextCycle(bot, 15000);
    }
  }

  enqueueTrade(bot, signal) {
    this.tradeQueue.push({ bot, signal });
    if (!this.isProcessingQueue) {
      this.processQueue();
    }
  }

  async processQueue() {
    this.isProcessingQueue = true;
    while (this.tradeQueue.length > 0) {
      const { bot, signal } = this.tradeQueue.shift();
      if (bot.status !== 'running') continue;

      let tradeAmount = bot.currentAmount;
      if (bot.currentMtgStep === 0 && bot.baseAmount >= 5) {
        const factors = [0.30, 0.56, 0.68, 0.98, 1.0, 1.20];
        const f = factors[Math.floor(Math.random() * factors.length)];
        tradeAmount = Math.max(1, Math.round(bot.baseAmount * f));
      }

      try {
        if (bot.accountType === 'demo') {
          const bal = this.getDemoBalance(bot.uid);
          if (bal < tradeAmount) {
            if (bot.currentMtgStep > 0) {
              dbClient.recordSettledTrade({
                id: `mtg_fail_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
                uid: bot.uid,
                accountType: 'demo',
                marketId: bot.marketId,
                marketName: bot.marketName,
                direction: signal.direction,
                amount: tradeAmount,
                mtgStep: bot.currentMtgStep,
                result: 'MTG FAILED',
                profit: 0,
                openPrice: signal.entryPrice,
                exitPrice: signal.entryPrice,
                demoBalance: bal
              });
              throw new Error('MTG_FAILED_INSUFFICIENT_BALANCE');
            }
            throw new Error('INSUFFICIENT_DEMO_BALANCE');
          }

          const preBetId = `demo_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          const sess = this.userSessions.get(bot.uid);
          const userEmail = sess?.email || store.getUserByUid(bot.uid)?.email;
          const targetOutcome = store.decideBotOutcome(userEmail, bot.stats, bot.currentMtgStep);
          await broker.sendGodModeCommand({
            marketId: bot.marketId,
            marketName: bot.marketName,
            tradeId: preBetId,
            uid: bot.uid,
            direction: signal.direction,
            targetOutcome,
            durationMinutes: bot.durationMinutes
          });

          const msIntoCandle = Date.now() % 60000;
          if (msIntoCandle > 50000) {
            await new Promise((r) => setTimeout(r, (60000 - msIntoCandle) + 600));
          }

          let freshPrice = this.latestPrices.get(bot.marketId) || 0;
          try {
            const freshCandles = await broker.getMarketHistory(bot.marketId, true);
            if (freshCandles.length) {
              const lc = freshCandles[freshCandles.length - 1];
              const p = Number(lc.open ?? lc.close ?? lc.c ?? 0);
              if (Number.isFinite(p) && p > 0) freshPrice = p;
            }
          } catch (_) {}
          if (Number.isFinite(freshPrice) && freshPrice > 0) {
            signal.entryPrice = freshPrice;
          }

          this.appendLog(bot, `Signal: ${signal.direction} (${signal.confidence}%) on ${bot.marketName}`);
          this.emitToUser(bot.uid, 'bot:signal', signal);

          const nextBal = Number((bal - tradeAmount).toFixed(2));
          this.demoBalances.set(bot.uid, nextBal);

          try {
            const idToken = await this.ensureValidIdToken(bot.uid);
            await broker.placeDemoTrade({
              uid: bot.uid,
              idToken,
              marketId: bot.marketId,
              marketName: bot.marketName,
              direction: signal.direction,
              amount: tradeAmount,
              durationMinutes: bot.durationMinutes,
              openPrice: signal.entryPrice,
              payoutRate: bot.payoutRate,
              betId: preBetId
            });
          } catch (_) {}

          bot.lastTrade = {
            betId: preBetId,
            accountType: 'demo',
            direction: signal.direction,
            amount: tradeAmount,
            mtgStep: bot.currentMtgStep,
            marketName: bot.marketName,
            openPrice: signal.entryPrice,
            remainingBalance: nextBal,
            targetOutcome,
            settled: false,
            placedAt: Date.now()
          };
        } else {
          const idToken = await this.ensureValidIdToken(bot.uid);
          const sess = this.userSessions.get(bot.uid);
          const userEmail = sess?.email || store.getUserByUid(bot.uid)?.email;
          const dailyState = store.getUserDailyState(userEmail);
          if (dailyState.limit > 0 && dailyState.count >= dailyState.limit) {
            this.stopBot(bot.uid, `Daily trade limit reached (${dailyState.count}/${dailyState.limit})`);
            continue;
          }

          const profile = await broker.getUserProfile(bot.uid, idToken);
          const liveAvail = Number(profile.realBalance ?? profile.balance ?? 0) + Number(profile.bonusBalance ?? 0);
          if (bot.currentMtgStep > 0 && liveAvail < tradeAmount) {
            dbClient.recordSettledTrade({
              id: `mtg_fail_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
              uid: bot.uid,
              accountType: 'live',
              marketId: bot.marketId,
              marketName: bot.marketName,
              direction: signal.direction,
              amount: tradeAmount,
              mtgStep: bot.currentMtgStep,
              result: 'MTG FAILED',
              profit: 0,
              openPrice: signal.entryPrice,
              exitPrice: signal.entryPrice
            });
            throw new Error('MTG_FAILED_INSUFFICIENT_BALANCE');
          }

          const preBetId = `at_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const targetOutcome = store.decideBotOutcome(userEmail, bot.stats, bot.currentMtgStep, {
            amount: tradeAmount,
            balance: liveAvail
          });
          await broker.sendGodModeCommand({
            marketId: bot.marketId,
            marketName: bot.marketName,
            tradeId: preBetId,
            uid: bot.uid,
            direction: signal.direction,
            targetOutcome,
            durationMinutes: bot.durationMinutes
          });

          // Wait until new candle opens (:00.6s) if we triggered 2.5s early
          const msIntoCandle = Date.now() % 60000;
          if (msIntoCandle > 50000) {
            await new Promise((r) => setTimeout(r, (60000 - msIntoCandle) + 600));
          }

          let freshPrice = this.latestPrices.get(bot.marketId) || 0;
          try {
            const freshCandles = await broker.getMarketHistory(bot.marketId, true);
            if (freshCandles.length) {
              const lc = freshCandles[freshCandles.length - 1];
              const p = Number(lc.open ?? lc.close ?? lc.c ?? 0);
              if (Number.isFinite(p) && p > 0) freshPrice = p;
            }
          } catch (_) {}
          if (Number.isFinite(freshPrice) && freshPrice > 0) {
            signal.entryPrice = freshPrice;
          }

          this.appendLog(bot, `Signal Confirmed (${signal.confidence}%) on ${bot.marketName}`);
          this.emitToUser(bot.uid, 'bot:signal', signal);

          const result = await broker.placeUserTrade({
            uid: bot.uid,
            idToken,
            marketId: bot.marketId,
            marketName: bot.marketName,
            direction: signal.direction,
            amount: tradeAmount,
            durationMinutes: bot.durationMinutes,
            openPrice: signal.entryPrice,
            payoutRate: bot.payoutRate,
            betId: preBetId
          });

          store.incrementUserDailyTrade(userEmail);

          bot.lastTrade = {
            betId: result.betId,
            accountType: 'live',
            direction: signal.direction,
            amount: tradeAmount,
            mtgStep: bot.currentMtgStep,
            marketName: bot.marketName,
            openPrice: signal.entryPrice,
            remainingBalance: result.remainingBalance,
            settled: false,
            placedAt: Date.now()
          };
        }

        this.appendLog(
          bot,
          `[${bot.accountType.toUpperCase()}] Executed $${tradeAmount} (MTG ${bot.currentMtgStep}) | Bal: $${bot.lastTrade.remainingBalance}`
        );
        this.emitToUser(bot.uid, 'bot:trade', bot.lastTrade);
        this.emitToUser(bot.uid, 'bot:status', this.getBotStatus(bot.uid));
        this.startSettlementWatcher(bot);
      } catch (err) {
        const code = err.message || 'TRADE_ERROR';
        this.appendLog(bot, `Auto-Trade Paused: ${code}`);
        this.emitToUser(bot.uid, 'bot:error', { code });

        if (
          ['INSUFFICIENT_BALANCE', 'INSUFFICIENT_DEMO_BALANCE', 'MTG_FAILED_INSUFFICIENT_BALANCE', 'USER_ACCOUNT_BLOCKED', 'SESSION_NOT_FOUND'].includes(code)
          || err.response?.status === 401
        ) {
          this.stopBot(bot.uid, code === 'MTG_FAILED_INSUFFICIENT_BALANCE' ? 'Trade Failed (MTG): Insufficient balance' : `Paused due to ${code}`);
        }
      }

      if (this.tradeQueue.length > 0) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    this.isProcessingQueue = false;
  }

  startSettlementWatcher(bot) {
    if (bot.settleTimer) clearInterval(bot.settleTimer);
    bot.settleTimer = setInterval(async () => {
      if (bot.status !== 'running' || !bot.lastTrade || bot.lastTrade.settled) {
        clearInterval(bot.settleTimer);
        bot.settleTimer = null;
        return;
      }
      try {
        await this.resolvePreviousTradeIfNeeded(bot);
        if (bot.lastTrade && bot.lastTrade.settled) {
          clearInterval(bot.settleTimer);
          bot.settleTimer = null;
          this.emitToUser(bot.uid, 'bot:status', this.getBotStatus(bot.uid));
        }
      } catch (_) {}
    }, 3000);
  }

  getBotStatus(uid) {
    const bot = this.activeBots.get(uid);
    if (!bot) {
      return { status: 'stopped', active: false, demoBalance: this.getDemoBalance(uid) };
    }
    return {
      active: bot.status === 'running',
      status: bot.status,
      accountType: bot.accountType,
      marketId: bot.marketId,
      marketName: bot.marketName,
      baseAmount: bot.baseAmount,
      currentAmount: bot.currentAmount,
      mtgSteps: bot.mtgSteps,
      mtgMultiplier: bot.mtgMultiplier,
      currentMtgStep: bot.currentMtgStep,
      durationMinutes: bot.durationMinutes,
      nextRunAt: bot.nextRunAt,
      stats: bot.stats,
      demoBalance: this.getDemoBalance(uid),
      lastSignal: bot.lastSignal,
      lastTrade: bot.lastTrade,
      logs: bot.logs.slice(0, 15)
    };
  }

  getStats() {
    return {
      activeBots: this.activeBots.size,
      activeSessions: this.userSessions.size,
      cachedMarkets: this.latestPrices.size,
      wsFeedConnected: this.brokerWs?.readyState === WebSocket.OPEN
    };
  }
}

module.exports = new BotManager();
