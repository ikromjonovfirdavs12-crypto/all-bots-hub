import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data', 'mod'); fs.mkdirSync(DATA_DIR, { recursive: true });
const AVATAR_PATH = path.join(__dirname, '..', 'assets', 'mod_avatar.jpg');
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

export const BOT_TOKEN = (process.env.BOT_TOKEN_MOD || '').trim();
const OWNER_CODE = (process.env.OWNER_CODE || '').trim();
const ENABLE_KEEP_ALIVE = (process.env.ENABLE_KEEP_ALIVE || 'false').toLowerCase() === 'true';
const VIP_PRICE_STARS = Number(process.env.VIP_PRICE_STARS || 50);

if (!BOT_TOKEN) { console.warn('[mod] BOT_TOKEN_MOD not set'); }

const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
let BOT_USERNAME = 'guard_chat_mod_bot';

// =========================================================================
// 2. DATA STORE (GROUPS, WARNS, VIP & GLOBAL STATS)
// =========================================================================
function loadStats() {
  try {
    if (fs.existsSync(STATS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
      return {
        admin_id: parsed.admin_id || '',
        total_deleted: parsed.total_deleted || 0,
        total_stars: parsed.total_stars || 0,
        users: parsed.users || {},
        groups: parsed.groups || {},
      };
    }
  } catch {}
  return { admin_id: '', total_deleted: 0, total_stars: 0, users: {}, groups: {} };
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

function isBotOwner(userId) {
  return Boolean(stats.admin_id && String(userId) === String(stats.admin_id));
}

function isVip(userId) {
  if (isBotOwner(userId)) return true;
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
const REF_BONUS_WORDS = 5;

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
  const txt = '🛡 Крутой бесплатный бот-модератор для групп Telegram (капча, анти-ссылки, анти-мат, варны, мут)! Попробуй 👇';
  return `https://t.me/share/url?url=${encodeURIComponent(getRefLink(userId))}&text=${encodeURIComponent(txt)}`;
}

async function sendRefCard(chatId, userId) {
  const u = stats.users[String(userId)] || {};
  await sendText(
    chatId,
    `🎁 Пригласи друга-админа и получи +${REF_BONUS_WORDS} дополнительных стоп-слов для твоих групп!\n\n` +
    `🔗 Твоя реферальная ссылка:\n${getRefLink(userId)}\n\n` +
    `👥 Приглашено друзей: ${u.referrals || 0} (бонус: +${u.bonus_words || 0} стоп-слов)`,
    {
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: '📤 Отправить другу', url: getRefShareUrl(userId) }]],
      },
    }
  );
}

function trackUser(from) {
  if (!from || !from.id) return false;
  const id = String(from.id);
  const now = new Date().toISOString();
  const prev = stats.users[id];
  const isNew = !prev;
  stats.users[id] = {
    id,
    username: from.username || prev?.username || '',
    name: [from.first_name, from.last_name].filter(Boolean).join(' ') || prev?.name || 'User',
    first_seen: prev?.first_seen || now,
    last_seen: now,
    bonus_words: prev?.bonus_words || 0,
    referrals: prev?.referrals || 0,
    referred_by: prev?.referred_by || null,
    is_vip: Boolean(prev?.is_vip),
    vip_since: prev?.vip_since || null,
    charge_id: prev?.charge_id || null,
  };
  saveStats();
  return isNew;
}

async function applyReferralIfNew(newUserId, referrerId, isNew) {
  const uid = String(newUserId);
  const rid = String(referrerId || '').replace(/\D/g, '');
  if (!isNew || !rid || rid === uid) return;
  if (!stats.users[rid]) {
    const now = new Date().toISOString();
    stats.users[rid] = { id: rid, username: '', name: `User ${rid}`, first_seen: now, last_seen: now, bonus_words: 0, referrals: 0, is_vip: false };
  }
  stats.users[uid].referred_by = rid;
  stats.users[rid].bonus_words = (stats.users[rid].bonus_words || 0) + REF_BONUS_WORDS;
  stats.users[rid].referrals = (stats.users[rid].referrals || 0) + 1;
  saveStats();
  try {
    await sendText(rid, `🎉 По твоей ссылке пришёл новый друг!\nТебе начислено +${REF_BONUS_WORDS} дополнительных стоп-слов для твоих групп!`);
  } catch {}
}

