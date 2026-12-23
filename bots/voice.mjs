import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data', 'voice'); fs.mkdirSync(DATA_DIR, { recursive: true });
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const AVATAR_PATH = path.join(__dirname, '..', 'assets', 'voice_avatar.jpg');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const WORKER_SCRIPT = path.join(__dirname, '..', 'workers', 'tts_worker.py');
fs.mkdirSync(TMP_DIR, { recursive: true });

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

export const BOT_TOKEN = (process.env.BOT_TOKEN_VOICE || '').trim();
const OWNER_CODE = (process.env.OWNER_CODE || '').trim();
const ENABLE_KEEP_ALIVE = (process.env.ENABLE_KEEP_ALIVE || 'false').toLowerCase() === 'true';
const FREE_LIMIT = Number(process.env.FREE_LIMIT || 5);
const VIP_PRICE_STARS = Number(process.env.VIP_PRICE_STARS || 50);

function findFirstExisting(candidates, fallbackCmd) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return fallbackCmd;
}

const PYTHON = findFirstExisting([
  process.env.PYTHON_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'Python\\pythoncore-3.15-64\\python.exe'),
], 'python3');

const FFMPEG = findFirstExisting([
  process.env.FFMPEG_PATH,
  'C:\\Users\\Администратор\\ielts-cartoon\\node_modules\\ffmpeg-static\\ffmpeg.exe',
], 'ffmpeg');

if (!BOT_TOKEN) { console.warn('[voice] BOT_TOKEN_VOICE not set'); }

const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
let BOT_USERNAME = 'voice_tts_pro_bot';

// =========================================================================
// 2. STATS, PREFERENCES & VIP (TELEGRAM STARS)
// =========================================================================
function loadStats() {
  try {
    if (fs.existsSync(STATS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
      return {
        admin_id: parsed.admin_id || '',
        total_ops: parsed.total_ops || 0,
        total_stars: parsed.total_stars || 0,
        daily: parsed.daily || {},
        users: parsed.users || {},
      };
    }
  } catch {}
  return { admin_id: '', total_ops: 0, total_stars: 0, daily: {}, users: {} };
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
  const txt = '🎙 Крутой бот озвучивает любой текст живым человеческим голосом (для TikTok, CapCut и голосовых)! Попробуй 👇';
  return `https://t.me/share/url?url=${encodeURIComponent(getRefLink(userId))}&text=${encodeURIComponent(txt)}`;
}

async function sendRefCard(chatId, userId) {
  const u = stats.users[String(userId)] || {};
  await sendText(
    chatId,
    `🎁 Пригласи друга и получи +${REF_BONUS} бесплатных озвучек!\n\n` +
    `🔗 Твоя реферальная ссылка:\n${getRefLink(userId)}\n\n` +
    `👥 Приглашено друзей: ${u.referrals || 0} (бонус: +${u.bonus || 0} озвучек)\n` +
    `Как только друг перейдёт и нажмёт Start — бонус начислится автоматически!`,
    {
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: '📤 Отправить другу', url: getRefShareUrl(userId) }]],
      },
    }
  );
}

function getUsesLeft(userId) {
  if (isVip(userId)) return Infinity;
  const u = stats.users[String(userId)];
  return Math.max(0, FREE_LIMIT + (u?.bonus || 0) - (u?.uses || 0));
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
    uses: prev?.uses || 0,
    bonus: prev?.bonus || 0,
    referrals: prev?.referrals || 0,
    referred_by: prev?.referred_by || null,
    voice: prev?.voice || 'andrew',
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
    stats.users[rid] = { id: rid, username: '', name: `User ${rid}`, first_seen: now, last_seen: now, uses: 0, bonus: 0, referrals: 0, voice: 'andrew', is_vip: false };
  }
  stats.users[uid].referred_by = rid;
  stats.users[rid].bonus = (stats.users[rid].bonus || 0) + REF_BONUS;
  stats.users[rid].referrals = (stats.users[rid].referrals || 0) + 1;
  saveStats();
  try {
    await sendText(rid, `🎉 По твоей ссылке пришёл новый друг!\nТебе начислено +${REF_BONUS} бесплатных озвучек (всего бонусов: +${stats.users[rid].bonus}).`);
  } catch {}
}

