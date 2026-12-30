const fs = require('fs');
const path = require('path');
const axios = require('axios');
const store = require('./store');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9157420878:AAFuoxJcmK9EZtb08B2dRe1qUbJeav54p9s';
const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const APK_PATH = path.join(__dirname, '..', 'public', 'app-release.apk');

let offset = 0;
let polling = false;
let getLatestVersionName = () => '1.9.7';

function setVersionResolver(fn) {
  if (typeof fn === 'function') getLatestVersionName = fn;
}

async function callTg(method, payload) {
  const { data } = await axios.post(`${TG_API}/${method}`, payload, { timeout: 35000 });
  return data;
}

async function sendWelcome(chatId, firstName = '') {
  const greeting = firstName ? `Hello ${firstName},` : 'Hello,';
  const text =
    `${greeting}\n\n` +
    `🚀 <b>Welcome to ZERO TRADE!</b>\n\n` +
    `Your automated trading companion with real-time market signals, smart risk management, and instant execution.\n\n` +
    `Tap the button below to download the official Android APK:`;

  await callTg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      keyboard: [
        [{ text: '📲 Download APK' }]
      ],
      resize_keyboard: true
    }
  });
}

async function sendApkFile(chatId) {
  const ver = getLatestVersionName();
  const caption =
    `✅ <b>ZERO TRADE v${ver} (Official APK)</b>\n\n` +
    `• Tap the APK file above to install\n` +
    `• Allow "Install from Unknown Sources" if prompted\n` +
    `• Open the app and sign in with your broker email`;

  await callTg('sendMessage', {
    chat_id: chatId,
    text: `⏳ Preparing ZERO TRADE v${ver} APK...`
  }).catch(() => {});

  // 1. Try direct URL sendDocument (fast, zero Render upload overhead for <20MB)
  try {
    await callTg('sendChatAction', { chat_id: chatId, action: 'upload_document' });
    const res = await callTg('sendDocument', {
      chat_id: chatId,
      document: 'https://autotarde.onrender.com/download/app-release.apk',
      caption,
      parse_mode: 'HTML'
    });
    if (res && res.ok) return;
  } catch (err) {
    console.warn('[TelegramBot] URL sendDocument failed:', err.response?.data?.description || err.message);
  }

  // 2. Fallback: upload local APK buffer directly via multipart FormData
  if (fs.existsSync(APK_PATH)) {
    try {
      const fileBuf = fs.readFileSync(APK_PATH);
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('document', new Blob([fileBuf], { type: 'application/vnd.android.package-archive' }), `ZERO-TRADE-v${ver}.apk`);

      const resp = await fetch(`${TG_API}/sendDocument`, { method: 'POST', body: form });
      const json = await resp.json();
      if (json && json.ok) return;
    } catch (err) {
      console.warn('[TelegramBot] Buffer upload failed:', err.message);
    }
  }

  // 3. Final fallback: direct download link button
  await callTg('sendMessage', {
    chat_id: chatId,
    text: `📲 <b>Download ZERO TRADE v${ver} APK</b>\n\nTap the button below to download:`,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: `⬇️ Download ZERO TRADE v${ver}`, url: 'https://autotarde.onrender.com/download/app-release.apk' }]
      ]
    }
  });
}

async function broadcastToAll(message) {
  const text = String(message || '').trim();
  if (!text) return { sent: 0, failed: 0, total: 0 };

  const users = Array.from(store.telegramUsers.values());
  let sent = 0;
  let failed = 0;

  for (const u of users) {
    try {
      await callTg('sendMessage', {
        chat_id: u.chatId,
        text
      });
      sent += 1;
    } catch (_) {
      failed += 1;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  return { sent, failed, total: users.length };
}

async function handleUpdate(upd) {
  try {
    if (upd.callback_query) {
      const cq = upd.callback_query;
      const chatId = cq.message?.chat?.id;
      const user = cq.from || {};
      if (chatId) {
        store.upsertTelegramUser({
          chatId,
          username: user.username || '',
          firstName: user.first_name || ''
        });
      }
      await callTg('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      if (cq.data === 'download_apk' && chatId) {
        await sendApkFile(chatId);
      }
      return;
    }

    const msg = upd.message;
    if (!msg || !msg.chat) return;
    const chatId = msg.chat.id;
    const text = String(msg.text || '').trim();
    const from = msg.from || {};

    store.upsertTelegramUser({
      chatId,
      username: from.username || '',
      firstName: from.first_name || ''
    });

    const adminId = String(store.telegramConfig.adminChatId || '').trim();
    if (adminId && String(chatId) === adminId && text.startsWith('/broadcast ')) {
      const body = text.slice('/broadcast '.length).trim();
      if (!body) {
        await callTg('sendMessage', { chat_id: chatId, text: 'Usage: /broadcast Your message here' });
        return;
      }
      const res = await broadcastToAll(body);
      await callTg('sendMessage', {
        chat_id: chatId,
        text: `✅ Broadcast completed.\nSent: ${res.sent}\nFailed: ${res.failed}\nTotal Users: ${res.total}`
      });
      return;
    }

    if (text === '/start') {
      await sendWelcome(chatId, from.first_name || '');
    } else if (text === '📲 Download APK' || text.toLowerCase() === '/apk' || text.toLowerCase() === 'apk' || text.toLowerCase() === 'download') {
      await sendApkFile(chatId);
    } else {
      await sendWelcome(chatId, from.first_name || '');
    }
  } catch (err) {
    console.warn('[TelegramBot] Update error:', err.message);
  }
}

async function pollLoop() {
  while (polling) {
    try {
      const data = await callTg('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      });
      if (data && data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          offset = Math.max(offset, upd.update_id + 1);
          await handleUpdate(upd);
        }
      }
    } catch (err) {
      const code = err.response?.status;
      if (code === 409) {
        await new Promise((r) => setTimeout(r, 5000));
      } else {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
}

function start() {
  if (polling || !BOT_TOKEN) return;
  polling = true;
  console.log('[TelegramBot] Started polling');
  pollLoop();
}

module.exports = {
  start,
  setVersionResolver,
  broadcastToAll
};