function grantVip(userId, chargeId = 'manual', starsPaid = 0) {
  const id = String(userId);
  const now = new Date().toISOString();
  if (!stats.users[id]) {
    stats.users[id] = { id, username: '', name: `User ${id}`, first_seen: now, last_seen: now };
  }
  stats.users[id].is_vip = true;
  stats.users[id].vip_since = now;
  stats.users[id].charge_id = chargeId;
  if (starsPaid > 0) stats.total_stars = (stats.total_stars || 0) + starsPaid;
  saveStats();
}

function getGroup(chatId, title = '') {
  const gid = String(chatId);
  if (!stats.groups[gid]) {
    stats.groups[gid] = {
      id: gid,
      title: title || `Group ${gid}`,
      antilink: true,
      antimat: true,
      captcha: true,
      antiflood: true,
      welcome: true,
      welcome_text: '👋 Добро пожаловать, {name}! Соблюдайте правила чата (/rules).',
      rules: '📜 Правила чата:\n1. Без спама и сторонних ссылок.\n2. Уважайте участников, без оскорблений и мата.\n3. Без флуда.',
      words: [],
      warns: {},
      deleted: 0,
    };
    saveStats();
  } else if (title && stats.groups[gid].title !== title) {
    stats.groups[gid].title = title;
  }
  return stats.groups[gid];
}

function formatOwnerStats() {
  const users = Object.values(stats.users);
  const groups = Object.values(stats.groups);
  const vipCount = users.filter((u) => u.is_vip).length;
  const gList = groups
    .slice(0, 10)
    .map((g, i) => `${i + 1}. ${g.title} — 🗑 ${g.deleted || 0}`);

  return [
    `📊 Статистика @${BOT_USERNAME}`,
    '',
    `👥 Пользователей в ЛС: ${users.length}`,
    `🛡 Защищаемых групп: ${groups.length}`,
    `👑 VIP пользователей: ${vipCount}`,
    `⭐ Заработано звёзд: ${stats.total_stars || 0} ⭐`,
    `🗑 Удалено спама/нарушений: ${stats.total_deleted || 0}`,
    gList.length ? `\n💬 Группы:\n${gList.join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

// =========================================================================
// 3. TELEGRAM API HELPERS & ADMIN CACHE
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

async function sendTempText(chatId, text, deleteAfterMs = 9000) {
  try {
    const m = await sendText(chatId, text);
    setTimeout(() => {
      tgCall('deleteMessage', { chat_id: chatId, message_id: m.message_id }).catch(() => {});
    }, deleteAfterMs);
    return m;
  } catch {
    return null;
  }
}

async function editText(chatId, messageId, text, extra = {}) {
  try {
    return await tgCall('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra });
  } catch {
    return null;
  }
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
const PACK10_WORDS = 15;
const NY_PROMO_END_MS = new Date('2027-01-08T00:00:00+05:00').getTime();
function isNewYearPromo() { return Date.now() < NY_PROMO_END_MS; }
function getVipPrice() { return isNewYearPromo() ? 25 : VIP_PRICE_STARS; }
function getVipBtnText() {
  return isNewYearPromo()
    ? `🎄 VIP Модератор к НГ — 25 ⭐ (вместо ${VIP_PRICE_STARS} ⭐)`
    : `👑 VIP Модератор навсегда — ${VIP_PRICE_STARS} ⭐`;
}

async function sendPack10Invoice(chatId) {
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: `⚡ +${PACK10_WORDS} стоп-слов`,
    description: `Добавляет +${PACK10_WORDS} дополнительных стоп-слов для защиты твоих групп в @${BOT_USERNAME}!`,
    payload: `pack10_mod_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `+${PACK10_WORDS} стоп-слов`, amount: PACK10_PRICE_STARS }],
  });
}