function trackOp(userId, voiceKey) {
  stats.total_ops = (stats.total_ops || 0) + 1;
  const day = todayKey();
  stats.daily[day] = (stats.daily[day] || 0) + 1;
  const id = String(userId);
  if (stats.users[id]) {
    stats.users[id].uses = (stats.users[id].uses || 0) + 1;
    if (voiceKey) stats.users[id].voice = voiceKey;
    stats.users[id].last_seen = new Date().toISOString();
  }
  saveStats();
}

function grantVip(userId, chargeId = 'manual', starsPaid = 0) {
  const id = String(userId);
  const now = new Date().toISOString();
  if (!stats.users[id]) {
    stats.users[id] = { id, username: '', name: `User ${id}`, first_seen: now, last_seen: now, uses: 0, voice: 'andrew' };
  }
  stats.users[id].is_vip = true;
  stats.users[id].vip_since = now;
  stats.users[id].charge_id = chargeId;
  if (starsPaid > 0) stats.total_stars = (stats.total_stars || 0) + starsPaid;
  saveStats();
}

function formatStatsText() {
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
      return `${i + 1}. ${u.name}${u.username ? ` (@${u.username})` : ''}${badge} — 🎙 ${u.uses}`;
    });

  return [
    `📊 Статистика бота @${BOT_USERNAME}`,
    '',
    `👥 Всего пользователей: ${allUsers.length}`,
    `🟢 Активных за 24 часа: ${active24h}`,
    `📅 Активных за 7 дней: ${active7d}`,
    `👑 VIP пользователей: ${vipCount}`,
    `⭐ Заработано звёзд: ${stats.total_stars || 0} ⭐`,
    `🎙 Всего озвучек: ${stats.total_ops || 0} (сегодня: ${stats.daily[day] || 0})`,
    recent.length ? `\n🕒 Последние пользователи:\n${recent.join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

// =========================================================================
// 3. TELEGRAM API HELPERS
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

async function editText(chatId, messageId, text, extra = {}) {
  try {
    return await tgCall('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra });
  } catch {
    return null;
  }
}

async function sendAction(chatId, action) {
  try {
    await tgCall('sendChatAction', { chat_id: chatId, action });
  } catch {}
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

async function sendAudioFile(chatId, filePath, meta = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (meta.caption) form.append('caption', meta.caption.slice(0, 1020));
  if (meta.title) form.append('title', meta.title.slice(0, 100));
  if (meta.performer) form.append('performer', meta.performer.slice(0, 100));
  if (meta.duration) form.append('duration', String(Math.round(meta.duration)));
  if (meta.reply_markup) form.append('reply_markup', JSON.stringify(meta.reply_markup));
  const blob = await fs.openAsBlob(filePath, { type: 'audio/mpeg' });
  form.append('audio', blob, meta.filename || 'voiceover.mp3');
  return tgCall('sendAudio', form, true);
}

async function sendVoiceFile(chatId, filePath, meta = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (meta.caption) form.append('caption', meta.caption.slice(0, 1020));
  if (meta.duration) form.append('duration', String(Math.round(meta.duration)));
  if (meta.reply_markup) form.append('reply_markup', JSON.stringify(meta.reply_markup));
  const blob = await fs.openAsBlob(filePath, { type: 'audio/ogg' });
  form.append('voice', blob, 'voice.ogg');
  return tgCall('sendVoice', form, true);
}

const PACK10_PRICE_STARS = 10;
const PACK10_BONUS = 10;
const NY_PROMO_END_MS = new Date('2027-01-08T00:00:00+05:00').getTime();
function isNewYearPromo() { return Date.now() < NY_PROMO_END_MS; }
function getVipPrice() { return isNewYearPromo() ? 25 : VIP_PRICE_STARS; }
function getVipBtnText() {
  return isNewYearPromo()
    ? `🎄 Безлимит к НГ — 25 ⭐ (вместо ${VIP_PRICE_STARS} ⭐)`
    : `⭐ Купить безлимит — ${VIP_PRICE_STARS} ⭐`;
}

async function sendPack10Invoice(chatId) {
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: `⚡ +${PACK10_BONUS} озвучек`,
    description: `Добавляет +${PACK10_BONUS} живых озвучек текста в @${BOT_USERNAME}!`,
    payload: `pack10_tts_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `+${PACK10_BONUS} озвучек`, amount: PACK10_PRICE_STARS }],
  });
}

