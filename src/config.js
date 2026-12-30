require('dotenv').config();
const crypto = require('crypto');

const rawEncKey = process.env.TOKEN_ENC_KEY || 'default-dev-token-enc-key-change-me';
const ENC_KEY = crypto.createHash('sha256').update(String(rawEncKey)).digest();

module.exports = {
  PORT: parseInt(process.env.PORT || '3000', 10),
  NODE_ENV: process.env.NODE_ENV || 'development',
  JWT_SECRET: process.env.JWT_SECRET || 'dev-jwt-secret-change-in-production',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '30d',
  ENC_KEY,
  BROKER_FIREBASE_API_KEY: process.env.BROKER_FIREBASE_API_KEY || 'AIzaSyBUTMFblYIVovOe4F25XCFneJNTlVcoWCA',
  BROKER_FIREBASE_DB_URL: (process.env.BROKER_FIREBASE_DB_URL || 'https://ictex-trade-default-rtdb.firebaseio.com').replace(/\/+$/, ''),
  BROKER_SERVER_URL: (process.env.BROKER_SERVER_URL || 'https://ic-backend-l5sm.onrender.com').replace(/\/+$/, ''),
  BROKER_WS_URL: process.env.BROKER_WS_URL || 'wss://ic-backend-l5sm.onrender.com',
  APP_CLIENT_ID: process.env.APP_CLIENT_ID || '',
  D1_WORKER_URL: (process.env.D1_WORKER_URL || 'https://losstarde.ngmods503.workers.dev').replace(/\/+$/, ''),
  D1_SECRET_KEY: process.env.D1_SECRET_KEY || ''
};