async function sendVipInvoice(chatId) {
  const price = getVipPrice();
  const promoTag = isNewYearPromo() ? '🎄 Новогодняя скидка -50%! ' : '';
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: isNewYearPromo() ? '🎄 Новогодний VIP Модератор' : '👑 VIP Модератор навсегда',
    description:
      `${promoTag}Открывает расширенные возможности в @${BOT_USERNAME}:\n` +
      `• До 50 своих стоп-слов на группу\n` +
      `• Настройка своего приветствия и правил без ограничений\n` +
      `• Приоритетная защита всех твоих чатов`,
    payload: `vip_mod_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'VIP Модератор навсегда', amount: price }],
  });
}

// Cache group admin status for 60s to keep moderation instant
const adminCache = new Map(); // `${chatId}:${userId}` -> { isAdmin, ts }
async function isGroupAdmin(chatId, userId) {
  if (isBotOwner(userId)) return true;
  const key = `${chatId}:${userId}`;
  const cached = adminCache.get(key);
  if (cached && Date.now() - cached.ts < 60_000) return cached.isAdmin;
  try {
    const m = await tgCall('getChatMember', { chat_id: chatId, user_id: userId });
    const ok = ['creator', 'administrator'].includes(m.status);
    adminCache.set(key, { isAdmin: ok, ts: Date.now() });
    return ok;
  } catch {
    return false;
  }
}

function getAddToGroupUrl() {
  return `https://t.me/${BOT_USERNAME}?startgroup=true&admin=delete_messages+restrict_members+invite_users+pin_messages`;
}

function buildSettingsMarkup(g) {
  const onOff = (v) => (v ? '✅ ВКЛ' : '❌ ВЫКЛ');
  return {
    inline_keyboard: [
      [{ text: `🔗 Анти-ссылки: ${onOff(g.antilink)}`, callback_data: 'cfg:antilink' }],
      [{ text: `🤬 Анти-мат и стоп-слова: ${onOff(g.antimat)}`, callback_data: 'cfg:antimat' }],
      [{ text: `🛡 Капча новичков: ${onOff(g.captcha)}`, callback_data: 'cfg:captcha' }],
      [{ text: `🌊 Анти-флуд: ${onOff(g.antiflood)}`, callback_data: 'cfg:antiflood' }],
      [{ text: `👋 Приветствие: ${onOff(g.welcome)}`, callback_data: 'cfg:welcome' }],
    ],
  };
}

// =========================================================================
// 4. CONTENT FILTERS & FLOOD DETECTOR
// =========================================================================
const LINK_RE = /(?:https?:\/\/|t\.me\/|telegram\.me\/|tg:\/\/|www\.|[a-z0-9-]+\.(?:ru|com|net|org|io|me|uz|kz|ua|info|xyz|top|shop|site)\b)/i;

// Common Russian profanity roots (kept compact & accurate to avoid false positives)
const BAD_WORDS_RE = /(?:^|[^а-яёa-z])(?:бля[тд]?[ьяиуео]?|ху[йяеюи][а-яё]*|пизд[а-яё]*|еб[ауиоё][а-яё]*|ёб[а-яё]*|сук[аиуе]|сучк[аиу]|пидор[а-яё]*|гандон[а-яё]*|шлюх[аиу]|мраз[ьи]|уеб[а-яё]*|наху[йя]|поху[йя]|заеб[а-яё]*|ебан[а-яё]*)(?:[^а-яёa-z]|$)/i;

function hasLink(msg) {
  const text = msg.text || msg.caption || '';
  if (LINK_RE.test(text)) return true;
  const entities = msg.entities || msg.caption_entities || [];
  return entities.some((e) => e.type === 'url' || e.type === 'text_link');
}

function hasBadWord(msg, customWords = []) {
  const text = (msg.text || msg.caption || '').toLowerCase();
  if (!text) return false;
  if (BAD_WORDS_RE.test(text)) return true;
  for (const w of customWords) {
    if (w && text.includes(w.toLowerCase())) return true;
  }
  return false;
}

// Flood tracker: `${chatId}:${userId}` -> timestamps[]
const floodMap = new Map();
function isFlooding(chatId, userId) {
  const key = `${chatId}:${userId}`;
  const now = Date.now();
  const list = (floodMap.get(key) || []).filter((t) => now - t < 5000);
  list.push(now);
  floodMap.set(key, list);
  return list.length >= 6;
}

