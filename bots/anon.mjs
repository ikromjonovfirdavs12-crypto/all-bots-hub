import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data', 'anon'); fs.mkdirSync(DATA_DIR, { recursive: true });
const AVATAR_PATH = path.join(__dirname, '..', 'assets', 'anon_avatar.jpg');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');

// =========================================================================
// 1. LOAD .env CONFIG
// =========================================================================
function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}
loadEnv(path.join(__dirname, '.env'));

export const BOT_TOKEN = (process.env.BOT_TOKEN_ANON || '').trim();
const OWNER_CODE = (process.env.OWNER_CODE || '').trim();
const ENABLE_KEEP_ALIVE = (process.env.ENABLE_KEEP_ALIVE || 'false').toLowerCase() === 'true';
const FREE_REPLY_LIMIT = Number(process.env.FREE_REPLY_LIMIT || 5);
const VIP_PRICE_STARS = Number(process.env.VIP_PRICE_STARS || 50);

if (!BOT_TOKEN) { console.warn('[anon] BOT_TOKEN_ANON not set'); }

const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
let BOT_USERNAME = 'ask_anonim_msg_bot';

// =========================================================================
// 2. STATELESS PERMANENT LINK & CALLBACK TOKEN CODEC (SURVIVES RESTARTS!)
// =========================================================================
const HMAC_KEY = crypto.createHash('sha256').update(`anon-mac:${BOT_TOKEN}`).digest();
const MASK_KEY = crypto.createHash('sha256').update(`anon-msk:${BOT_TOKEN}`).digest();

export function encodeUserId(userId) {
  const uidBuf = Buffer.alloc(8);
  uidBuf.writeBigUInt64BE(BigInt(String(userId)), 0);
  const mac = crypto.createHmac('sha256', HMAC_KEY).update(uidBuf).digest().subarray(0, 4);
  const mask = crypto.createHmac('sha256', MASK_KEY).update(mac).digest().subarray(0, 8);
  const enc = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) enc[i] = uidBuf[i] ^ mask[i];
  return Buffer.concat([enc, mac]).toString('base64url'); // 16 URL-safe chars
}

export function decodeUserId(token) {
  try {
    if (!token || typeof token !== 'string' || token.length !== 16) return null;
    const raw = Buffer.from(token, 'base64url');
    if (raw.length !== 12) return null;
    const enc = raw.subarray(0, 8);
    const mac = raw.subarray(8, 12);
    const mask = crypto.createHmac('sha256', MASK_KEY).update(mac).digest().subarray(0, 8);
    const uidBuf = Buffer.alloc(8);
    for (let i = 0; i < 8; i++) uidBuf[i] = enc[i] ^ mask[i];
    const expectedMac = crypto.createHmac('sha256', HMAC_KEY).update(uidBuf).digest().subarray(0, 4);
    if (!crypto.timingSafeEqual(mac, expectedMac)) return null;
    const id = uidBuf.readBigUInt64BE(0);
    return id > 0n ? id.toString() : null;
  } catch {
    return null;
  }
}

function getPersonalLink(userId) {
  return `https://t.me/${BOT_USERNAME}?start=u_${encodeUserId(userId)}`;
}

function getShareUrl(userId) {
  const link = getPersonalLink(userId);
  const text = '🎭 Напиши мне анонимное сообщение! Я не узнаю, кто ты 👇';
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}

// =========================================================================
// 3. STATS, BLOCKLIST & VIP (TELEGRAM STARS)
// =========================================================================
function loadStats() {
  try {
    if (fs.existsSync(STATS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
      return {
        admin_id: parsed.admin_id || '',
        total_messages: parsed.total_messages || 0,
        total_replies: parsed.total_replies || 0,
        total_stars: parsed.total_stars || 0,
        daily: parsed.daily || {},
        users: parsed.users || {},
        blocked: parsed.blocked || {}, // recipientId -> [senderId, ...]
      };
    }
  } catch {}
  return {
    admin_id: '',
    total_messages: 0,
    total_replies: 0,
    total_stars: 0,
    daily: {},
    users: {},
    blocked: {},
  };
}

const stats = loadStats();
if (process.env.ADMIN_ID && process.env.ADMIN_ID.trim()) {
  stats.admin_id = process.env.ADMIN_ID.trim();
}

function saveStats() {
  try {
    fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2));
  } catch (e) {
    console.error('[Stats save error]', e.message);
  }
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function isAdmin(userId) {
  return Boolean(stats.admin_id && String(userId) === String(stats.admin_id));
}

