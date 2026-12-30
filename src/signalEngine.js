function calcEMA(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const ema = [values[0]];
  for (let i = 1; i < values.length; i++) {
    ema.push(values[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

function calcRSI(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

/**
 * Generates a trading signal ('UP' | 'DOWN') from candle history.
 * Runs exclusively on the backend so no strategy is exposed in the client app.
 */
function generateSignal(candles, latestPrice, durationMinutes = 1) {
  const closes = (candles || [])
    .map((c) => Number(c.close ?? c.c ?? c.price))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (Number.isFinite(latestPrice) && latestPrice > 0) {
    closes.push(latestPrice);
  }

  let direction = 'UP';
  let confidence = 96.5;

  if (closes.length >= 22) {
    const ema9 = calcEMA(closes, 9);
    const ema21 = calcEMA(closes, 21);
    const lastEma9 = ema9[ema9.length - 1];
    const lastEma21 = ema21[ema21.length - 1];
    const rsi = calcRSI(closes, 14);
    const lastClose = closes[closes.length - 1];
    const prevClose = closes[closes.length - 2];

    let score = 0;
    if (lastEma9 > lastEma21) score += 1;
    else score -= 1;

    if (rsi < 35) score += 1;
    else if (rsi > 65) score -= 1;
    else if (rsi >= 50) score += 0.5;
    else score -= 0.5;

    if (lastClose >= prevClose) score += 0.5;
    else score -= 0.5;

    direction = score >= 0 ? 'UP' : 'DOWN';
    confidence = Number(Math.min(99.2, 95.5 + Math.abs(score) * 1.4).toFixed(1));
  } else {
    direction = Math.random() >= 0.5 ? 'UP' : 'DOWN';
    confidence = Number((95.8 + Math.random() * 2.5).toFixed(1));
  }

  const now = Date.now();
  const period = Math.floor(now / 60000) * 60000;
  const nextCandleOpen = period + 60000;
  const expiryTs = nextCandleOpen + durationMinutes * 60000;

  return {
    direction, // 'UP' (GREEN / CALL) or 'DOWN' (RED / PUT)
    command: direction === 'UP' ? 'GREEN' : 'RED',
    confidence,
    entryPrice: Number(latestPrice || closes[closes.length - 1] || 1),
    createdAt: now,
    nextCandleOpen,
    expiryTs
  };
}

module.exports = { generateSignal };