function parseDurationSec(arg) {
  if (!arg) return 3600; // default 1 hour
  const m = String(arg).trim().match(/^(\d+)\s*([smhdмчд]?)$/i);
  if (!m) return 3600;
  const n = Math.max(1, parseInt(m[1], 10));
  const u = (m[2] || 'm').toLowerCase();
  if (u === 's') return Math.max(30, n);
  if (u === 'h' || u === 'ч') return n * 3600;
  if (u === 'd' || u === 'д') return n * 86400;
  return n * 60;
}

function formatSec(sec) {
  if (sec >= 86400) return `${Math.round(sec / 86400)} дн.`;
  if (sec >= 3600) return `${Math.round(sec / 3600)} ч.`;
  return `${Math.max(1, Math.round(sec / 60))} мин.`;
}

function userLabel(u) {
  if (!u) return 'Пользователь';
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Пользователь';
  return u.username ? `${name} (@${u.username})` : name;
}

async function muteMember(chatId, userId, durationSec) {
  const untilDate = Math.floor(Date.now() / 1000) + Math.max(35, durationSec);
  return tgCall('restrictChatMember', {
    chat_id: chatId,
    user_id: userId,
    until_date: untilDate,
    permissions: {
      can_send_messages: false,
      can_send_audios: false,
      can_send_documents: false,
      can_send_photos: false,
      can_send_videos: false,
      can_send_video_notes: false,
      can_send_voice_notes: false,
      can_send_polls: false,
      can_send_other_messages: false,
      can_add_web_page_previews: false,
    },
  });
}

async function unmuteMember(chatId, userId) {
  return tgCall('restrictChatMember', {
    chat_id: chatId,
    user_id: userId,
    permissions: {
      can_send_messages: true,
      can_send_audios: true,
      can_send_documents: true,
      can_send_photos: true,
      can_send_videos: true,
      can_send_video_notes: true,
      can_send_voice_notes: true,
      can_send_polls: true,
      can_send_other_messages: true,
      can_add_web_page_previews: true,
    },
  });
}

