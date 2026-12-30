/**
 * Cloudflare Worker + D1 Bridge for LOSS TARDE (https://losstarde.ngmods503.workers.dev/)
 * Bind your D1 database ("losstarde") as "DB" (or "losstarde") in Cloudflare Dashboard.
 * Optional Secret in Cloudflare Dashboard: DB_SECRET_KEY
 */

function getDb(env) {
  return env.DB || env.losstarde;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const db = getDb(env);

    if (url.pathname === '/health') {
      return json({ ok: true, d1Bound: Boolean(db) });
    }

    if (env.DB_SECRET_KEY) {
      const key = request.headers.get('x-db-key') || '';
      if (key !== env.DB_SECRET_KEY) {
        return json({ ok: false, error: 'UNAUTHORIZED' }, 401);
      }
    }

    if (!db) {
      return json({ ok: false, error: 'D1_BINDING_MISSING' }, 500);
    }

    try {
      // GET /api/history/:uid -> returns stats + last 100 trades
      if (request.method === 'GET' && url.pathname.startsWith('/api/history/')) {
        const uid = decodeURIComponent(url.pathname.replace('/api/history/', '')).trim();
        if (!uid) return json({ ok: false, error: 'UID_REQUIRED' }, 400);

        const stats = await db
          .prepare('SELECT * FROM user_stats WHERE uid = ?')
          .bind(uid)
          .first();

        const { results: trades } = await db
          .prepare('SELECT * FROM trade_history WHERE uid = ? ORDER BY created_at DESC LIMIT 100')
          .bind(uid)
          .all();

        return json({
          ok: true,
          stats: stats || {
            uid,
            demo_balance: 10000,
            total_trades: 0,
            wins: 0,
            losses: 0,
            net_profit: 0
          },
          trades: trades || []
        });
      }

      // POST /api/trade -> inserts settled trade, updates stats, trims beyond 100 per user
      if (request.method === 'POST' && url.pathname === '/api/trade') {
        const body = await request.json();
        const {
          id, uid, accountType, marketId, marketName,
          direction, amount, mtgStep = 0, result, profit = 0,
          openPrice = 0, exitPrice = 0, createdAt = Date.now(), demoBalance
        } = body || {};

        if (!id || !uid || !result) {
          return json({ ok: false, error: 'MISSING_FIELDS' }, 400);
        }

        const isWin = result === 'WIN' ? 1 : 0;
        const isLoss = result === 'LOSS' ? 1 : 0;

        await db
          .prepare(`
            INSERT OR REPLACE INTO trade_history
            (id, uid, account_type, market_id, market_name, direction, amount, mtg_step, result, profit, open_price, exit_price, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .bind(
            id, uid, accountType || 'demo', marketId || '', marketName || '',
            direction || 'UP', Number(amount || 0), Number(mtgStep || 0),
            result, Number(profit || 0), Number(openPrice || 0), Number(exitPrice || 0), Number(createdAt)
          )
          .run();

        await db
          .prepare(`
            INSERT INTO user_stats (uid, demo_balance, total_trades, wins, losses, net_profit, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?)
            ON CONFLICT(uid) DO UPDATE SET
              demo_balance = COALESCE(?, user_stats.demo_balance),
              total_trades = user_stats.total_trades + 1,
              wins = user_stats.wins + ?,
              losses = user_stats.losses + ?,
              net_profit = ROUND(user_stats.net_profit + ?, 2),
              updated_at = ?
          `)
          .bind(
            uid,
            demoBalance !== undefined ? Number(demoBalance) : 10000,
            isWin, isLoss, Number(profit || 0), Number(createdAt),
            demoBalance !== undefined ? Number(demoBalance) : null,
            isWin, isLoss, Number(profit || 0), Number(createdAt)
          )
          .run();

        // Keep only the latest 100 trades per user
        await db
          .prepare(`
            DELETE FROM trade_history
            WHERE uid = ? AND id NOT IN (
              SELECT id FROM trade_history WHERE uid = ? ORDER BY created_at DESC LIMIT 100
            )
          `)
          .bind(uid, uid)
          .run();

        return json({ ok: true });
      }

      // POST /api/demo-balance -> updates demo balance on reset
      if (request.method === 'POST' && url.pathname === '/api/demo-balance') {
        const { uid, demoBalance = 10000 } = await request.json();
        if (!uid) return json({ ok: false, error: 'UID_REQUIRED' }, 400);

        const now = Date.now();
        await db
          .prepare(`
            INSERT INTO user_stats (uid, demo_balance, total_trades, wins, losses, net_profit, updated_at)
            VALUES (?, ?, 0, 0, 0, 0, ?)
            ON CONFLICT(uid) DO UPDATE SET
              demo_balance = ?,
              updated_at = ?
          `)
          .bind(uid, Number(demoBalance), now, Number(demoBalance), now)
          .run();

        return json({ ok: true, demoBalance: Number(demoBalance) });
      }

      return json({ ok: false, error: 'NOT_FOUND' }, 404);
    } catch (err) {
      return json({ ok: false, error: err.message || 'D1_ERROR' }, 500);
    }
  }
};
