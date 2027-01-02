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
const pendingBroadcastAdmins = new Set();
const pendingCustomKeyAdmins = new Set();
const liveSupportUsers = new Set(); // chatId strings in live admin chat mode
const forwardedSupportMap = new Map(); // adminMsgId -> userChatId

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isAdminChat(chatId) {
  const adminId = String(store.telegramConfig.adminChatId || '').trim();
  return Boolean(adminId && String(chatId) === adminId);
}

function setVersionResolver(fn) {
  if (typeof fn === 'function') getLatestVersionName = fn;
}

async function callTg(method, payload) {
  const { data } = await axios.post(`${TG_API}/${method}`, payload, { timeout: 35000 });
  return data;
}

async function sendWelcome(chatId, firstName = '') {
  const greeting = firstName ? `Hello ${firstName},` : 'Hello,';
  const isAdmin = isAdminChat(chatId);
  const text =
    `${greeting}\n\n` +
    `🚀 <b>Welcome to ZERO TRADE!</b>\n\n` +
    `Your automated trading companion with real-time market signals, smart risk management, and instant execution.\n\n` +
    (isAdmin
      ? `👑 <b>Admin Mode Active</b> — Tap <b>📢 Send Announcement</b> anytime to message all users.`
      : `Tap the button below to download the official Android APK:`);

  const keyboardRows = isAdmin
    ? [
        [{ text: '📲 Download APK' }, { text: '📢 Send Announcement' }],
        [{ text: '🔑 Create License' }, { text: '💬 Live Support' }]
      ]
    : [[{ text: '📲 Download APK' }, { text: '💬 Live Support' }]];

  await callTg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      keyboard: keyboardRows,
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

  let statusMsgId = null;
  try {
    const init = await callTg('sendMessage', {
      chat_id: chatId,
      text: `📲 <b>ZERO TRADE v${ver}</b>\n⏳ Preparing APK... <code>[░░░░░░░░░░] 10%</code>`,
      parse_mode: 'HTML'
    });
    statusMsgId = init?.result?.message_id || null;
  } catch (_) {}

  const updateProgress = async (pct, label) => {
    if (!statusMsgId) return;
    const filled = Math.max(1, Math.min(10, Math.round(pct / 10)));
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
    await callTg('editMessageText', {
      chat_id: chatId,
      message_id: statusMsgId,
      text: `📲 <b>ZERO TRADE v${ver}</b>\n${label} <code>[${bar}] ${pct}%</code>`,
      parse_mode: 'HTML'
    }).catch(() => {});
  };

  if (fs.existsSync(APK_PATH)) {
    let pct = 20;
    const progTimer = setInterval(() => {
      if (pct < 90) {
        pct += 15;
        updateProgress(pct, '⬆️ Uploading APK...');
      }
    }, 1200);

    try {
      await callTg('sendChatAction', { chat_id: chatId, action: 'upload_document' }).catch(() => {});
      await updateProgress(30, '⬆️ Uploading APK...');
      const fileBuf = fs.readFileSync(APK_PATH);
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('document', new Blob([fileBuf], { type: 'application/vnd.android.package-archive' }), `ZERO-TRADE-v${ver}.apk`);

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 55000);
      const resp = await fetch(`${TG_API}/sendDocument`, { method: 'POST', body: form, signal: controller.signal });
      clearTimeout(abortTimer);
      const json = await resp.json();
      clearInterval(progTimer);

      if (json && json.ok) {
        await updateProgress(100, '✅ APK Sent!');
        return;
      }
      console.warn('[TelegramBot] sendDocument rejected:', json?.description);
    } catch (err) {
      clearInterval(progTimer);
      console.warn('[TelegramBot] Upload failed:', err.message);
    }
  }

  // Fallback: direct download button
  const fallbackText = `📲 <b>Download ZERO TRADE v${ver} APK</b>\n\nTap the button below to download directly:`;
  const markup = {
    inline_keyboard: [
      [{ text: `⬇️ Download ZERO TRADE v${ver}`, url: 'https://autotarde.onrender.com/download/app-release.apk' }]
    ]
  };
  if (statusMsgId) {
    await callTg('editMessageText', {
      chat_id: chatId,
      message_id: statusMsgId,
      text: fallbackText,
      parse_mode: 'HTML',
      reply_markup: markup
    }).catch(() => {});
  } else {
    await callTg('sendMessage', {
      chat_id: chatId,
      text: fallbackText,
      parse_mode: 'HTML',
      reply_markup: markup
    }).catch(() => {});
  }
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

