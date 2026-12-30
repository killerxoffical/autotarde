export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-db-key'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (env.DB_SECRET_KEY && request.headers.get('x-db-key') !== env.DB_SECRET_KEY) {
      return new Response(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }), { status: 401, headers: cors });
    }

    try {
      // 1. Get last 100 trades + stats for a user
      if (request.method === 'GET' && url.pathname.startsWith('/api/history/')) {
        const uid = decodeURIComponent(url.pathname.slice('/api/history/'.length));
        const stats = await env.DB.prepare('SELECT * FROM user_stats WHERE uid = ?').bind(uid).first();
        const { results: trades } = await env.DB.prepare(
          'SELECT * FROM trade_history WHERE uid = ? ORDER BY created_at DESC LIMIT 100'
        ).bind(uid).all();

        return new Response(JSON.stringify({
          ok: true,
          stats: stats || { uid, demo_balance: 10000, total_trades: 0, wins: 0, losses: 0, net_profit: 0 },
          trades: trades || []
        }), { headers: cors });
      }

      // 2. Record settled trade & update user_stats
      if (request.method === 'POST' && url.pathname === '/api/trade') {
        const b = await request.json();
        const now = Date.now();
        const isWin = b.result === 'WIN' ? 1 : 0;
        const isLoss = b.result === 'LOSS' ? 1 : 0;
        const profit = Number(b.profit || 0);

        await env.DB.prepare(
          `INSERT OR IGNORE INTO trade_history
           (id, uid, account_type, market_id, market_name, direction, amount, mtg_step, result, profit, open_price, exit_price, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          b.id, b.uid, b.accountType || 'demo', b.marketId || '', b.marketName || '',
          b.direction || 'UP', Number(b.amount || 0), Number(b.mtgStep || 0),
          b.result || 'LOSS', profit, Number(b.openPrice || 0), Number(b.exitPrice || 0), now
        ).run();

        await env.DB.prepare(
          `INSERT INTO user_stats (uid, demo_balance, total_trades, wins, losses, net_profit, updated_at)
           VALUES (?, ?, 1, ?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             demo_balance = COALESCE(?, user_stats.demo_balance),
             total_trades = user_stats.total_trades + 1,
             wins = user_stats.wins + ?,
             losses = user_stats.losses + ?,
             net_profit = user_stats.net_profit + ?,
             updated_at = ?`
        ).bind(
          b.uid, Number(b.demoBalance ?? 10000), isWin, isLoss, profit, now,
          b.demoBalance !== undefined ? Number(b.demoBalance) : null, isWin, isLoss, profit, now
        ).run();

        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }

      // 3. Update demo balance
      if (request.method === 'POST' && url.pathname === '/api/demo-balance') {
        const b = await request.json();
        const now = Date.now();
        await env.DB.prepare(
          `INSERT INTO user_stats (uid, demo_balance, total_trades, wins, losses, net_profit, updated_at)
           VALUES (?, ?, 0, 0, 0, 0, ?)
           ON CONFLICT(uid) DO UPDATE SET demo_balance = ?, updated_at = ?`
        ).bind(b.uid, Number(b.demoBalance ?? 10000), now, Number(b.demoBalance ?? 10000), now).run();

        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }

      // 3b. Clear all trade history & reset stats for a user
      if (request.method === 'POST' && url.pathname === '/api/clear-user') {
        const b = await request.json();
        const uid = String(b.uid || '').trim();
        if (!uid) return new Response(JSON.stringify({ ok: false, error: 'UID_REQUIRED' }), { status: 400, headers: cors });
        await env.DB.prepare('DELETE FROM trade_history WHERE uid = ?').bind(uid).run();
        await env.DB.prepare(
          'UPDATE user_stats SET total_trades = 0, wins = 0, losses = 0, net_profit = 0, updated_at = ? WHERE uid = ?'
        ).bind(Date.now(), uid).run();
        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }

      // 4. Persistent App Store KV (Users, Licenses, UID Approvals, Support Threads)
      if (url.pathname.startsWith('/api/kv/')) {
        const key = decodeURIComponent(url.pathname.slice('/api/kv/'.length));
        if (request.method === 'GET') {
          const row = await env.DB.prepare('SELECT v FROM app_kv WHERE k = ?').bind(key).first();
          return new Response(JSON.stringify({ ok: true, value: row ? JSON.parse(row.v) : null }), { headers: cors });
        }
        if (request.method === 'PUT' || request.method === 'POST') {
          const b = await request.json();
          const now = Date.now();
          await env.DB.prepare(
            `INSERT INTO app_kv (k, v, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(k) DO UPDATE SET v = ?, updated_at = ?`
          ).bind(key, JSON.stringify(b.value ?? {}), now, JSON.stringify(b.value ?? {}), now).run();
          return new Response(JSON.stringify({ ok: true }), { headers: cors });
        }
      }

      return new Response(JSON.stringify({ ok: false, error: 'NOT_FOUND' }), { status: 404, headers: cors });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: cors });
    }
  }
};