async function sendVipInvoice(chatId) {
  const price = getVipPrice();
  const promoTag = isNewYearPromo() ? '🎄 Новогодняя скидка -50%! ' : '';
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: isNewYearPromo() ? '🎄 Новогодний Безлимит навсегда' : '♾️ Безлимит навсегда',
    description:
      `${promoTag}Снимает лимит ${FREE_LIMIT} озвучек в @${BOT_USERNAME}:\n` +
      `Живые нейро-голоса (как человек), длинные тексты до 4000 символов, MP3 для CapCut/TikTok и голосовые сообщения без ограничений!`,
    payload: `vip_tts_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Безлимит навсегда', amount: price }],
  });
}

// =========================================================================
// 4. HUMAN-LIKE NEURAL TTS + STUDIO WARMTH EQ ENGINE
// =========================================================================
const VOICE_META = {
  andrew: { label: '🎙 Эндрю (сверхживой)', short: 'Эндрю' },
  emma: { label: '🎙 Эмма (сверхживая)', short: 'Эмма' },
  dmitry: { label: '👨 Дмитрий (RU)', short: 'Дмитрий' },
  svetlana: { label: '👩 Светлана (RU)', short: 'Светлана' },
  sardor: { label: '🇺🇿 Сардор (UZ)', short: 'Сардор' },
  madina: { label: '🇺🇿 Мадина (UZ)', short: 'Мадина' },
};

const STYLE_META = {
  studio: {
    label: '🎙 Живой микрофон',
    // Warm condenser podcast mic EQ: removes synthetic 3.2kHz harshness & adds natural human chest warmth
    af: 'highpass=f=70,equalizer=f=170:width_type=o:width=1.4:g=2.0,equalizer=f=3200:width_type=o:width=1.5:g=-1.5,acompressor=threshold=-18dB:ratio=2.2:attack=15:release=180,alimiter=limit=0.95',
    asVoice: false,
  },
  tiktok: {
    label: '⚡ Быстрый (TikTok)',
    af: 'highpass=f=75,equalizer=f=190:width_type=o:width=1.4:g=1.8,equalizer=f=3200:width_type=o:width=1.5:g=-1.2,acompressor=threshold=-16dB:ratio=2.5:attack=12:release=150,alimiter=limit=0.95',
    asVoice: false,
  },
  cinema: {
    label: '🎬 Глубокий кино-голос',
    af: 'highpass=f=60,equalizer=f=130:width_type=o:width=1.4:g=3.2,equalizer=f=3400:width_type=o:width=1.5:g=-1.8,acompressor=threshold=-18dB:ratio=2.4:attack=15:release=200,alimiter=limit=0.95',
    asVoice: false,
  },
  calm: {
    label: '😌 Спокойный рассказчик',
    af: 'highpass=f=70,equalizer=f=165:width_type=o:width=1.4:g=2.2,equalizer=f=3100:width_type=o:width=1.5:g=-1.8,acompressor=threshold=-19dB:ratio=2.0:attack=20:release=220,alimiter=limit=0.95',
    asVoice: false,
  },
  voice: {
    label: '📱 Живое голосовое',
    // Realistic smartphone mic warmth + native OGG Opus voice note!
    af: 'highpass=f=100,lowpass=f=7800,equalizer=f=180:width_type=o:width=1.5:g=1.5,acompressor=threshold=-20dB:ratio=2.5:attack=10:release=150,alimiter=limit=0.95',
    asVoice: true,
  },
};

function runProcess(bin, args, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Таймаут озвучки (${timeoutMs / 1000}s)`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim().split('\n').slice(-4).join('\n') || `Exit code ${code}`));
    });
  });
}

async function probeDuration(filePath) {
  try {
    const child = spawn(FFMPEG, ['-i', filePath], { windowsHide: true });
    let stderr = '';
    await new Promise((resolve) => {
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('close', resolve);
      child.on('error', resolve);
    });
    const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
  } catch {
    return 0;
  }
}

// =========================================================================
// 5. TEXT STORE & SYNTHESIS HANDLER
// =========================================================================
const textStore = new Map(); // key -> { text, ts }
const activeUsers = new Set();