async function sendSupportMenu(chatId) {
  const text =
    `💬 <b>ZERO TRADE Support</b>\n\n` +
    `Choose a quick topic below for an instant answer, or tap <b>Live Chat (Admin)</b> to talk directly with our team:`;
  await callTg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🔑 How to get License?', callback_data: 'sup_license' }],
        [{ text: '⚙️ How does it work?', callback_data: 'sup_how' }, { text: '🤖 What does it do?', callback_data: 'sup_what' }],
        [{ text: '👨‍💻 Live Chat (Admin)', callback_data: 'sup_live' }]
      ]
    }
  });
}

async function sendLicenseMenu(chatId) {
  await callTg('sendMessage', {
    chat_id: chatId,
    text: `🔑 <b>Create Custom License Key</b>\n\nSelect a duration or tap <b>Custom Duration</b>:`,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '⏱ 1 Hour', callback_data: 'gen_1_hours' }, { text: '📅 7 Days', callback_data: 'gen_7_days' }],
        [{ text: '📅 30 Days', callback_data: 'gen_30_days' }, { text: '♾ Lifetime', callback_data: 'gen_0_lifetime' }],
        [{ text: '✏️ Custom Duration', callback_data: 'gen_custom' }]
      ]
    }
  });
}

async function notifyAdminAppSupport({ email, uid, text, isLiveAdmin }) {
  const adminId = String(store.telegramConfig.adminChatId || '').trim();
  if (!adminId) return;
  const msg =
    `📱 <b>App Support Message</b>\n` +
    `👤 <b>Email:</b> <code>${escapeHtml(email)}</code>\n` +
    (uid ? `🆔 <b>UID:</b> <code>${escapeHtml(uid)}</code>\n` : '') +
    `📡 <b>Mode:</b> ${isLiveAdmin ? 'Live Admin Chat' : 'Auto-Support'}\n\n` +
    `📝 ${escapeHtml(text)}`;
  await callTg('sendMessage', {
    chat_id: adminId,
    text: msg,
    parse_mode: 'HTML'
  }).catch(() => {});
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
      const data = String(cq.data || '');
      if (data === 'download_apk' && chatId) {
        await sendApkFile(chatId);
      } else if (data === 'sup_license' && chatId) {
        await callTg('sendMessage', {
          chat_id: chatId,
          text:
            `🔑 <b>Real Trading License &amp; Packages</b>\n\n` +
            `📌 <b>Free License</b> (Register via our link &amp; deposit):\n` +
            `Link: https://ictexus.iceiy.com/?ref=78629664\n` +
            `• Minimum $50 Deposit ➔ 1 Hour Free Key\n` +
            `• $100 Deposit ➔ 30 Days Key\n\n` +
            `💎 <b>Or Buy a License Key directly:</b>\n` +
            `• 1 Day Package — $20\n` +
            `• 7 Days Package — $50\n` +
            `• 30 Days Package — $100\n` +
            `• Premium 99% Sureshot Package — $250 (Full loss amount refund guarantee!)\n\n` +
            `Tap <b>👨‍💻 Live Chat (Admin)</b> if you have deposited or want to buy a key.`,
          parse_mode: 'HTML'
        });
      } else if (data === 'sup_how' && chatId) {
        await callTg('sendMessage', {
          chat_id: chatId,
          text: `⚙️ <b>How ZERO TRADE Works</b>\n\nZERO TRADE analyzes real-time market candles and momentum to generate high-accuracy signals, executing trades automatically at candle open with optional MTG recovery.`,
          parse_mode: 'HTML'
        });
      } else if (data === 'sup_what' && chatId) {
        await callTg('sendMessage', {
          chat_id: chatId,
          text: `🤖 <b>What ZERO TRADE Does</b>\n\nZERO TRADE is an automated trading assistant for your broker account. It finds market signals, manages your stake &amp; MTG recovery, and executes trades automatically.`,
          parse_mode: 'HTML'
        });
      } else if (data === 'sup_live' && chatId) {
        liveSupportUsers.add(String(chatId));
        await callTg('sendMessage', {
          chat_id: chatId,
          text: `👨‍💻 <b>Connected to Live Admin Chat!</b>\n\nType your message below and our admin will reply directly here.\n(Auto-replies are paused while in Live Chat.)`,
          parse_mode: 'HTML',
          reply_markup: {
            keyboard: [[{ text: '🔙 Exit Live Chat' }]],
            resize_keyboard: true
          }
        });
      } else if (isAdminChat(chatId) && data.startsWith('gen_')) {
        if (data === 'gen_custom') {
          pendingCustomKeyAdmins.add(String(chatId));
          await callTg('sendMessage', {
            chat_id: chatId,
            text: `✏️ <b>Custom License Key</b>\n\nSend duration in this format:\n<code>12 hours</code> or <code>15 days</code> or <code>30 minutes</code>\nOr add email: <code>7 days user@gmail.com</code>\nSend /cancel to cancel.`,
            parse_mode: 'HTML'
          });
        } else {
          const [, valStr, unit] = data.split('_');
          const created = store.createLicenseKey({ durationValue: Number(valStr || 30), durationUnit: unit || 'days' });
          await callTg('sendMessage', {
            chat_id: chatId,
            text: `✅ <b>License Key Created</b>\n\n🔑 Key: <code>${created.key}</code>\n⏳ Duration: ${created.durationLabel}`,
            parse_mode: 'HTML'
          });
        }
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

    const isAdmin = isAdminChat(chatId);

    // Admin replying to a forwarded user support message (native Telegram reply)
    if (isAdmin && msg.reply_to_message && forwardedSupportMap.has(msg.reply_to_message.message_id) && text) {
      const targetChatId = forwardedSupportMap.get(msg.reply_to_message.message_id);
      await callTg('sendMessage', {
        chat_id: targetChatId,
        text: `👨‍💻 <b>Admin Reply:</b>\n\n${escapeHtml(text)}`,
        parse_mode: 'HTML'
      }).catch(() => {});
      await callTg('sendMessage', { chat_id: chatId, text: `✅ Reply sent to <code>${targetChatId}</code>`, parse_mode: 'HTML' });
      return;
    }

    // Admin /reply <chatId> <message>
    if (isAdmin && text.startsWith('/reply ')) {
      const rest = text.slice('/reply '.length).trim();
      const sp = rest.indexOf(' ');
      if (sp > 0) {
        const targetChatId = rest.slice(0, sp).trim();
        const replyBody = rest.slice(sp + 1).trim();
        if (targetChatId && replyBody) {
          await callTg('sendMessage', {
            chat_id: targetChatId,
            text: `👨‍💻 <b>Admin Reply:</b>\n\n${escapeHtml(replyBody)}`,
            parse_mode: 'HTML'
          }).catch(() => {});
          await callTg('sendMessage', { chat_id: chatId, text: `✅ Reply sent to <code>${targetChatId}</code>`, parse_mode: 'HTML' });
          return;
        }
      }
    }

    // Admin Create License flow
    if (isAdmin && text === '🔑 Create License') {
      await sendLicenseMenu(chatId);
      return;
    }

    if (isAdmin && text.startsWith('/genkey')) {
      const parts = text.slice('/genkey'.length).trim().split(/\s+/).filter(Boolean);
      const val = Number(parts[0] || 30);
      const unitRaw = (parts[1] || 'days').toLowerCase();
      const unit = ['minutes', 'hours', 'days', 'lifetime'].includes(unitRaw) ? unitRaw : 'days';
      const email = parts[2] || '';
      const created = store.createLicenseKey({ durationValue: val, durationUnit: unit, assignedEmail: email });
      await callTg('sendMessage', {
        chat_id: chatId,
        text: `✅ <b>License Key Created</b>\n\n🔑 Key: <code>${created.key}</code>\n⏳ Duration: ${created.durationLabel}${email ? `\n📧 Email: ${escapeHtml(email)}` : ''}`,
        parse_mode: 'HTML'
      });
      return;
    }

    if (isAdmin && pendingCustomKeyAdmins.has(String(chatId))) {
      if (text === '/cancel') {
        pendingCustomKeyAdmins.delete(String(chatId));
        await callTg('sendMessage', { chat_id: chatId, text: '❌ License creation cancelled.' });
        return;
      }
      const m = text.match(/^(\d+)\s*(minutes?|mins?|hours?|hrs?|days?|lifetime)(?:\s+(\S+@\S+))?$/i);
      if (!m) {
        await callTg('sendMessage', { chat_id: chatId, text: '⚠️ Format: <code>12 hours</code> or <code>15 days</code> or <code>30 minutes</code> (or /cancel)', parse_mode: 'HTML' });
        return;
      }
      pendingCustomKeyAdmins.delete(String(chatId));
      const val = Number(m[1]);
      const uRaw = m[2].toLowerCase();
      const unit = uRaw.startsWith('min') ? 'minutes' : (uRaw.startsWith('h') ? 'hours' : (uRaw.startsWith('l') ? 'lifetime' : 'days'));
      const email = m[3] || '';
      const created = store.createLicenseKey({ durationValue: val, durationUnit: unit, assignedEmail: email });
      await callTg('sendMessage', {
        chat_id: chatId,
        text: `✅ <b>Custom License Created</b>\n\n🔑 Key: <code>${created.key}</code>\n⏳ Duration: ${created.durationLabel}${email ? `\n📧 Email: ${escapeHtml(email)}` : ''}`,
        parse_mode: 'HTML'
      });
      return;
    }

    if (isAdmin && text === '📢 Send Announcement') {
      pendingBroadcastAdmins.add(String(chatId));
      await callTg('sendMessage', {
        chat_id: chatId,
        text: '📢 <b>Admin Announcement</b>\n\nSend the message you want to broadcast to all users.\nSend /cancel to cancel.',
        parse_mode: 'HTML'
      });
      return;
    }

    if (isAdmin && pendingBroadcastAdmins.has(String(chatId))) {
      if (text === '/cancel') {
        pendingBroadcastAdmins.delete(String(chatId));
        await callTg('sendMessage', { chat_id: chatId, text: '❌ Announcement cancelled.' });
        return;
      }
      if (text && text !== '/start' && text !== '📲 Download APK') {
        pendingBroadcastAdmins.delete(String(chatId));
        const res = await broadcastToAll(text);
        await callTg('sendMessage', {
          chat_id: chatId,
          text: `✅ <b>Announcement Sent!</b>\n\nSent: ${res.sent}\nFailed: ${res.failed}\nTotal Users: ${res.total}`,
          parse_mode: 'HTML'
        });
        return;
      }
    }

    if (isAdmin && text.startsWith('/broadcast ')) {
      const body = text.slice('/broadcast '.length).trim();
      if (!body) {
        await callTg('sendMessage', { chat_id: chatId, text: 'Usage: /broadcast Your message here' });
        return;
      }
      const res = await broadcastToAll(body);
      await callTg('sendMessage', {
        chat_id: chatId,
        text: `✅ <b>Announcement Sent!</b>\n\nSent: ${res.sent}\nFailed: ${res.failed}\nTotal Users: ${res.total}`,
        parse_mode: 'HTML'
      });
      return;
    }

    if (text === '🔙 Exit Live Chat') {
      liveSupportUsers.delete(String(chatId));
      await sendWelcome(chatId, from.first_name || '');
      return;
    }

    if (text === '/start') {
      liveSupportUsers.delete(String(chatId));
      await sendWelcome(chatId, from.first_name || '');
    } else if (text === '📲 Download APK' || text.toLowerCase() === '/apk' || text.toLowerCase() === 'apk' || text.toLowerCase() === 'download') {
      await sendApkFile(chatId);
    } else if (text === '💬 Live Support' || text.toLowerCase() === '/support') {
      await sendSupportMenu(chatId);
    } else if (liveSupportUsers.has(String(chatId))) {
      // Forward user message to Admin (NO auto-reply)
      const adminId = String(store.telegramConfig.adminChatId || '').trim();
      if (adminId) {
        const userLabel = [from.first_name, from.username ? `@${from.username}` : ''].filter(Boolean).join(' ') || 'User';
        const fwd = await callTg('sendMessage', {
          chat_id: adminId,
          text:
            `💬 <b>Telegram Live Support</b>\n` +
            `👤 <b>From:</b> ${escapeHtml(userLabel)}\n` +
            `🆔 <b>Chat ID:</b> <code>${chatId}</code>\n\n` +
            `📝 ${escapeHtml(text || '(Media/Non-text message)')}\n\n` +
            `<i>Swipe-reply to this message or use:</i> <code>/reply ${chatId} ...</code>`,
          parse_mode: 'HTML'
        }).catch(() => null);
        if (fwd?.result?.message_id) {
          forwardedSupportMap.set(fwd.result.message_id, String(chatId));
        }
      }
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
          handleUpdate(upd).catch(() => {});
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
  broadcastToAll,
  notifyAdminAppSupport
};
