const WebSocket = require('ws');
const config = require('./config');
const broker = require('./brokerClient');
const { generateSignal } = require('./signalEngine');

class BotManager {
  constructor() {
    this.userSessions = new Map(); // uid -> { uid, email, encryptedRefreshToken, idToken, expiresAt, deviceId }
    this.activeBots = new Map();   // uid -> { uid, marketId, marketName, amount, durationMinutes, status, lastSignal, lastTrade, logs: [], timer, nextRunAt }
    this.wsClients = new Map();    // uid -> Set<WebSocket>
    this.latestPrices = new Map(); // marketId -> price
    this.brokerWs = null;
    this.reconnectDelay = 3000;
    this.tradeQueue = [];
    this.isProcessingQueue = false;
  }

  startMarketFeed() {
    if (this.brokerWs && (this.brokerWs.readyState === WebSocket.OPEN || this.brokerWs.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      const ws = new WebSocket(config.BROKER_WS_URL);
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
        } catch (_) {
          // Ignore non-JSON frames
        }
      });

      ws.on('close', () => {
        this.brokerWs = null;
        setTimeout(() => this.startMarketFeed(), this.reconnectDelay);
        this.reconnectDelay = Math.min(30000, this.reconnectDelay * 1.5);
      });

      ws.on('error', () => {
        // Error triggers close; reconnect handled there
      });
    } catch (err) {
      console.error('[MarketFeed] Init error:', err.message);
      setTimeout(() => this.startMarketFeed(), this.reconnectDelay);
    }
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

  startBot(uid, { marketId, marketName, amount, durationMinutes = 1, payoutRate = 85 }) {
    this.stopBot(uid, 'Restarted with new settings');

    const bot = {
      uid,
      marketId,
      marketName: marketName || marketId,
      amount: Number(amount),
      durationMinutes: Number(durationMinutes) || 1,
      payoutRate: Number(payoutRate) || 85,
      status: 'running',
      lastSignal: null,
      lastTrade: null,
      logs: [],
      timer: null,
      nextRunAt: null
    };

    this.activeBots.set(uid, bot);
    this.appendLog(bot, `Auto-Trade started on ${bot.marketName} ($${bot.amount}, ${bot.durationMinutes}m)`);
    this.emitToUser(uid, 'bot:status', this.getBotStatus(uid));

    // Trigger first cycle immediately, then align to candle intervals
    this.scheduleNextCycle(bot, 1500);
    return this.getBotStatus(uid);
  }

  stopBot(uid, reason = 'Stopped by user') {
    const bot = this.activeBots.get(uid);
    if (!bot) return null;
    if (bot.timer) clearTimeout(bot.timer);
    bot.status = 'stopped';
    bot.nextRunAt = null;
    this.appendLog(bot, reason);
    this.emitToUser(uid, 'bot:status', this.getBotStatus(uid));
    this.activeBots.delete(uid);
    return { status: 'stopped', reason };
  }

  scheduleNextCycle(bot, customDelayMs = null) {
    if (bot.status !== 'running') return;
    const intervalMs = bot.durationMinutes * 60000;
    const delayMs = customDelayMs !== null
      ? customDelayMs
      : Math.max(5000, intervalMs - (Date.now() % 60000) + 1500);

    bot.nextRunAt = Date.now() + delayMs;
    bot.timer = setTimeout(() => this.runBotCycle(bot), delayMs);
  }

  async runBotCycle(bot) {
    if (bot.status !== 'running') return;

    try {
      const candles = await broker.getMarketHistory(bot.marketId);
      const livePrice = this.latestPrices.get(bot.marketId)
        || (candles.length ? Number(candles[candles.length - 1].close ?? candles[candles.length - 1].c) : 1);

      const signal = generateSignal(candles, livePrice, bot.durationMinutes);
      bot.lastSignal = signal;

      this.appendLog(bot, `Signal: ${signal.direction} (${signal.confidence}%) on ${bot.marketName}`);
      this.emitToUser(bot.uid, 'bot:signal', signal);

      // Enqueue staggered execution so we never overload the main broker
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

      try {
        const idToken = await this.ensureValidIdToken(bot.uid);
        const result = await broker.placeUserTrade({
          uid: bot.uid,
          idToken,
          marketId: bot.marketId,
          marketName: bot.marketName,
          direction: signal.direction,
          amount: bot.amount,
          durationMinutes: bot.durationMinutes,
          openPrice: signal.entryPrice,
          payoutRate: bot.payoutRate
        });

        bot.lastTrade = {
          betId: result.betId,
          direction: signal.direction,
          amount: bot.amount,
          marketName: bot.marketName,
          openPrice: signal.entryPrice,
          remainingBalance: result.remainingBalance,
          placedAt: Date.now()
        };

        this.appendLog(bot, `Trade Placed: ${signal.direction} $${bot.amount} (Bal: $${result.remainingBalance})`);
        this.emitToUser(bot.uid, 'bot:trade', bot.lastTrade);
      } catch (err) {
        const code = err.message || 'TRADE_ERROR';
        this.appendLog(bot, `Auto-Trade Paused: ${code}`);
        this.emitToUser(bot.uid, 'bot:error', { code });

        // Stop immediately on fatal/balance errors to avoid blind retry spam
        if (['INSUFFICIENT_BALANCE', 'USER_ACCOUNT_BLOCKED', 'SESSION_NOT_FOUND'].includes(code) || err.response?.status === 401) {
          this.stopBot(bot.uid, `Paused due to ${code}`);
        }
      }

      // 150ms stagger between queued trades
      if (this.tradeQueue.length > 0) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    this.isProcessingQueue = false;
  }

  getBotStatus(uid) {
    const bot = this.activeBots.get(uid);
    if (!bot) {
      return { status: 'stopped', active: false };
    }
    return {
      active: bot.status === 'running',
      status: bot.status,
      marketId: bot.marketId,
      marketName: bot.marketName,
      amount: bot.amount,
      durationMinutes: bot.durationMinutes,
      nextRunAt: bot.nextRunAt,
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