function isVip(userId) {
  if (isAdmin(userId)) return true;
  return Boolean(stats.users[String(userId)]?.is_vip);
}

const ALL_BOTS = [
  { u: 'freedownoald_bot', t: '⚡ Скачать видео и MP3 (TikTok/VK/Pinterest)' },
  { u: 'mysticker_bg_bot', t: '😎 Стикеры и удаление фона (ИИ)' },
  { u: 'ask_anonim_msg_bot', t: '🎭 Анонимные вопросы от друзей' },
  { u: 'slowed_circle_bot', t: '🎵 Slowed + Reverb, 8D и кружки' },
  { u: 'voice_tts_pro_bot', t: '🎙 Живая озвучка текста (как человек)' },
  { u: 'guard_chat_mod_bot', t: '🛡 Модератор и защита групп' },
];
const REF_BONUS = 3;

function buildOtherBotsKeyboard() {
  return {
    inline_keyboard: ALL_BOTS
      .filter((b) => b.u.toLowerCase() !== BOT_USERNAME.toLowerCase())
      .map((b) => [{ text: b.t, url: `https://t.me/${b.u}` }]),
  };
}

function getRefLink(userId) {
  return `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
}

function getRefShareUrl(userId) {
  const txt = '🎭 Крутой бот для анонимных вопросов в Telegram — поставь ссылку в профиль и узнай, что о тебе думают друзья! 👇';
  return `https://t.me/share/url?url=${encodeURIComponent(getRefLink(userId))}&text=${encodeURIComponent(txt)}`;
}

async function sendRefCard(chatId, userId) {
  const u = stats.users[String(userId)] || {};
  await sendText(
    chatId,
    `🎁 Пригласи друга и получи +${REF_BONUS} бесплатных анонимных ответов!\n\n` +
    `🔗 Твоя реферальная ссылка:\n${getRefLink(userId)}\n\n` +
    `👥 Приглашено друзей: ${u.referrals || 0} (бонус: +${u.bonus || 0} ответов)\n` +
    `Как только друг перейдёт и нажмёт Start — бонус начислится автоматически!`,
    {
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: '📤 Отправить другу', url: getRefShareUrl(userId) }]],
      },
    }
  );
}

function getRepliesLeft(userId) {
  if (isVip(userId)) return Infinity;
  const u = stats.users[String(userId)];
  return Math.max(0, FREE_REPLY_LIMIT + (u?.bonus || 0) - (u?.replies || 0));
}

function ensureUser(userId, from = null) {
  const id = String(userId);
  const now = new Date().toISOString();
  const prev = stats.users[id];
  stats.users[id] = {
    id,
    username: from?.username || prev?.username || '',
    name: from ? ([from.first_name, from.last_name].filter(Boolean).join(' ') || prev?.name || 'User') : (prev?.name || `User ${id}`),
    first_seen: prev?.first_seen || now,
    last_seen: from ? now : (prev?.last_seen || now),
    clicks: prev?.clicks || 0,
    received: prev?.received || 0,
    sent: prev?.sent || 0,
    replies: prev?.replies || 0,
    bonus: prev?.bonus || 0,
    referrals: prev?.referrals || 0,
    referred_by: prev?.referred_by || null,
    is_vip: Boolean(prev?.is_vip),
    vip_since: prev?.vip_since || null,
    charge_id: prev?.charge_id || null,
  };
  return stats.users[id];
}

function trackUser(from) {
  if (!from || !from.id) return false;
  const isNew = !stats.users[String(from.id)];
  ensureUser(from.id, from);
  saveStats();
  return isNew;
}