// =========================================================================
// 5. UPDATE DISPATCHER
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
      const id = String(msg.from.id);
      if (stats.users[id]) {
        stats.users[id].bonus_words = (stats.users[id].bonus_words || 0) + PACK10_WORDS;
      }
      stats.total_stars = (stats.total_stars || 0) + (sp.total_amount || PACK10_PRICE_STARS);
      saveStats();
      await sendText(
        msg.chat.id,
        `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n⚡ Вам добавлено +${PACK10_WORDS} стоп-слов для ваших групп!`
      );
      return;
    }
    grantVip(msg.from.id, sp.telegram_payment_charge_id, sp.total_amount || VIP_PRICE_STARS);
    await sendText(
      msg.chat.id,
      `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n👑 Вам открыт VIP Модератор навсегда — до 50 стоп-слов на группу и все расширенные настройки!`
    );
    return;
  }

  if (upd.message) {
    const msg = upd.message;
    const chat = msg.chat;
    const chatId = chat.id;
    const isGroup = chat.type === 'group' || chat.type === 'supergroup';
    const userId = msg.from?.id;

    // -----------------------------------------------------------------------
    // A. NEW GROUP MEMBERS (CAPTCHA + WELCOME)
    // -----------------------------------------------------------------------
    if (isGroup && Array.isArray(msg.new_chat_members) && msg.new_chat_members.length > 0) {
      const g = getGroup(chatId, chat.title);
      for (const member of msg.new_chat_members) {
        if (member.is_bot) {
          if (member.username?.toLowerCase() === BOT_USERNAME.toLowerCase()) {
            await sendText(
              chatId,
              '🛡 Привет! Я Модератор чата.\n\n' +
              'Чтобы я мог удалять спам, ссылки, мат и включать капчу, выдайте мне права администратора (удаление сообщений и блокировка участников).\n\n' +
              '⚙️ Настройки защиты: /settings'
            );
          }
          continue;
        }

        const name = userLabel(member);
        if (g.captcha) {
          try {
            await muteMember(chatId, member.id, 3600);
            const capMsg = await sendText(
              chatId,
              `🛡 ${name}, добро пожаловать!\nНажми кнопку ниже, чтобы подтвердить, что ты не бот, и получить право писать в чат:`,
              {
                reply_markup: {
                  inline_keyboard: [[{ text: '✅ Я не бот', callback_data: `cap:${member.id}` }]],
                },
              }
            );
            // Auto-clean captcha prompt after 5 minutes if ignored
            setTimeout(() => {
              tgCall('deleteMessage', { chat_id: chatId, message_id: capMsg.message_id }).catch(() => {});
            }, 5 * 60_000);
          } catch {
            // Bot may not be admin yet — fall back to simple welcome
            if (g.welcome) {
              await sendTempText(chatId, g.welcome_text.replace(/\{name\}/g, name), 30_000);
            }
          }
        } else if (g.welcome) {
          await sendTempText(chatId, g.welcome_text.replace(/\{name\}/g, name), 30_000);
        }
      }
      return;
    }

    const rawText = (msg.text || '').trim();
    const cmdPart = rawText.split(/\s+/)[0] || '';
    const cmd = cmdPart.toLowerCase().replace(new RegExp(`@${BOT_USERNAME.toLowerCase()}$`), '');
    const rest = rawText.slice(cmdPart.length).trim();

    // -----------------------------------------------------------------------
    // B. PRIVATE CHAT COMMANDS
    // -----------------------------------------------------------------------
    if (!isGroup) {
      const isNewUser = trackUser(msg.from);

      if (cmd === '/start' && rest.startsWith('ref_')) {
        await applyReferralIfNew(userId, rest.slice(4), isNewUser);
      }

      if (cmd === '/ref' || cmd === '/invite') {
        await sendRefCard(chatId, userId);
        return;
      }

      if (cmd === '/bots') {
        await sendText(chatId, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
          reply_markup: buildOtherBotsKeyboard(),
        });
        return;
      }

      if (cmd === '/myid') {
        await sendText(chatId, `🆔 Ваш Telegram ID: ${userId}`);
        return;
      }

      if (cmd === '/owner') {
        if (OWNER_CODE && rest === OWNER_CODE) {
          stats.admin_id = String(userId);
          saveStats();
          await sendText(chatId, `🛡 Вы назначены владельцем @${BOT_USERNAME}!\n• ♾️ VIP навсегда во всех группах\n• Доступны /stats и /grant <id>`);
        } else {
          await sendText(chatId, '❌ Неверный код владельца.');
        }
        return;
      }

      if (cmd === '/grant') {
        if (!isBotOwner(userId)) {
          await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
          return;
        }
        if (!rest) {
          await sendText(chatId, 'Использование: /grant <telegram_user_id>');
          return;
        }
        grantVip(rest, 'admin_gift', 0);
        await sendText(chatId, `👑 Пользователю ${rest} выдан бесплатный VIP Модератор!`);
        return;
      }

      if (cmd === '/stats') {
        if (stats.admin_id && !isBotOwner(userId)) {
          await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
          return;
        }
        await sendText(chatId, formatOwnerStats());
        return;
      }

      if (cmd === '/vip' || cmd === '/buy') {
        if (isVip(userId)) {
          await sendText(chatId, isBotOwner(userId) ? '🛡 Вы владелец — у вас уже ♾️ VIP навсегда!' : '👑 У вас уже активен VIP Модератор!');
          return;
        }
        await sendText(chatId, '⭐ Выберите подходящий пакет:', {
          reply_markup: {
            inline_keyboard: [
              [{ text: `⚡ +${PACK10_WORDS} стоп-слов — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
              [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
            ],
          },
        });
        return;
      }

      if (cmd === '/paysupport') {
        await sendText(chatId, '⭐ По вопросам оплаты Telegram Stars обращайтесь к владельцу бота.');
        return;
      }

      const statusLine = isBotOwner(userId)
        ? '🛡 Статус: Владелец (♾️ VIP)'
        : isVip(userId)
          ? '👑 Статус: VIP Модератор'
          : `🎁 Базовая защита бесплатна (${isNewYearPromo() ? '🎄 VIP к НГ — 25 ⭐ вместо 50 ⭐' : `расширенный VIP — ${VIP_PRICE_STARS} ⭐`})`;

      const welcome = [
        '🛡 Привет! Я Модератор и защитник для твоих Telegram-групп!',
        '',
        '✨ Что я умею в группах:',
        '• 🛡 Капча «Я не бот» для новых участников',
        '• 🔗 Анти-ссылки (удаляет рекламу и спам)',
        '• 🤬 Анти-мат + свои стоп-слова (/addword)',
        '• 🌊 Анти-флуд (автомут за спам-флуд)',
        '• ⚖️ /warn (3 варна → мут), /mute, /unmute, /ban, /kick, /del, /rules',
        '• ⚙️ Удобные кнопки настроек прямо в чате (/settings)',
        '',
        statusLine,
        '',
        '👇 Нажми кнопку ниже, чтобы добавить меня в свою группу админом:',
      ].join('\n');

      const kb = {
        inline_keyboard: [
          [{ text: '➕ Добавить бота в группу', url: getAddToGroupUrl() }],
          [
            { text: `🎁 +${REF_BONUS_WORDS} стоп-слов за друга`, callback_data: 'ref_menu' },
            { text: '🤖 Другие боты', callback_data: 'other_bots' },
          ],
          [{ text: `⚡ +${PACK10_WORDS} стоп-слов (${PACK10_PRICE_STARS} ⭐)`, callback_data: 'buy_pack10' }],
          [{ text: isVip(userId) ? '👑 VIP активен' : (isNewYearPromo() ? '🎄 VIP к НГ — 25 ⭐ (вместо 50 ⭐)' : `⭐ Открыть VIP (${VIP_PRICE_STARS} ⭐)`), callback_data: 'buy_vip' }],
        ],
      };

      if (fs.existsSync(AVATAR_PATH)) {
        await sendPhotoFile(chatId, AVATAR_PATH, welcome, { reply_markup: kb });
      } else {
        await sendText(chatId, welcome, { reply_markup: kb });
      }
      return;
    }

    // -----------------------------------------------------------------------
    // C. GROUP CHAT MODERATION & COMMANDS
    // -----------------------------------------------------------------------
    const g = getGroup(chatId, chat.title);
    const senderIsAdmin = userId ? await isGroupAdmin(chatId, userId) : false;

    // 1. Public group commands
    if (cmd === '/rules') {
      await sendText(chatId, g.rules);
      return;
    }

    // 2. Admin-only group commands
    if (cmd === '/settings') {
      if (!senderIsAdmin) {
        await sendTempText(chatId, '⛔ Настройки доступны только администраторам чата.');
        return;
      }
      await sendText(chatId, `⚙️ Настройки защиты чата «${g.title}»:\nНажимай на кнопки, чтобы включать/выключать модули:`, {
        reply_markup: buildSettingsMarkup(g),
      });
      return;
    }

    if (cmd === '/setrules') {
      if (!senderIsAdmin) return;
      if (!rest) {
        await sendTempText(chatId, 'Использование: /setrules <текст правил>');
        return;
      }
      g.rules = rest.slice(0, 1500);
      saveStats();
      await sendTempText(chatId, '✅ Правила чата обновлены! Посмотреть: /rules');
      return;
    }

    if (cmd === '/setwelcome') {
      if (!senderIsAdmin) return;
      if (!rest) {
        await sendTempText(chatId, 'Использование: /setwelcome Привет, {name}! Читай /rules');
        return;
      }
      g.welcome_text = rest.slice(0, 500);
      saveStats();
      await sendTempText(chatId, '✅ Приветствие обновлено!');
      return;
    }

    if (cmd === '/addword') {
      if (!senderIsAdmin) return;
      const word = rest.toLowerCase().trim();
      if (!word) {
        await sendTempText(chatId, 'Использование: /addword <запрещённое_слово>');
        return;
      }
      const bonusW = stats.users[String(userId)]?.bonus_words || 0;
      const limit = isVip(userId) ? 50 : (5 + bonusW);
      if (!g.words.includes(word)) {
        if (g.words.length >= limit) {
          await sendTempText(chatId, `🔒 Достигнут лимит стоп-слов (${limit}). С 👑 VIP (/vip в ЛС бота) доступно до 50 слов!`);
          return;
        }
        g.words.push(word);
        saveStats();
      }
      await sendTempText(chatId, `✅ Слово «${word}» добавлено в чёрный список (${g.words.length}/${limit}).`);
      return;
    }

    if (cmd === '/delword') {
      if (!senderIsAdmin) return;
      const word = rest.toLowerCase().trim();
      g.words = g.words.filter((w) => w !== word);
      saveStats();
      await sendTempText(chatId, `🗑 Слово «${word}» удалено из чёрного списка.`);
      return;
    }

    if (cmd === '/words') {
      if (!senderIsAdmin) return;
      await sendTempText(chatId, g.words.length ? `🚫 Стоп-слова чата:\n${g.words.join(', ')}` : 'Список своих стоп-слов пуст (добавить: /addword слово).');
      return;
    }

    // Reply-based moderation actions
    if (['/warn', '/unwarn', '/mute', '/unmute', '/ban', '/kick', '/del'].includes(cmd)) {
      if (!senderIsAdmin) {
        await sendTempText(chatId, '⛔ Команды модерации доступны только администраторам.');
        return;
      }
      const reply = msg.reply_to_message;
      if (!reply) {
        await sendTempText(chatId, `💡 Ответьте (Reply) на сообщение участника командой ${cmd}.`);
        return;
      }

      if (cmd === '/del') {
        await tgCall('deleteMessage', { chat_id: chatId, message_id: reply.message_id }).catch(() => {});
        await tgCall('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
        return;
      }

      const target = reply.from;
      if (!target || target.is_bot) return;
      if (await isGroupAdmin(chatId, target.id)) {
        await sendTempText(chatId, '🛡 Нельзя применить к администратору чата.');
        return;
      }

      const tId = String(target.id);
      const tName = userLabel(target);

      try {
        if (cmd === '/warn') {
          g.warns[tId] = (g.warns[tId] || 0) + 1;
          saveStats();
          const cnt = g.warns[tId];
          if (cnt >= 3) {
            g.warns[tId] = 0;
            saveStats();
            await muteMember(chatId, target.id, 3600);
            await sendText(chatId, `🔇 ${tName} получил 3/3 предупреждений и замьючен на 1 час!${rest ? `\nПричина: ${rest}` : ''}`);
          } else {
            await sendText(chatId, `⚠️ ${tName} получил предупреждение (${cnt}/3).${rest ? `\nПричина: ${rest}` : ''}`);
          }
        } else if (cmd === '/unwarn') {
          g.warns[tId] = 0;
          saveStats();
          await sendText(chatId, `✅ Предупреждения для ${tName} сброшены (0/3).`);
        } else if (cmd === '/mute') {
          const sec = parseDurationSec(rest.split(/\s+/)[0]);
          await muteMember(chatId, target.id, sec);
          await sendText(chatId, `🔇 ${tName} замьючен на ${formatSec(sec)}.`);
        } else if (cmd === '/unmute') {
          await unmuteMember(chatId, target.id);
          await sendText(chatId, `🔊 ${tName} снова может писать в чат.`);
        } else if (cmd === '/ban') {
          await tgCall('banChatMember', { chat_id: chatId, user_id: target.id });
          await sendText(chatId, `⛔ ${tName} забанен в чате.`);
        } else if (cmd === '/kick') {
          await tgCall('banChatMember', { chat_id: chatId, user_id: target.id });
          await tgCall('unbanChatMember', { chat_id: chatId, user_id: target.id, only_if_banned: true });
          await sendText(chatId, `👢 ${tName} исключён из чата.`);
        }
      } catch (e) {
        await sendTempText(chatId, `❌ Не хватило прав администратора: ${e.message.slice(0, 120)}`);
      }
      return;
    }

    // 3. Automatic anti-spam filters (skip admins!)
    if (!senderIsAdmin && userId) {
      if (g.antiflood && isFlooding(chatId, userId)) {
        await tgCall('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
        await muteMember(chatId, userId, 300).catch(() => {});
        g.deleted = (g.deleted || 0) + 1;
        stats.total_deleted = (stats.total_deleted || 0) + 1;
        saveStats();
        await sendTempText(chatId, `🌊 ${userLabel(msg.from)} замьючен на 5 мин за флуд.`);
        return;
      }

      if (g.antilink && hasLink(msg)) {
        const deleted = await tgCall('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).then(() => true).catch(() => false);
        if (deleted) {
          g.deleted = (g.deleted || 0) + 1;
          stats.total_deleted = (stats.total_deleted || 0) + 1;
          saveStats();
          await sendTempText(chatId, `🔗 ${userLabel(msg.from)}, сторонние ссылки в этом чате запрещены.`);
        }
        return;
      }

      if (g.antimat && hasBadWord(msg, g.words)) {
        const deleted = await tgCall('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).then(() => true).catch(() => false);
        if (deleted) {
          g.deleted = (g.deleted || 0) + 1;
          stats.total_deleted = (stats.total_deleted || 0) + 1;
          saveStats();
          await sendTempText(chatId, `🤬 ${userLabel(msg.from)}, сообщение удалено фильтром мата/стоп-слов.`);
        }
        return;
      }
    }
    return;
  }

  // -------------------------------------------------------------------------
  // D. CALLBACK QUERIES (CAPTCHA, SETTINGS TOGGLES, VIP)
  // -------------------------------------------------------------------------
  if (upd.callback_query) {
    const cq = upd.callback_query;
    const chat = cq.message?.chat;
    const chatId = chat?.id;
    const userId = cq.from.id;
    const data = cq.data || '';

    if (data === 'ref_menu') {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      await sendRefCard(chatId, userId);
      return;
    }

    if (data === 'other_bots') {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      await sendText(chatId, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
        reply_markup: buildOtherBotsKeyboard(),
      });
      return;
    }

    if (data === 'buy_pack10') {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      if (isVip(userId)) {
        await sendText(chatId, '👑 У тебя уже активен VIP Модератор!');
      } else {
        await sendPack10Invoice(chatId);
      }
      return;
    }

    if (data === 'buy_vip') {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      if (isVip(userId)) {
        await sendText(chatId, '👑 У тебя уже активен VIP Модератор!');
      } else {
        await sendVipInvoice(chatId);
      }
      return;
    }

    if (data.startsWith('cap:')) {
      const targetUserId = data.slice(4);
      if (String(userId) !== targetUserId) {
        await tgCall('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'Эта кнопка только для нового участника!',
          show_alert: true,
        }).catch(() => {});
        return;
      }
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '✅ Проверка пройдена!' }).catch(() => {});
      await unmuteMember(chatId, userId).catch(() => {});
      const g = getGroup(chatId, chat?.title);
      const welcomeMsg = g.welcome
        ? g.welcome_text.replace(/\{name\}/g, userLabel(cq.from))
        : `✅ ${userLabel(cq.from)} прошёл проверку и может писать в чат!`;
      await editText(chatId, cq.message.message_id, welcomeMsg);
      setTimeout(() => {
        tgCall('deleteMessage', { chat_id: chatId, message_id: cq.message.message_id }).catch(() => {});
      }, 15_000);
      return;
    }

    if (data.startsWith('cfg:')) {
      if (!(await isGroupAdmin(chatId, userId))) {
        await tgCall('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: '⛔ Только администраторы могут менять настройки!',
          show_alert: true,
        }).catch(() => {});
        return;
      }
      const field = data.slice(4);
      const g = getGroup(chatId, chat?.title);
      if (['antilink', 'antimat', 'captcha', 'antiflood', 'welcome'].includes(field)) {
        g[field] = !g[field];
        saveStats();
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '✅ Сохранено!' }).catch(() => {});
        await editText(chatId, cq.message.message_id, `⚙️ Настройки защиты чата «${g.title}»:\nНажимай на кнопки, чтобы включать/выключать модули:`, {
          reply_markup: buildSettingsMarkup(g),
        });
      }
    }
  }
}

// =========================================================================
// 6. SERVER & STARTUP (INSTANT HTTP BIND — ZERO COLD-START 502!)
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
