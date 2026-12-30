-- Run this on your Cloudflare D1 database named "losstarde":
-- wrangler d1 execute losstarde --file=./schema.sql --remote

CREATE TABLE IF NOT EXISTS user_stats (
  uid TEXT PRIMARY KEY,
  demo_balance REAL NOT NULL DEFAULT 10000,
  total_trades INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  net_profit REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS trade_history (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  account_type TEXT NOT NULL,
  market_id TEXT NOT NULL,
  market_name TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount REAL NOT NULL,
  mtg_step INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL,
  profit REAL NOT NULL DEFAULT 0,
  open_price REAL NOT NULL DEFAULT 0,
  exit_price REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trade_history_uid_created
  ON trade_history (uid, created_at DESC);

CREATE TABLE IF NOT EXISTS app_kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