async function applyReferralIfNew(newUserId, referrerId, isNew) {
  const uid = String(newUserId);
  const rid = String(referrerId || '').replace(/\D/g, '');
  if (!isNew || !rid || rid === uid) return;
  const refU = ensureUser(rid);
  stats.users[uid].referred_by = rid;
  refU.bonus = (refU.bonus || 0) + REF_BONUS;
  refU.referrals = (refU.referrals || 0) + 1;
  saveStats();
  try {
    await sendText(rid, `🎉 По твоей ссылке пришёл новый друг!\nТебе начислено +${REF_BONUS} бесплатных ответов (всего бонусов: +${refU.bonus}).`);
  } catch {}
}

function grantVip(userId, chargeId = 'manual', starsPaid = 0) {
  const u = ensureUser(userId);
  u.is_vip = true;
  u.vip_since = new Date().toISOString();
  u.charge_id = chargeId;
  if (starsPaid > 0) stats.total_stars = (stats.total_stars || 0) + starsPaid;
  saveStats();
}

function isBlocked(recipientId, senderId) {
  const list = stats.blocked[String(recipientId)];
  return Array.isArray(list) && list.includes(String(senderId));
}

function blockSender(recipientId, senderId) {
  const rid = String(recipientId);
  const sid = String(senderId);
  if (!Array.isArray(stats.blocked[rid])) stats.blocked[rid] = [];
  if (!stats.blocked[rid].includes(sid)) {
    stats.blocked[rid].push(sid);
    saveStats();
  }
}

function formatAdminStats() {
  const allUsers = Object.values(stats.users);
  const nowMs = Date.now();
  const day = todayKey();
  const active24h = allUsers.filter((u) => nowMs - new Date(u.last_seen).getTime() <= 24 * 3600_000).length;
  const active7d = allUsers.filter((u) => nowMs - new Date(u.last_seen).getTime() <= 7 * 24 * 3600_000).length;
  const vipCount = allUsers.filter((u) => u.is_vip).length;
  const recent = [...allUsers]
    .sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen))
    .slice(0, 10)
    .map((u, i) => {
      const badge = isAdmin(u.id) ? ' 🛡ADMIN' : (u.is_vip ? ' 👑VIP' : '');
      return `${i + 1}. ${u.name}${u.username ? ` (@${u.username})` : ''}${badge} — 💌 ${u.received}`;
    });

  return [
    `📊 Статистика бота @${BOT_USERNAME}`,
    '',
    `👥 Всего пользователей: ${allUsers.length}`,
    `🟢 Активных за 24 часа: ${active24h}`,
    `📅 Активных за 7 дней: ${active7d}`,
    `👑 VIP пользователей: ${vipCount}`,
    `⭐ Заработано звёзд: ${stats.total_stars || 0} ⭐`,
    `💌 Всего анонимок: ${stats.total_messages || 0} (сегодня: ${stats.daily[day] || 0})`,
    `💬 Всего ответов: ${stats.total_replies || 0}`,
    recent.length ? `\n🕒 Последние пользователи:\n${recent.join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

function formatPersonalStats(userId) {
  const u = ensureUser(userId);
  const repliesLeft = getRepliesLeft(userId);
  const blockedCount = (stats.blocked[String(userId)] || []).length;
  const status = isAdmin(userId)
    ? '🛡 Владелец (♾️ VIP)'
    : u.is_vip
      ? '👑 VIP (♾️ безлимит)'
      : `🎁 Бесплатных ответов: ${repliesLeft}/${FREE_REPLY_LIMIT}`;

  return [
    '📊 Твоя статистика:',
    '',
    `👀 Переходов по твоей ссылке: ${u.clicks}`,
    `💌 Получено анонимок: ${u.received}`,
    `✉️ Отправлено анонимок: ${u.sent}`,
    `💬 Отправлено ответов: ${u.replies}`,
    `🚫 Заблокировано спамеров: ${blockedCount}`,
    '',
    status,
  ].join('\n');
}

// =========================================================================
// 4. TELEGRAM API HELPERS
// =========================================================================
async function tgCall(method, body = {}, isFormData = false) {
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
    body: isFormData ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) {
    throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  }
  return data.result;
}

async function sendText(chatId, text, extra = {}) {
  return tgCall('sendMessage', { chat_id: chatId, text, ...extra });
}

async function sendPhotoFile(chatId, filePath, caption = '', extra = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1020));
  if (extra.reply_markup) form.append('reply_markup', JSON.stringify(extra.reply_markup));
  const blob = await fs.openAsBlob(filePath, { type: 'image/jpeg' });
  form.append('photo', blob, 'avatar.jpg');
  return tgCall('sendPhoto', form, true);
}

const PACK10_PRICE_STARS = 10;
const PACK10_BONUS = 10;
const NY_PROMO_END_MS = new Date('2027-01-08T00:00:00+05:00').getTime();
function isNewYearPromo() { return Date.now() < NY_PROMO_END_MS; }
function getVipPrice() { return isNewYearPromo() ? 25 : VIP_PRICE_STARS; }
function getVipBtnText() {
  return isNewYearPromo()
    ? `🎄 VIP к НГ — 25 ⭐ (вместо ${VIP_PRICE_STARS} ⭐)`
    : `⭐ Купить VIP — ${VIP_PRICE_STARS} ⭐`;
}

async function sendPack10Invoice(chatId) {
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: `⚡ +${PACK10_BONUS} анонимных ответов`,
    description: `Добавляет +${PACK10_BONUS} дополнительных ответов на анонимки в @${BOT_USERNAME}!`,
    payload: `pack10_anon_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `+${PACK10_BONUS} ответов`, amount: PACK10_PRICE_STARS }],
  });
}

