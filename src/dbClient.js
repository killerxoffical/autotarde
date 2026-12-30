const axios = require('axios');
const config = require('./config');

function getHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (config.D1_SECRET_KEY) {
    headers['x-db-key'] = config.D1_SECRET_KEY;
  }
  return headers;
}

async function getUserHistoryAndStats(uid) {
  if (!config.D1_WORKER_URL) return null;
  try {
    const url = `${config.D1_WORKER_URL}/api/history/${encodeURIComponent(uid)}`;
    const { data } = await axios.get(url, { headers: getHeaders(), timeout: 8000 });
    return data && data.ok ? data : null;
  } catch (err) {
    console.warn('[D1] Fetch history failed:', err.message);
    return null;
  }
}

async function recordSettledTrade(trade) {
  if (!config.D1_WORKER_URL) return;
  try {
    const url = `${config.D1_WORKER_URL}/api/trade`;
    await axios.post(url, trade, { headers: getHeaders(), timeout: 8000 });
  } catch (err) {
    console.warn('[D1] Save trade failed:', err.message);
  }
}

async function saveDemoBalance(uid, demoBalance) {
  if (!config.D1_WORKER_URL) return;
  try {
    const url = `${config.D1_WORKER_URL}/api/demo-balance`;
    await axios.post(url, { uid, demoBalance }, { headers: getHeaders(), timeout: 8000 });
  } catch (err) {
    console.warn('[D1] Save demo balance failed:', err.message);
  }
}

async function clearUserData(uid) {
  if (!config.D1_WORKER_URL || !uid) return;
  try {
    const url = `${config.D1_WORKER_URL}/api/clear-user`;
    await axios.post(url, { uid }, { headers: getHeaders(), timeout: 8000 });
  } catch (err) {
    console.warn('[D1] Clear user data failed:', err.message);
  }
}

module.exports = {
  getUserHistoryAndStats,
  recordSettledTrade,
  saveDemoBalance,
  clearUserData
};