function storeText(text) {
  const key = crypto.randomBytes(5).toString('hex');
  textStore.set(key, { text, ts: Date.now() });
  for (const [k, v] of textStore) {
    if (Date.now() - v.ts > 3600_000) textStore.delete(k);
  }
  return key;
}

async function handleTtsJob(chatId, userId, messageId, key, voiceKey, styleKey) {
  const entry = textStore.get(key);
  if (!entry) {
    await editText(chatId, messageId, '⌛ Кнопка устарела. Отправь текст ещё раз.');
    return;
  }

  if (getUsesLeft(userId) <= 0) {
    await editText(
      chatId,
      messageId,
      `🔒 Бесплатный лимит озвучек исчерпан!\n\nОткрой ♾️ Безлимит за ${VIP_PRICE_STARS} ⭐ — или пригласи друга за +${REF_BONUS} бесплатных озвучек:`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} озвучек — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
            [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
          ],
        },
      }
    );
    return;
  }

  if (activeUsers.has(chatId)) {
    await sendText(chatId, '⏳ Подожди, предыдущая озвучка ещё готовится.');
    return;
  }
  activeUsers.add(chatId);

  const vMeta = VOICE_META[voiceKey] || VOICE_META.andrew;
  const sMeta = STYLE_META[styleKey] || STYLE_META.studio;
  const jobId = crypto.randomBytes(4).toString('hex');
  const txtPath = path.join(TMP_DIR, `txt_${jobId}.txt`);
  const rawMp3 = path.join(TMP_DIR, `raw_${jobId}.mp3`);
  const finalPath = path.join(TMP_DIR, `out_${jobId}.${sMeta.asVoice ? 'ogg' : 'mp3'}`);

  try {
    await editText(chatId, messageId, `🎙 Озвучиваю живым голосом (${vMeta.short} • ${sMeta.label})...`);
    await sendAction(chatId, sMeta.asVoice ? 'record_voice' : 'upload_voice');

    fs.writeFileSync(txtPath, entry.text, 'utf8');
    await runProcess(PYTHON, [WORKER_SCRIPT, voiceKey, styleKey, txtPath, rawMp3], 60_000);

    if (sMeta.asVoice) {
      await runProcess(FFMPEG, [
        '-y', '-i', rawMp3,
        '-af', sMeta.af,
        '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1',
        finalPath,
      ], 60_000);
    } else {
      await runProcess(FFMPEG, [
        '-y', '-i', rawMp3,
        '-af', sMeta.af,
        '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '1',
        finalPath,
      ], 60_000);
    }

    const dur = await probeDuration(finalPath);
    const altBtn = sMeta.asVoice
      ? { text: '🎵 Скачать MP3 (для CapCut)', callback_data: `tts:${key}:${voiceKey}:studio` }
      : { text: '📱 Прислать как голосовое', callback_data: `tts:${key}:${voiceKey}:voice` };

    const markup = {
      inline_keyboard: [
        [altBtn],
        [
          { text: '⚡ TikTok', callback_data: `tts:${key}:${voiceKey}:tiktok` },
          { text: '🎬 Кино', callback_data: `tts:${key}:${voiceKey}:cinema` },
          { text: '😌 Спокойно', callback_data: `tts:${key}:${voiceKey}:calm` },
        ],
      ],
    };

    if (sMeta.asVoice) {
      await sendVoiceFile(chatId, finalPath, {
        duration: dur,
        caption: `🎙 ${vMeta.short} • @${BOT_USERNAME}`,
        reply_markup: markup,
      });
    } else {
      const preview = entry.text.replace(/\s+/g, ' ').slice(0, 32);
      await sendAudioFile(chatId, finalPath, {
        title: `${preview}${entry.text.length > 32 ? '…' : ''}`,
        performer: `${vMeta.short} • @${BOT_USERNAME}`,
        duration: dur,
        caption: `${sMeta.label} • ${vMeta.short}`,
        filename: `voice_${voiceKey}_${jobId}.mp3`,
        reply_markup: markup,
      });
    }

    trackOp(userId, voiceKey);
    const left = getUsesLeft(userId);
    const note = left === Infinity ? '♾️ Безлимит' : `Осталось бесплатно: ${left}/${FREE_LIMIT}`;
    await editText(chatId, messageId, `✅ Готово! (${vMeta.short} • ${sMeta.label})\n${note}`);
  } catch (err) {
    console.error('[TTS error]', err.message);
    await editText(chatId, messageId, `❌ Ошибка озвучки:\n${err.message.slice(0, 300)}`);
  } finally {
    activeUsers.delete(chatId);
    for (const f of [txtPath, rawMp3, finalPath]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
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
      const id = String(msg.from.id);
      if (stats.users[id]) {
        stats.users[id].bonus = (stats.users[id].bonus || 0) + PACK10_BONUS;
      }
      stats.total_stars = (stats.total_stars || 0) + (sp.total_amount || PACK10_PRICE_STARS);
      saveStats();
      await sendText(
        msg.chat.id,
        `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n⚡ Вам начислено +${PACK10_BONUS} озвучек (доступно: ${getUsesLeft(msg.from.id)}). Присылайте текст!`
      );
      return;
    }
    grantVip(msg.from.id, sp.telegram_payment_charge_id, sp.total_amount || VIP_PRICE_STARS);
    console.log(`[VIP PAID] User ${msg.from.id} paid ${sp.total_amount} ${sp.currency}`);
    await sendText(
      msg.chat.id,
      `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n👑 Вам открыт ♾️ БЕЗЛИМИТ навсегда (тексты до 4000 символов, все живые голоса, MP3 и голосовые)!`
    );
    return;
  }

  if (upd.message && upd.message.text) {
    const chatId = upd.message.chat.id;
    const userId = upd.message.from?.id || chatId;
    const text = upd.message.text.trim();
    const isNewUser = trackUser(upd.message.from);

    if (text === '/myid') {
      await sendText(chatId, `🆔 Ваш Telegram ID: ${userId}`);
      return;
    }

    if (text.startsWith('/owner')) {
      const code = text.split(/\s+/)[1] || '';
      if (OWNER_CODE && code === OWNER_CODE) {
        stats.admin_id = String(userId);
        saveStats();
        await sendText(chatId, `🛡 Вы назначены владельцем @${BOT_USERNAME}!\n• ♾️ Бесплатный безлимит навсегда\n• Доступны /stats и /grant <id>`);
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
      await sendText(chatId, `👑 Пользователю ${target} выдан бесплатный ♾️ безлимит!`);
      return;
    }

    if (/^\/stats(?:@\w+)?$/i.test(text)) {
      if (stats.admin_id && !isAdmin(userId)) {
        await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
        return;
      }
      await sendText(chatId, formatStatsText());
      return;
    }

    if (text === '/vip' || text === '/buy') {
      if (isVip(userId)) {
        await sendText(chatId, isAdmin(userId) ? '🛡 Вы владелец — у вас ♾️ бесплатный безлимит!' : '👑 У вас уже активен ♾️ БЕЗЛИМИТ навсегда!');
        return;
      }
      await sendText(chatId, '⭐ Выберите подходящий пакет:', {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} озвучек — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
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

    if (text === '/start' || text.startsWith('/start ') || text === '/help') {
      const param = text.split(/\s+/)[1] || '';
      if (param.startsWith('ref_')) {
        await applyReferralIfNew(userId, param.slice(4), isNewUser);
      }
      const left = getUsesLeft(userId);
      const statusLine = isAdmin(userId)
        ? '🛡 Статус: Владелец (♾️ бесплатно)'
        : left === Infinity
          ? '👑 Статус: VIP (♾️ безлимит)'
          : `🎁 Бесплатных озвучек: ${left} (пригласи друга = +${REF_BONUS}, ${isNewYearPromo() ? '🎄 VIP к НГ = 25 ⭐ вместо 50 ⭐' : `VIP = ${VIP_PRICE_STARS} ⭐`})`;

      const welcome = [
        '🎙 Привет! Я озвучиваю любой текст живыми человеческими голосами (без роботизированного ИИ-звука) — идеально для TikTok, Shorts, CapCut и голосовых!',
        '',
        '✨ Что внутри:',
        '• 🌍 Эндрю и Эмма — сверхживые голоса с естественной интонацией (RU / EN)',
        '• 🇷🇺 Дмитрий и Светлана — студийные русские дикторы',
        '• 🇺🇿 Сардор и Мадина — живые узбекские голоса',
        '• 🎚 Тёплый студийный звук микрофона + стили: TikTok, Кино-голос, Живое голосовое',
        '',
        statusLine,
        '',
        '👇 Просто напиши сюда любой текст, который нужно озвучить!',
      ].join('\n');

      const kb = {
        inline_keyboard: [
          [{ text: `🎁 +${REF_BONUS} озвучки за друга`, callback_data: 'ref_menu' }],
          [{ text: '🤖 Другие наши боты', callback_data: 'other_bots' }],
        ],
      };

      if (fs.existsSync(AVATAR_PATH)) {
        await sendPhotoFile(chatId, AVATAR_PATH, welcome, { reply_markup: kb });
      } else {
        await sendText(chatId, welcome, { reply_markup: kb });
      }
      return;
    }

    if (text.startsWith('/')) {
      await sendText(chatId, '✍️ Просто напиши любой текст (без команды /), и я озвучу его живым голосом!');
      return;
    }

    const maxChars = isVip(userId) ? 4000 : 1200;
    if (text.length > maxChars) {
      await sendText(
        chatId,
        `⚠️ Текст слишком длинный (${text.length} симв., лимит — ${maxChars}). Раздели его на части${isVip(userId) ? '' : ' или открой 👑 VIP (до 4000 символов)'}!`
      );
      return;
    }

    if (getUsesLeft(userId) <= 0) {
      await sendText(
        chatId,
        `🔒 Бесплатный лимит озвучек исчерпан!\nОткрой ♾️ Безлимит за ${VIP_PRICE_STARS} ⭐ или пригласи друга за +${REF_BONUS} озвучек:`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: `⚡ +${PACK10_BONUS} озвучек — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
              [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
            ],
          },
        }
      );
      return;
    }

    const key = storeText(text);
    const favVoice = stats.users[String(userId)]?.voice || 'andrew';
    await sendText(chatId, '🎙 Выбери живой голос для озвучки:', {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🎙 Эндрю (как человек)', callback_data: `tts:${key}:andrew:studio` },
            { text: '🎙 Эмма (как человек)', callback_data: `tts:${key}:emma:studio` },
          ],
          [
            { text: '👨 Дмитрий (RU)', callback_data: `tts:${key}:dmitry:studio` },
            { text: '👩 Светлана (RU)', callback_data: `tts:${key}:svetlana:studio` },
          ],
          [
            { text: '🇺🇿 Сардор (UZ)', callback_data: `tts:${key}:sardor:studio` },
            { text: '🇺🇿 Мадина (UZ)', callback_data: `tts:${key}:madina:studio` },
          ],
          [
            { text: '📱 Живым голосовым', callback_data: `tts:${key}:${favVoice}:voice` },
            { text: '🎬 Кино-голос', callback_data: `tts:${key}:dmitry:cinema` },
          ],
        ],
      },
    });
    return;
  }

  if (upd.callback_query) {
    const cq = upd.callback_query;
    trackUser(cq.from);
    const data = cq.data || '';
    try {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
    } catch {}

    if (data === 'ref_menu') {
      await sendRefCard(cq.message.chat.id, cq.from.id);
      return;
    }

    if (data === 'other_bots') {
      await sendText(cq.message.chat.id, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
        reply_markup: buildOtherBotsKeyboard(),
      });
      return;
    }

    if (data === 'buy_pack10') {
      if (isVip(cq.from.id)) {
        await sendText(cq.message.chat.id, '👑 У тебя уже открыт ♾️ БЕЗЛИМИТ!');
      } else {
        await sendPack10Invoice(cq.message.chat.id);
      }
      return;
    }

    if (data === 'buy_vip') {
      if (isVip(cq.from.id)) {
        await sendText(cq.message.chat.id, '👑 У тебя уже открыт ♾️ БЕЗЛИМИТ!');
      } else {
        await sendVipInvoice(cq.message.chat.id);
      }
      return;
    }

    if (data.startsWith('tts:')) {
      const [, key, voiceKey, styleKey] = data.split(':');
      handleTtsJob(cq.message.chat.id, cq.from.id, cq.message.message_id, key, voiceKey, styleKey);
    }
  }
}

// =========================================================================
// 7. SERVER & STARTUP (INSTANT HTTP BIND — ZERO COLD-START 502!)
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