async function sendVipInvoice(chatId) {
  const price = getVipPrice();
  const promoTag = isNewYearPromo() ? '🎄 Новогодняя скидка -50%! ' : '';
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: isNewYearPromo() ? '🎄 Новогодний VIP навсегда' : '👑 VIP навсегда',
    description:
      `${promoTag}Открывает все VIP-функции в @${BOT_USERNAME} навсегда:\n` +
      `• ♾️ Безлимитные ответы на анонимки\n` +
      `• 🖼 Приём и отправка анонимных фото, голосовых, видео и кружков\n` +
      `• 🛡 Полный анти-спам`,
    payload: `vip_anon_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'VIP навсегда', amount: price }],
  });
}

async function sendHomeCard(chatId, userId, withPhoto = false) {
  const link = getPersonalLink(userId);
  const repliesLeft = getRepliesLeft(userId);
  const vipLine = isAdmin(userId)
    ? '🛡 Статус: Владелец (♾️ все VIP-функции)'
    : repliesLeft === Infinity
      ? '👑 Статус: VIP (♾️ безлимит + фото/голосовые)'
      : `🎁 Бесплатных ответов: ${repliesLeft}/${FREE_REPLY_LIMIT} (${isNewYearPromo() ? '🎄 VIP к НГ — 25 ⭐ вместо 50 ⭐' : `VIP навсегда — ${VIP_PRICE_STARS} ⭐`})`;

  const text = [
    '🎭 Получай анонимные вопросы от друзей прямо в Telegram!',
    '',
    '🔗 Твоя личная ссылка (нажми чтобы скопировать):',
    link,
    '',
    '📌 Поставь её в описание профиля Telegram, TikTok или Instagram — и жди анонимные сообщения!',
    '',
    vipLine,
  ].join('\n');

  const keyboard = [
    [{ text: '📤 Поделиться ссылкой', url: getShareUrl(userId) }],
    [
      { text: '📊 Моя статистика', callback_data: 'mystats' },
      { text: isVip(userId) ? '👑 VIP активен' : (isNewYearPromo() ? '🎄 VIP к НГ (25 ⭐)' : `⭐ Купить VIP (${VIP_PRICE_STARS} ⭐)`), callback_data: 'buy_vip' },
    ],
    [
      { text: `🎁 +${REF_BONUS} ответов за друга`, callback_data: 'ref_menu' },
      { text: '🤖 Другие боты', callback_data: 'other_bots' },
    ],
  ];

  if (withPhoto && fs.existsSync(AVATAR_PATH)) {
    await sendPhotoFile(chatId, AVATAR_PATH, text, { reply_markup: { inline_keyboard: keyboard } });
  } else {
    await sendText(chatId, text, {
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: keyboard },
    });
  }
}

// =========================================================================
// 5. ANONYMOUS CONVERSATION STATE
// =========================================================================
// userId -> { mode: 'ask' | 'reply', targetId: string, ts: number }
const pendingSessions = new Map();

function setSession(userId, mode, targetId) {
  pendingSessions.set(String(userId), { mode, targetId: String(targetId), ts: Date.now() });
  // Prune stale sessions (> 2 hours)
  for (const [k, v] of pendingSessions) {
    if (Date.now() - v.ts > 2 * 3600_000) pendingSessions.delete(k);
  }
}

async function deliverAnonymousPayload(targetId, msg, headerText, replyMarkup) {
  if (msg.text) {
    await sendText(targetId, `${headerText}\n\n${msg.text}`, { reply_markup: replyMarkup });
    return;
  }
  if (msg.sticker) {
    await sendText(targetId, `${headerText} (стикер):`, { reply_markup: replyMarkup });
    await tgCall('sendSticker', { chat_id: targetId, sticker: msg.sticker.file_id });
    return;
  }
  const cap = msg.caption ? `${headerText}\n\n${msg.caption}` : headerText;
  if (msg.photo && msg.photo.length > 0) {
    const fid = msg.photo[msg.photo.length - 1].file_id;
    await tgCall('sendPhoto', { chat_id: targetId, photo: fid, caption: cap.slice(0, 1020), reply_markup: replyMarkup });
    return;
  }
  if (msg.voice) {
    await tgCall('sendVoice', { chat_id: targetId, voice: msg.voice.file_id, caption: cap.slice(0, 1020), reply_markup: replyMarkup });
    return;
  }
  if (msg.video_note) {
    await sendText(targetId, `${headerText} (кружок):`, { reply_markup: replyMarkup });
    await tgCall('sendVideoNote', { chat_id: targetId, video_note: msg.video_note.file_id });
    return;
  }
  if (msg.video) {
    await tgCall('sendVideo', { chat_id: targetId, video: msg.video.file_id, caption: cap.slice(0, 1020), reply_markup: replyMarkup });
    return;
  }
  if (msg.animation) {
    await tgCall('sendAnimation', { chat_id: targetId, animation: msg.animation.file_id, caption: cap.slice(0, 1020), reply_markup: replyMarkup });
    return;
  }
  throw new Error('UNSUPPORTED_TYPE');
}

// =========================================================================
// 6. UPDATE DISPATCHER
// =========================================================================
export async function handleUpdate(upd) {
  if (upd.pre_checkout_query) {
    try {
      await tgCall('answerPreCheckoutQuery', {
        pre_checkout_query_id: upd.pre_checkout_query.id,
        ok: true,
      });
    } catch (e) {
      console.error('[PreCheckout error]', e.message);
    }
    return;
  }

  if (upd.message?.successful_payment) {
    const msg = upd.message;
    const sp = msg.successful_payment;
    trackUser(msg.from);
    if ((sp.invoice_payload || '').startsWith('pack10_')) {
      const u = ensureUser(msg.from.id, msg.from);
      u.bonus = (u.bonus || 0) + PACK10_BONUS;
      stats.total_stars = (stats.total_stars || 0) + (sp.total_amount || PACK10_PRICE_STARS);
      saveStats();
      await sendText(
        msg.chat.id,
        `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n⚡ Вам начислено +${PACK10_BONUS} анонимных ответов (доступно: ${getRepliesLeft(msg.from.id)})!`
      );
      return;
    }
    grantVip(msg.from.id, sp.telegram_payment_charge_id, sp.total_amount || VIP_PRICE_STARS);
    console.log(`[VIP PAID] User ${msg.from.id} paid ${sp.total_amount} ${sp.currency}`);
    await sendText(
      msg.chat.id,
      `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n👑 Вам открыт VIP навсегда: безлимитные ответы + анонимные фото, голосовые и кружки!`
    );
    return;
  }

  if (upd.message) {
    const msg = upd.message;
    const chatId = msg.chat.id;
    const userId = String(msg.from?.id || chatId);
    const isNewUser = trackUser(msg.from);

    const text = (msg.text || '').trim();

    // Handle /start and deep link /start u_<token> or /start ref_<id>
    if (text === '/start' || text.startsWith('/start ')) {
      pendingSessions.delete(userId);
      const param = text.split(/\s+/)[1] || '';

      if (param.startsWith('ref_')) {
        await applyReferralIfNew(userId, param.slice(4), isNewUser);
        await sendHomeCard(chatId, userId, true);
        return;
      }

      if (param.startsWith('u_')) {
        const targetId = decodeUserId(param.slice(2));
        if (!targetId) {
          await sendText(chatId, '❌ Ссылка недействительна. Вот твоя собственная ссылка:');
          await sendHomeCard(chatId, userId, false);
          return;
        }
        if (targetId === userId) {
          await sendText(chatId, '😄 Это твоя собственная ссылка! Отправь её друзьям или вставь в профиль TikTok / Instagram / Telegram.');
          await sendHomeCard(chatId, userId, false);
          return;
        }

        const recipient = ensureUser(targetId);
        recipient.clicks = (recipient.clicks || 0) + 1;
        saveStats();

        setSession(userId, 'ask', targetId);
        await sendText(
          chatId,
          '🎭 Напиши анонимное сообщение этому человеку!\n\n' +
          '• Он НЕ узнает, кто ты.\n' +
          '• Можно отправить текст или стикер (а с VIP — ещё фото, голосовое или кружок).\n\n' +
          '👇 Просто отправь сообщение в этот чат:',
          {
            reply_markup: {
              inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel' }]],
            },
          }
        );
        return;
      }

      await sendHomeCard(chatId, userId, true);
      return;
    }

    if (text === '/ref' || text === '/invite') {
      await sendRefCard(chatId, userId);
      return;
    }

    if (text === '/bots') {
      await sendText(chatId, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
        reply_markup: buildOtherBotsKeyboard(),
      });
      return;
    }

    if (text === '/link' || text === '/help') {
      pendingSessions.delete(userId);
      await sendHomeCard(chatId, userId, false);
      return;
    }

    if (text === '/mystats') {
      await sendText(chatId, formatPersonalStats(userId));
      return;
    }

    if (text === '/myid') {
      await sendText(chatId, `🆔 Ваш Telegram ID: ${userId}`);
      return;
    }

    if (text === '/unblockall') {
      stats.blocked[userId] = [];
      saveStats();
      await sendText(chatId, '✅ Список заблокированных очищен.');
      return;
    }

    if (text.startsWith('/owner')) {
      const code = text.split(/\s+/)[1] || '';
      if (OWNER_CODE && code === OWNER_CODE) {
        stats.admin_id = userId;
        saveStats();
        await sendText(
          chatId,
          `🛡 Вы назначены владельцем @${BOT_USERNAME}!\n\n• Для вас все VIP-функции ♾️ БЕСПЛАТНО навсегда.\n• Доступны команды /stats и /grant <user_id>.`
        );
      } else {
        await sendText(chatId, '❌ Неверный код владельца.');
      }
      return;
    }

    if (text.startsWith('/grant')) {
      if (!isAdmin(userId)) {
        await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
        return;
      }
      const target = text.split(/\s+/)[1];
      if (!target) {
        await sendText(chatId, 'Использование: /grant <telegram_user_id>');
        return;
      }
      grantVip(target, 'admin_gift', 0);
      await sendText(chatId, `👑 Пользователю ${target} выдан бесплатный VIP навсегда!`);
      return;
    }

    if (/^\/stats(?:@\w+)?$/i.test(text)) {
      if (stats.admin_id && !isAdmin(userId)) {
        await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
        return;
      }
      await sendText(chatId, formatAdminStats());
      return;
    }

    if (text === '/vip' || text === '/buy') {
      if (isVip(userId)) {
        await sendText(chatId, isAdmin(userId) ? '🛡 Вы владелец — у вас уже открыт ♾️ VIP!' : '👑 У вас уже активен VIP навсегда!');
        return;
      }
      await sendText(chatId, '⭐ Выберите подходящий пакет:', {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} ответов — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
          ],
        },
      });
      return;
    }

    if (text === '/paysupport') {
      await sendText(chatId, '⭐ По вопросам оплаты Telegram Stars обращайтесь к владельцу бота.');
      return;
    }

    // Active anonymous send/reply session!
    const session = pendingSessions.get(userId);
    if (session) {
      const { mode, targetId } = session;

      // Media gate: text & stickers are free for everyone; photo/voice/video/circle require VIP (sender OR recipient)
      const isRichMedia = Boolean(msg.photo || msg.voice || msg.video || msg.video_note || msg.animation);
      if (isRichMedia && !isVip(userId) && !isVip(targetId)) {
        await sendText(
          chatId,
          `🔒 Анонимные фото, голосовые и кружки доступны с 👑 VIP (${VIP_PRICE_STARS} ⭐).\n\nОтправь пока текстом или стикером — или открой VIP навсегда:`,
          {
            reply_markup: {
              inline_keyboard: [[{ text: `⭐ Открыть VIP — ${VIP_PRICE_STARS} ⭐`, callback_data: 'buy_vip' }]],
            },
          }
        );
        return;
      }

      if (mode === 'ask' && isBlocked(targetId, userId)) {
        pendingSessions.delete(userId);
        await sendText(chatId, '🚫 Получатель ограничил приём анонимных сообщений.');
        return;
      }

      if (mode === 'reply' && getRepliesLeft(userId) <= 0) {
        pendingSessions.delete(userId);
        await sendText(
          chatId,
          `🔒 Бесплатный лимит ответов исчерпан!\n\nОткрой 👑 VIP за ${VIP_PRICE_STARS} ⭐ или пригласи друга за +${REF_BONUS} бесплатных ответов:`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: `⚡ +${PACK10_BONUS} ответов — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
                [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
                [{ text: `🎁 Пригласить друга (+${REF_BONUS} ответов)`, callback_data: 'ref_menu' }],
              ],
            },
          }
        );
        return;
      }

      pendingSessions.delete(userId);
      const myToken = encodeUserId(userId);
      const targetToken = encodeUserId(targetId);

      try {
        if (mode === 'ask') {
          await deliverAnonymousPayload(
            targetId,
            msg,
            '💌 Тебе пришло новое анонимное сообщение!',
            {
              inline_keyboard: [
                [
                  { text: '💬 Ответить анонимно', callback_data: `rep:${myToken}` },
                  { text: '🚫 Заблокировать', callback_data: `blk:${myToken}` },
                ],
              ],
            }
          );

          const senderU = ensureUser(userId);
          const targetU = ensureUser(targetId);
          senderU.sent = (senderU.sent || 0) + 1;
          targetU.received = (targetU.received || 0) + 1;
          stats.total_messages = (stats.total_messages || 0) + 1;
          const day = todayKey();
          stats.daily[day] = (stats.daily[day] || 0) + 1;
          saveStats();

          const myLink = getPersonalLink(userId);
          await sendText(
            chatId,
            '✅ Анонимное сообщение доставлено!\n\n' +
            '🔥 Хочешь тоже получать анонимные вопросы от друзей?\n' +
            `Вот твоя личная ссылка:\n${myLink}`,
            {
              disable_web_page_preview: true,
              reply_markup: {
                inline_keyboard: [
                  [{ text: '✍️ Написать этому человеку ещё', callback_data: `ask:${targetToken}` }],
                  [{ text: '📤 Поделиться своей ссылкой', url: getShareUrl(userId) }],
                ],
              },
            }
          );
        } else {
          // Anonymous reply!
          await deliverAnonymousPayload(
            targetId,
            msg,
            '💬 Тебе пришёл ответ на твоё анонимное сообщение!',
            {
              inline_keyboard: [
                [{ text: '✍️ Ответить ещё раз анонимно', callback_data: `ask:${myToken}` }],
              ],
            }
          );

          const replier = ensureUser(userId);
          replier.replies = (replier.replies || 0) + 1;
          stats.total_replies = (stats.total_replies || 0) + 1;
          saveStats();

          const left = getRepliesLeft(userId);
          const note = left === Infinity ? '♾️ VIP безлимит' : `Осталось бесплатных ответов: ${left}/${FREE_REPLY_LIMIT}`;
          await sendText(chatId, `✅ Ответ отправлен анонимно!\n${note}`);
        }
      } catch (err) {
        if (err.message === 'UNSUPPORTED_TYPE') {
          await sendText(chatId, '⚠️ Можно отправлять текст, стикеры, фото, голосовые, видео и кружки.');
        } else {
          console.error('[Deliver error]', err.message);
          await sendText(chatId, '❌ Не удалось доставить сообщение (возможно, получатель остановил бота).');
        }
      }
      return;
    }

    // No active session — remind user of their personal link!
    await sendHomeCard(chatId, userId, false);
    return;
  }

  if (upd.callback_query) {
    const cq = upd.callback_query;
    const chatId = cq.message.chat.id;
    const userId = String(cq.from.id);
    trackUser(cq.from);
    const data = cq.data || '';

    try {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
    } catch {}

    if (data === 'cancel') {
      pendingSessions.delete(userId);
      await sendText(chatId, '❌ Отменено. Чтобы получить свою ссылку, нажми /start.');
      return;
    }

    if (data === 'ref_menu') {
      await sendRefCard(chatId, userId);
      return;
    }

    if (data === 'other_bots') {
      await sendText(chatId, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
        reply_markup: buildOtherBotsKeyboard(),
      });
      return;
    }

    if (data === 'mystats') {
      await sendText(chatId, formatPersonalStats(userId));
      return;
    }

    if (data === 'buy_pack10') {
      if (isVip(userId)) {
        await sendText(chatId, '👑 У тебя уже активен VIP навсегда!');
      } else {
        await sendPack10Invoice(chatId);
      }
      return;
    }

    if (data === 'buy_vip') {
      if (isVip(userId)) {
        await sendText(chatId, '👑 У тебя уже активен VIP навсегда!');
      } else {
        await sendVipInvoice(chatId);
      }
      return;
    }

    if (data.startsWith('ask:')) {
      const targetId = decodeUserId(data.slice(4));
      if (!targetId) return;
      setSession(userId, 'ask', targetId);
      await sendText(chatId, '✍️ Напиши следующее анонимное сообщение (он не узнает, кто ты):', {
        reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel' }]] },
      });
      return;
    }

    if (data.startsWith('rep:')) {
      const senderId = decodeUserId(data.slice(4));
      if (!senderId) return;
      if (getRepliesLeft(userId) <= 0) {
        await sendText(
          chatId,
          `🔒 Бесплатные ответы закончились!\nОткрой 👑 VIP за ${VIP_PRICE_STARS} ⭐ или пригласи друга за +${REF_BONUS} бесплатных ответов:`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: `⚡ +${PACK10_BONUS} ответов — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
                [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
                [{ text: `🎁 Пригласить друга (+${REF_BONUS} ответов)`, callback_data: 'ref_menu' }],
              ],
            },
          }
        );
        return;
      }
      setSession(userId, 'reply', senderId);
      await sendText(chatId, '💬 Напиши свой ответ — бот отправит его автору анонимки:', {
        reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel' }]] },
      });
      return;
    }

    if (data.startsWith('blk:')) {
      const senderId = decodeUserId(data.slice(4));
      if (!senderId) return;
      blockSender(userId, senderId);
      await sendText(chatId, '🚫 Отправитель заблокирован и больше не сможет писать тебе анонимно.\n(Сбросить блокировки: /unblockall)');
    }
  }
}

// =========================================================================
// 7. SERVER & STARTUP
// =========================================================================
export const WEBHOOK_SECRET = crypto.createHash('sha256').update(`wh:${BOT_TOKEN}`).digest('hex').slice(0, 32);
const PUBLIC_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');


export async function initHubBot(webhookUrl) {
  const me = await tgCall('getMe');
  if (typeof BOT_USERNAME !== 'undefined') {
    try { BOT_USERNAME = me.username || BOT_USERNAME; } catch {}
  }
  await tgCall('setWebhook', {
    url: webhookUrl,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query', 'pre_checkout_query'],
  });
}
