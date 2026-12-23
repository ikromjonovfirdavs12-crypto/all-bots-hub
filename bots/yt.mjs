import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Prefer IPv4 on Windows so Telegram Bot API never stalls on broken IPv6 routes
dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data', 'yt'); fs.mkdirSync(DATA_DIR, { recursive: true });
const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
const AVATAR_PATH = path.join(__dirname, '..', 'assets', 'yt_avatar.png');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const COOKIES_PATH = path.join(DATA_DIR, 'cookies.txt');
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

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

export const BOT_TOKEN = (process.env.BOT_TOKEN_YT || '').trim();
const KEEP_FILES = (process.env.KEEP_FILES || 'false').toLowerCase() === 'true';
const OWNER_CODE = (process.env.OWNER_CODE || '').trim();
const FREE_LIMIT = 5;
const VIP_PRICE_STARS = 50;
const MAX_TG_BYTES = 49 * 1024 * 1024; // 49 MB (Telegram Bot API limit is 50 MB)

// Optional official YouTube cookies from env (YT_COOKIES_B64 or YT_COOKIES) for cloud datacenter IPs
if (process.env.YT_COOKIES_B64 && process.env.YT_COOKIES_B64.trim()) {
  try {
    const decoded = Buffer.from(process.env.YT_COOKIES_B64.trim(), 'base64').toString('utf8');
    fs.writeFileSync(COOKIES_PATH, decoded, 'utf8');
    console.log('🍪 Загружены YouTube cookies из YT_COOKIES_B64');
  } catch (e) {
    console.error('[Cookies decode error]', e.message);
  }
} else if (process.env.YT_COOKIES && process.env.YT_COOKIES.trim()) {
  fs.writeFileSync(COOKIES_PATH, process.env.YT_COOKIES.trim(), 'utf8');
  console.log('🍪 Загружены YouTube cookies из YT_COOKIES');
}

function getYtDlpCommonArgs(platform = 'other') {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-write-subs',
    '--concurrent-fragments', '6',
    '--socket-timeout', '15',
    '--extractor-retries', '2',
  ];
  if (platform === 'youtube') {
    args.push('--js-runtimes', 'node', '--remote-components', 'ejs:github');
    if (fs.existsSync(COOKIES_PATH) && fs.statSync(COOKIES_PATH).size > 20) {
      args.push('--cookies', COOKIES_PATH);
    }
  }
  return args;
}

function formatYtError(errMsg) {
  if (/Sign in to confirm you.*not a bot|cookies/i.test(errMsg)) {
    return (
      '🔐 YouTube требует авторизацию для серверного IP облака.\n\n' +
      'Владельцу нужно обновить cookies.txt (отправь файл cookies.txt прямо в этот чат).'
    );
  }
  return errMsg.slice(0, 350);
}

// =========================================================================
// 1b. USER, VIP & DOWNLOAD STATS (saved locally in stats.json)
// =========================================================================
function loadStats() {
  try {
    if (fs.existsSync(STATS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
      return {
        admin_id: parsed.admin_id || '',
        total_downloads: parsed.total_downloads || 0,
        total_stars: parsed.total_stars || 0,
        daily: parsed.daily || {},
        users: parsed.users || {},
      };
    }
  } catch {}
  return { admin_id: '', total_downloads: 0, total_stars: 0, daily: {}, users: {} };
}

const stats = loadStats();
if (process.env.ADMIN_ID && process.env.ADMIN_ID.trim()) {
  stats.admin_id = process.env.ADMIN_ID.trim();
}

function isAdmin(userId) {
  return Boolean(stats.admin_id && String(userId) === String(stats.admin_id));
}

function isVip(userId) {
  if (isAdmin(userId)) return true;
  const u = stats.users[String(userId)];
  return Boolean(u && u.is_vip);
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
let BOT_USERNAME = 'freedownoald_bot';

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
  const txt = '⚡ Быстрый бот качает видео и MP3 из TikTok, Pinterest, VK, SoundCloud и др. без водяного знака! Попробуй 👇';
  return `https://t.me/share/url?url=${encodeURIComponent(getRefLink(userId))}&text=${encodeURIComponent(txt)}`;
}

async function sendRefCard(chatId, userId) {
  const u = stats.users[String(userId)] || {};
  await sendText(
    chatId,
    `🎁 Пригласи друга и получи +${REF_BONUS} бесплатных скачиваний!\n\n` +
    `🔗 Твоя реферальная ссылка:\n${getRefLink(userId)}\n\n` +
    `👥 Приглашено друзей: ${u.referrals || 0} (бонус: +${u.bonus || 0} скачиваний)\n` +
    `Как только друг перейдёт и нажмёт Start — бонус начислится автоматически!`,
    {
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: '📤 Отправить другу', url: getRefShareUrl(userId) }]],
      },
    }
  );
}

function getDownloadsLeft(userId) {
  if (isVip(userId)) return Infinity;
  const u = stats.users[String(userId)];
  return Math.max(0, FREE_LIMIT + (u?.bonus || 0) - (u?.downloads || 0));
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
    downloads: prev?.downloads || 0,
    bonus: prev?.bonus || 0,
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
    stats.users[rid] = { id: rid, username: '', name: `User ${rid}`, first_seen: now, last_seen: now, downloads: 0, bonus: 0, referrals: 0, is_vip: false };
  }
  stats.users[uid].referred_by = rid;
  stats.users[rid].bonus = (stats.users[rid].bonus || 0) + REF_BONUS;
  stats.users[rid].referrals = (stats.users[rid].referrals || 0) + 1;
  saveStats();
  try {
    await sendText(rid, `🎉 По твоей ссылке пришёл новый друг!\nТебе начислено +${REF_BONUS} бесплатных скачиваний (всего бонусов: +${stats.users[rid].bonus}).`);
  } catch {}
}

function grantVip(userId, chargeId = 'manual', starsPaid = 0) {
  const id = String(userId);
  const now = new Date().toISOString();
  if (!stats.users[id]) {
    stats.users[id] = { id, username: '', name: `User ${id}`, first_seen: now, last_seen: now, downloads: 0 };
  }
  stats.users[id].is_vip = true;
  stats.users[id].vip_since = now;
  stats.users[id].charge_id = chargeId;
  if (starsPaid > 0) {
    stats.total_stars = (stats.total_stars || 0) + starsPaid;
  }
  saveStats();
}

function trackDownload(userId) {
  stats.total_downloads = (stats.total_downloads || 0) + 1;
  const day = todayKey();
  stats.daily[day] = (stats.daily[day] || 0) + 1;
  const id = String(userId);
  if (stats.users[id]) {
    stats.users[id].downloads = (stats.users[id].downloads || 0) + 1;
    stats.users[id].last_seen = new Date().toISOString();
  }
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
      return `${i + 1}. ${u.name}${u.username ? ` (@${u.username})` : ''}${badge} — 📥 ${u.downloads}`;
    });

  return [
    '📊 Статистика бота @freedownoald_bot',
    '',
    `👥 Всего пользователей: ${allUsers.length}`,
    `🟢 Активных за 24 часа: ${active24h}`,
    `📅 Активных за 7 дней: ${active7d}`,
    `👑 VIP пользователей: ${vipCount}`,
    `⭐ Заработано звёзд: ${stats.total_stars || 0} ⭐`,
    `📥 Всего скачиваний: ${stats.total_downloads || 0} (сегодня: ${stats.daily[day] || 0})`,
    recent.length ? `\n🕒 Последние пользователи:\n${recent.join('\n')}` : '',
  ].filter(Boolean).join('\n');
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
    title: `⚡ +${PACK10_BONUS} скачиваний`,
    description: `Добавляет +${PACK10_BONUS} дополнительных скачиваний видео и MP3 в @freedownoald_bot!`,
    payload: `pack10_dl_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `+${PACK10_BONUS} скачиваний`, amount: PACK10_PRICE_STARS }],
  });
}

async function sendVipInvoice(chatId) {
  const price = getVipPrice();
  const promoTag = isNewYearPromo() ? '🎄 Новогодняя скидка -50%! ' : '';
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: isNewYearPromo() ? '🎄 Новогодний Безлимит навсегда' : '♾️ Безлимит навсегда',
    description: `${promoTag}Снимает лимит ${FREE_LIMIT} скачиваний в @freedownoald_bot — качайте видео и MP3 из TikTok, Pinterest, VK, SoundCloud, Reddit, Rutube и др. без ограничений!`,
    payload: `vip_unlimited_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Безлимит навсегда', amount: price }],
  });
}

// Locate yt-dlp and ffmpeg on this machine
function findFirstExisting(candidates, fallbackCmd) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return fallbackCmd;
}

const YTDLP = findFirstExisting([
  process.env.YTDLP_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'Python\\pythoncore-3.15-64\\Scripts\\yt-dlp.exe'),
  'C:\\Users\\Администратор\\ronaldo-edit\\yt-dlp.exe',
], 'yt-dlp');

const FFMPEG = findFirstExisting([
  process.env.FFMPEG_PATH,
  'C:\\Users\\Администратор\\ielts-cartoon\\node_modules\\ffmpeg-static\\ffmpeg.exe',
], 'ffmpeg');

if (!BOT_TOKEN) { console.warn('[yt] BOT_TOKEN_YT not set'); }

const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;

// =========================================================================
// 2. TELEGRAM BOT API HELPERS (ZERO DEPENDENCIES, NATIVE FETCH)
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
  } catch {
    // ignore
  }
}

async function sendVideoFile(chatId, filePath, meta = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('supports_streaming', 'true');
  if (meta.caption) form.append('caption', meta.caption.slice(0, 1020));
  if (meta.duration) form.append('duration', String(Math.round(meta.duration)));
  if (meta.width) form.append('width', String(meta.width));
  if (meta.height) form.append('height', String(meta.height));

  const videoBlob = await fs.openAsBlob(filePath, { type: 'video/mp4' });
  form.append('video', videoBlob, path.basename(filePath));

  if (meta.thumbPath && fs.existsSync(meta.thumbPath)) {
    const thumbBlob = await fs.openAsBlob(meta.thumbPath, { type: 'image/jpeg' });
    form.append('thumbnail', thumbBlob, 'thumb.jpg');
  }

  return tgCall('sendVideo', form, true);
}

async function sendPhotoFile(chatId, filePath, caption = '', extra = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1020));
  if (extra.reply_markup) form.append('reply_markup', JSON.stringify(extra.reply_markup));
  const photoBlob = await fs.openAsBlob(filePath, { type: 'image/png' });
  form.append('photo', photoBlob, path.basename(filePath));
  return tgCall('sendPhoto', form, true);
}

async function sendAudioFile(chatId, filePath, meta = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (meta.caption) form.append('caption', meta.caption.slice(0, 1020));
  if (meta.title) form.append('title', meta.title.slice(0, 100));
  if (meta.performer) form.append('performer', meta.performer.slice(0, 100));
  if (meta.duration) form.append('duration', String(Math.round(meta.duration)));

  const audioBlob = await fs.openAsBlob(filePath, { type: 'audio/mpeg' });
  form.append('audio', audioBlob, path.basename(filePath));

  return tgCall('sendAudio', form, true);
}

// =========================================================================
// 3. SUBPROCESS HELPERS (yt-dlp + ffmpeg)
// =========================================================================
function runProcess(bin, args, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timeout after ${timeoutMs / 1000}s`));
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

const SUPPORTED_PLATFORMS = [
  { platform: 'youtube', label: 'YouTube', icon: '▶️', re: /https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?[^\s]+|shorts\/[^\s]+|live\/[^\s]+)|youtu\.be\/[^\s]+)/i },
  { platform: 'tiktok', label: 'TikTok', icon: '🎵', re: /https?:\/\/(?:www\.|m\.|vm\.|vt\.)?tiktok\.com\/[^\s]+/i },
  { platform: 'pinterest', label: 'Pinterest', icon: '📌', re: /https?:\/\/(?:(?:www\.|[a-z]{2}\.)?pinterest\.(?:com|ru)\/[^\s]+|pin\.it\/[^\s]+)/i },
  { platform: 'vk', label: 'VK Видео', icon: '💙', re: /https?:\/\/(?:www\.|m\.)?(?:vk\.com|vkvideo\.ru|vk\.ru)\/[^\s]+/i },
  { platform: 'soundcloud', label: 'SoundCloud', icon: '🟠', re: /https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/[^\s]+/i },
  { platform: 'reddit', label: 'Reddit', icon: '👽', re: /https?:\/\/(?:www\.|old\.|m\.)?(?:reddit\.com|v\.redd\.it|redd\.it)\/[^\s]+/i },
  { platform: 'rutube', label: 'Rutube', icon: '📺', re: /https?:\/\/(?:www\.)?rutube\.ru\/[^\s]+/i },
  { platform: 'vimeo', label: 'Vimeo', icon: '🎬', re: /https?:\/\/(?:www\.|player\.)?vimeo\.com\/[^\s]+/i },
  { platform: 'twitch', label: 'Twitch', icon: '🟣', re: /https?:\/\/(?:www\.|m\.|clips\.)?twitch\.tv\/[^\s]+/i },
  { platform: 'twitter', label: 'X / Twitter', icon: '🐦', re: /https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/[^\s]+/i },
  { platform: 'dailymotion', label: 'Dailymotion', icon: '🎥', re: /https?:\/\/(?:www\.)?(?:dailymotion\.com|dai\.ly)\/[^\s]+/i },
  { platform: 'likee', label: 'Likee', icon: '✨', re: /https?:\/\/(?:www\.|l\.)?likee\.video\/[^\s]+/i },
  { platform: 'ok', label: 'OK.ru', icon: '🟠', re: /https?:\/\/(?:www\.|m\.)?ok\.ru\/[^\s]+/i },
];

function extractSupportedUrl(text) {
  if (!text) return null;
  for (const p of SUPPORTED_PLATFORMS) {
    const m = text.match(p.re);
    if (m) {
      return {
        url: m[0].replace(/[),.;!?]+$/, ''),
        platform: p.platform,
        label: p.label,
        icon: p.icon,
      };
    }
  }
  return null;
}

function formatDuration(sec) {
  if (!sec || !Number.isFinite(sec)) return '?:??';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

async function probeMedia(filePath) {
  try {
    const child = spawn(FFMPEG, ['-i', filePath], { windowsHide: true });
    let stderr = '';
    await new Promise((resolve) => {
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('close', resolve);
      child.on('error', resolve);
    });
    const durM = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    const resM = stderr.match(/Video:.*?(\d{2,4})x(\d{2,4})/);
    const vCodecM = stderr.match(/Video:\s*([a-z0-9_]+)/i);
    const aCodecM = stderr.match(/Audio:\s*([a-z0-9_]+)/i);
    return {
      duration: durM ? +durM[1] * 3600 + +durM[2] * 60 + +durM[3] : 0,
      width: resM ? +resM[1] : 0,
      height: resM ? +resM[2] : 0,
      vcodec: vCodecM ? vCodecM[1].toLowerCase() : '',
      acodec: aCodecM ? aCodecM[1].toLowerCase() : '',
    };
  } catch {
    return { duration: 0, width: 0, height: 0, vcodec: '', acodec: '' };
  }
}

async function makeThumb(videoPath, thumbPath) {
  try {
    await runProcess(FFMPEG, [
      '-y', '-ss', '0.5', '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'scale=320:320:force_original_aspect_ratio=decrease',
      '-q:v', '7',
      thumbPath,
    ], 15_000);
    return fs.existsSync(thumbPath) ? thumbPath : null;
  } catch {
    return null;
  }
}

async function ensureTelegramCompatibleMp4(inPath, outPath, durationSec) {
  const stat = fs.statSync(inPath);
  const info = await probeMedia(inPath);
  const isH264 = info.vcodec === 'h264';
  const isAac = info.acodec === 'aac';
  const fitsLimit = stat.size <= MAX_TG_BYTES;

  if (isH264 && isAac && fitsLimit) {
    // Already faststart H.264 + AAC MP4 — zero processing (0.0s)!
    if (inPath.toLowerCase().endsWith('.mp4')) {
      return { path: inPath, info };
    }
    await runProcess(FFMPEG, [
      '-y', '-i', inPath,
      '-c', 'copy', '-movflags', '+faststart',
      outPath,
    ], 60_000);
    return { path: outPath, info };
  }

  if (isH264 && !isAac && fitsLimit) {
    // Video is already H.264, only audio is Opus/WebM -> instant video copy + fast AAC audio convert (~0.3s)!
    await runProcess(FFMPEG, [
      '-y', '-i', inPath,
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
      '-movflags', '+faststart',
      outPath,
    ], 90_000);
    const outInfo = await probeMedia(outPath);
    return { path: outPath, info: outInfo };
  }

  // Only re-encode when strictly necessary (>49 MB or non-H264), using ultrafast preset for low-CPU cloud!
  const dur = Math.max(1, info.duration || durationSec || 30);
  const targetBits = 44 * 1024 * 1024 * 8;
  const audioKbps = dur > 600 ? 64 : 96;
  const totalKbps = Math.floor(targetBits / dur / 1000);
  const videoKbps = Math.max(250, Math.min(2400, totalKbps - audioKbps));

  const scaleFilter = videoKbps < 600
    ? 'scale=-2:480'
    : 'scale=-2:720';

  await runProcess(FFMPEG, [
    '-y', '-i', inPath,
    '-vf', scaleFilter,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26',
    '-maxrate', `${Math.round(videoKbps * 1.15)}k`, '-bufsize', `${videoKbps * 2}k`,
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', `${audioKbps}k`,
    '-movflags', '+faststart',
    outPath,
  ], 10 * 60 * 1000);

  const outInfo = await probeMedia(outPath);
  return { path: outPath, info: outInfo };
}

// =========================================================================
// 4. URL CACHE & DOWNLOAD HANDLERS
// =========================================================================
const urlStore = new Map(); // shortKey -> { url, title, uploader, duration, ts }
const activeUsers = new Set();

function storeUrl(info) {
  const key = crypto.randomBytes(5).toString('hex');
  urlStore.set(key, { ...info, ts: Date.now() });
  // Prune entries older than 1 hour
  for (const [k, v] of urlStore) {
    if (Date.now() - v.ts > 3600_000) urlStore.delete(k);
  }
  return key;
}

// Ultra-fast metadata lookup (~150ms oEmbed, instant fallback — NEVER blocks on slow yt-dlp before buttons!)
async function fetchVideoInfo(detected) {
  const { url, platform, label, icon } = detected;
  const oembedEndpoints = {
    youtube: `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
    tiktok: `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`,
    soundcloud: `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`,
    vimeo: `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`,
  };
  const endpoint = oembedEndpoints[platform];
  if (endpoint) {
    try {
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(1800) });
      if (res.ok) {
        const data = await res.json();
        return {
          url,
          platform,
          label,
          icon,
          title: (data.title || `${label} видео`).slice(0, 140),
          uploader: data.author_name || label,
          duration: 0,
        };
      }
    } catch {}
  }
  return {
    url,
    platform,
    label,
    icon,
    title: `${label} видео`,
    uploader: label,
    duration: 0,
  };
}

async function handleDownload(chatId, userId, messageId, item, mode) {
  // Enforce owner-only YouTube restriction
  if (item.platform === 'youtube' && !isAdmin(userId)) {
    await editText(
      chatId,
      messageId,
      '🙏 Простите, но мы скоро добавим скачивание из YouTube!\n\n' +
      '⚡ Пока я быстро скачиваю видео и MP3 из TikTok, Pinterest, VK, SoundCloud, Reddit, Rutube, Twitch, Vimeo, X и др. — просто пришлите ссылку!'
    );
    return;
  }

  // Check 5-video free limit (Admin & VIP are unlimited!)
  if (getDownloadsLeft(userId) <= 0) {
    await editText(
      chatId,
      messageId,
      `🔒 Бесплатный лимит (${FREE_LIMIT} скачиваний) исчерпан!\n\nОткрой ♾️ Безлимит за ${VIP_PRICE_STARS} ⭐ — или пригласи друга за +${REF_BONUS} бесплатных скачиваний!`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} скачиваний — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
            [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
          ],
        },
      }
    );
    return;
  }

  if (activeUsers.has(chatId)) {
    await sendText(chatId, '⏳ Подождите, предыдущее видео ещё скачивается.');
    return;
  }
  activeUsers.add(chatId);

  const jobId = crypto.randomBytes(4).toString('hex');
  const rawBase = path.join(DOWNLOADS_DIR, `raw_${jobId}`);
  const finalVideo = path.join(DOWNLOADS_DIR, `tg_${jobId}.mp4`);
  const finalAudio = path.join(DOWNLOADS_DIR, `tg_${jobId}.mp3`);
  const thumbPath = path.join(DOWNLOADS_DIR, `thumb_${jobId}.jpg`);
  const toClean = [finalVideo, finalAudio, thumbPath];
  const platform = item.platform || 'other';

  try {
    await sendAction(chatId, mode === 'mp3' ? 'upload_voice' : 'upload_video');

    if (mode === 'mp3') {
      await editText(chatId, messageId, `🎵 Скачиваю аудио...\n${item.title}`);
      await runProcess(YTDLP, [
        ...getYtDlpCommonArgs(platform),
        '--ffmpeg-location', FFMPEG,
        '-x', '--audio-format', 'mp3', '--audio-quality', '192K',
        '-o', `${rawBase}.%(ext)s`,
        item.url,
      ]);

      const mp3File = fs.readdirSync(DOWNLOADS_DIR)
        .map((f) => path.join(DOWNLOADS_DIR, f))
        .find((f) => f.startsWith(rawBase) && f.endsWith('.mp3'));
      if (!mp3File) throw new Error('Не удалось извлечь MP3');
      toClean.push(mp3File);

      if (fs.statSync(mp3File).size > MAX_TG_BYTES) {
        throw new Error('Аудио больше 50 МБ — Telegram не разрешает ботам отправлять такие большие файлы.');
      }

      await editText(chatId, messageId, `📤 Отправляю MP3 в Telegram...\n${item.title}`);
      await sendAudioFile(chatId, mp3File, {
        title: item.title,
        performer: item.uploader,
        duration: item.duration,
        caption: `🎵 ${item.title}`,
      });
      trackDownload(userId);
      const leftAfterMp3 = getDownloadsLeft(userId);
      const limitNoteMp3 = leftAfterMp3 === Infinity ? '♾️ Безлимит' : `Осталось бесплатно: ${leftAfterMp3}/${FREE_LIMIT}`;
      await editText(chatId, messageId, `✅ Готово! ${item.title}\n${limitNoteMp3}`);
      return;
    }

    // Video mode: auto (fastest native H.264 MP4 — zero re-encode!) | 1080 | 720 | 480 | 360
    const label = mode === 'auto' ? '⚡ быстро' : `${mode}p`;
    await editText(chatId, messageId, `⬇️ Скачиваю видео (${label})...\n${item.title}`);

    let fmt;
    if (mode === 'auto') {
      // Strictly require BOTH video + audio; prefer already-muxed H.264 MP4 <48M for zero re-encode speed!
      fmt = 'best[ext=mp4][vcodec^=avc1][acodec!=none][filesize<48M]/best[height<=720][ext=mp4][acodec!=none][filesize<48M]/bestvideo[height<=720][vcodec^=avc1][filesize<44M]+bestaudio[ext=m4a]/bestvideo[height<=720][vcodec^=avc1]+bestaudio/best[height<=720][acodec!=none]/bestvideo[height<=720]+bestaudio/best';
    } else {
      const h = parseInt(mode, 10) || 720;
      fmt = `best[height<=${h}][ext=mp4][vcodec^=avc1][acodec!=none][filesize<48M]/bestvideo[height<=${h}][vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo[height<=${h}][vcodec^=avc1]+bestaudio/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`;
    }

    await runProcess(YTDLP, [
      ...getYtDlpCommonArgs(platform),
      '--ffmpeg-location', FFMPEG,
      '-f', fmt,
      '--merge-output-format', 'mp4',
      '-o', `${rawBase}.%(ext)s`,
      item.url,
    ]);

    const rawFile = fs.readdirSync(DOWNLOADS_DIR)
      .map((f) => path.join(DOWNLOADS_DIR, f))
      .find((f) => f.startsWith(rawBase));
    if (!rawFile) throw new Error('yt-dlp не сохранил видеофайл');
    toClean.push(rawFile);

    const { path: readyPath, info: meta } = await ensureTelegramCompatibleMp4(rawFile, finalVideo, item.duration);
    const finalStat = fs.statSync(readyPath);
    if (finalStat.size > 50 * 1024 * 1024) {
      throw new Error(`Файл получился ${(finalStat.size / 1048576).toFixed(1)} МБ (лимит Telegram для ботов — 50 МБ). Попробуйте 480p или 360p.`);
    }

    const thumb = await makeThumb(readyPath, thumbPath);

    await editText(
      chatId,
      messageId,
      `📤 Отправляю видео (${(finalStat.size / 1048576).toFixed(1)} МБ, ${meta.width}x${meta.height})...`
    );
    await sendAction(chatId, 'upload_video');

    await sendVideoFile(chatId, readyPath, {
      caption: `🎬 ${item.title}${meta.duration ? `\n⏱ ${formatDuration(meta.duration)}` : ''}`,
      duration: meta.duration || item.duration,
      width: meta.width,
      height: meta.height,
      thumbPath: thumb,
    });

    trackDownload(userId);
    const leftAfter = getDownloadsLeft(userId);
    const limitNote = leftAfter === Infinity ? '♾️ Безлимит' : `Осталось бесплатно: ${leftAfter}/${FREE_LIMIT}`;
    await editText(chatId, messageId, `✅ Видео отправлено!\n${item.title}\n${limitNote}`);
  } catch (err) {
    console.error('[Download error]', err.message);
    await editText(chatId, messageId, `❌ Ошибка при скачивании:\n${formatYtError(err.message)}`);
  } finally {
    activeUsers.delete(chatId);
    if (!KEEP_FILES) {
      for (const f of toClean) {
        try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {}
      }
    }
  }
}

// =========================================================================
// 5. UPDATE DISPATCHER & LONG POLLING LOOP
// =========================================================================
export async function handleUpdate(upd) {
  // 1. Telegram Stars Pre-Checkout (MUST respond within 10s!)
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

  // 2. Telegram Stars Successful Payment
  if (upd.message && upd.message.successful_payment) {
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
      console.log(`[PACK10 PAID] User ${msg.from.id} paid ${sp.total_amount} ${sp.currency}`);
      await sendText(
        msg.chat.id,
        `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n⚡ Вам начислено +${PACK10_BONUS} скачиваний (доступно: ${getDownloadsLeft(msg.from.id)}). Присылайте ссылку!`
      );
      return;
    }
    grantVip(msg.from.id, sp.telegram_payment_charge_id, sp.total_amount || VIP_PRICE_STARS);
    console.log(`[VIP PAID] User ${msg.from.id} (@${msg.from.username || ''}) paid ${sp.total_amount} ${sp.currency}`);
    await sendText(
      msg.chat.id,
      `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n👑 Вам открыт ♾️ БЕЗЛИМИТ навсегда. Просто отправляйте любые ссылки и скачивайте без ограничений!`
    );
    return;
  }

  // 2b. Owner uploading cookies.txt directly via Telegram document
  if (upd.message && upd.message.document) {
    const msg = upd.message;
    const chatId = msg.chat.id;
    const userId = msg.from?.id || chatId;
    trackUser(msg.from);
    const fname = (msg.document.file_name || '').toLowerCase();
    if (fname.endsWith('.txt') && fname.includes('cookie')) {
      if (!isAdmin(userId)) {
        await sendText(chatId, '⛔ Загружать cookies.txt может только владелец бота (сначала выполните /owner <код>).');
        return;
      }
      try {
        const fileInfo = await tgCall('getFile', { file_id: msg.document.file_id });
        const dlRes = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`);
        const content = await dlRes.text();
        if (!content.includes('youtube.com') && !content.includes('Netscape')) {
          await sendText(chatId, '⚠️ Файл не похож на Netscape cookies.txt для YouTube.');
          return;
        }
        fs.writeFileSync(COOKIES_PATH, content, 'utf8');
        await sendText(chatId, '🍪 YouTube cookies.txt успешно загружены! Теперь можно скачивать видео с YouTube.');
      } catch (e) {
        await sendText(chatId, `❌ Не удалось сохранить cookies.txt: ${e.message}`);
      }
      return;
    }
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
        await sendText(
          chatId,
          `🛡 Вы назначены владельцем бота!\n\n• Для вас скачивание ♾️ БЕСПЛАТНО и без лимитов навсегда.\n• Вам доступны команды /stats и /grant <user_id>.`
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
      const targetId = text.split(/\s+/)[1];
      if (!targetId) {
        await sendText(chatId, 'Использование: /grant <telegram_user_id>');
        return;
      }
      grantVip(targetId, 'admin_gift', 0);
      await sendText(chatId, `👑 Пользователю ${targetId} выдан бесплатный ♾️ безлимит!`);
      return;
    }

    if (text === '/clearcookies') {
      if (!isAdmin(userId)) {
        await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
        return;
      }
      if (fs.existsSync(COOKIES_PATH)) fs.unlinkSync(COOKIES_PATH);
      await sendText(chatId, '🗑 Файл cookies.txt удалён.');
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
        await sendText(chatId, isAdmin(userId) ? '🛡 Вы владелец бота — у вас ♾️ бесплатный безлимит навсегда!' : '👑 У вас уже активен ♾️ БЕЗЛИМИТ навсегда!');
        return;
      }
      await sendText(chatId, '⭐ Выберите подходящий пакет:', {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} скачиваний — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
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
      const left = getDownloadsLeft(userId);
      const statusLine = isAdmin(userId)
        ? '🛡 Статус: Владелец (♾️ бесплатно + доступ к YouTube)'
        : left === Infinity
          ? '👑 Статус: VIP (♾️ безлимит)'
          : `🎁 Бесплатных скачиваний: ${left} (пригласи друга = +${REF_BONUS}, ${isNewYearPromo() ? '🎄 VIP к НГ = 25 ⭐ вместо 50 ⭐' : `VIP = ${VIP_PRICE_STARS} ⭐`})`;

      const welcome = [
        '⚡ Привет! Я быстро скачиваю видео (MP4 со звуком) и музыку (MP3) с популярных сайтов!',
        '',
        '🌐 Поддерживаемые сайты:',
        '• 🎵 TikTok (без водяного знака)',
        '• 📌 Pinterest',
        '• 💙 VK Видео и клипы',
        '• 🟠 SoundCloud (MP3)',
        '• 👽 Reddit • 📺 Rutube • 🟣 Twitch • 🎬 Vimeo • 🐦 X / Twitter • OK.ru',
        isAdmin(userId) ? '• ▶️ YouTube (только для владельца)' : '',
        '',
        statusLine,
        '',
        '👇 Просто скинь мне ссылку на видео или трек!',
      ].filter(Boolean).join('\n');

      const kb = {
        inline_keyboard: [
          [{ text: `🎁 +${REF_BONUS} скачиваний за друга`, callback_data: 'ref_menu' }],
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

    if (text === '/avatar') {
      if (fs.existsSync(AVATAR_PATH)) {
        await sendPhotoFile(chatId, AVATAR_PATH, '🖼 Аватарка бота');
      } else {
        await sendText(chatId, 'Файл bot_avatar.png не найден.');
      }
      return;
    }

    const detected = extractSupportedUrl(text);
    if (!detected) {
      await sendText(
        chatId,
        '🔗 Пришлите ссылку на видео или музыку:\nTikTok, Pinterest, VK, SoundCloud, Reddit, Rutube, Twitch, Vimeo, X / Twitter или OK.ru.'
      );
      return;
    }

    // YouTube is strictly OWNER-ONLY!
    if (detected.platform === 'youtube' && !isAdmin(userId)) {
      await sendText(
        chatId,
        '🙏 Простите, но мы скоро добавим скачивание из YouTube!\n\n' +
        '⚡ Пока я быстро скачиваю видео и MP3 из:\n' +
        '• 🎵 TikTok (без водяного знака)\n' +
        '• 📌 Pinterest\n' +
        '• 💙 VK Видео и клипы\n' +
        '• 🟠 SoundCloud (MP3)\n' +
        '• 👽 Reddit, 📺 Rutube, 🟣 Twitch, 🎬 Vimeo, 🐦 X и др.\n\n' +
        '👇 Просто пришлите ссылку с любого из этих сайтов!'
      );
      return;
    }

    if (getDownloadsLeft(userId) <= 0) {
      await sendText(
        chatId,
        `🔒 Вы уже использовали все бесплатные скачивания!\n\nКупите ♾️ Безлимит за ${VIP_PRICE_STARS} ⭐ или пригласите друга и получите +${REF_BONUS} скачиваний бесплатно:`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: `⚡ +${PACK10_BONUS} скачиваний — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
              [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
            ],
          },
        }
      );
      return;
    }

    try {
      const info = await fetchVideoInfo(detected);
      const key = storeUrl(info);
      const durPart = info.duration ? ` | ⏱ ${formatDuration(info.duration)}` : '';

      let keyboard;
      if (detected.platform === 'soundcloud') {
        keyboard = [[{ text: '🎵 Скачать MP3 (быстро)', callback_data: `dl:${key}:mp3` }]];
      } else if (['tiktok', 'pinterest', 'reddit', 'twitter', 'likee'].includes(detected.platform)) {
        keyboard = [
          [{ text: '⚡ Скачать видео (быстро)', callback_data: `dl:${key}:auto` }],
          [{ text: '🎵 Только звук (MP3)', callback_data: `dl:${key}:mp3` }],
        ];
      } else {
        keyboard = [
          [{ text: '⚡ Скачать быстро (Авто 720p)', callback_data: `dl:${key}:auto` }],
          [
            { text: '🔥 1080p', callback_data: `dl:${key}:1080` },
            { text: '🎬 720p', callback_data: `dl:${key}:720` },
            { text: '📱 480p', callback_data: `dl:${key}:480` },
          ],
          [
            { text: '📱 360p (для длинных)', callback_data: `dl:${key}:360` },
            { text: '🎵 Только аудио MP3', callback_data: `dl:${key}:mp3` },
          ],
        ];
      }

      await sendText(
        chatId,
        `${info.icon} ${info.title}\n👤 ${info.uploader}${durPart}\n\nВыберите формат:`,
        { reply_markup: { inline_keyboard: keyboard } }
      );
    } catch (err) {
      console.error('[Info error]', err.message);
      await sendText(chatId, `❌ Не удалось открыть ссылку:\n${formatYtError(err.message)}`);
    }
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
        await sendText(cq.message.chat.id, '👑 У вас уже открыт ♾️ БЕЗЛИМИТ!');
      } else {
        await sendPack10Invoice(cq.message.chat.id);
      }
      return;
    }

    if (data === 'buy_vip') {
      if (isVip(cq.from.id)) {
        await sendText(cq.message.chat.id, '👑 У вас уже открыт ♾️ БЕЗЛИМИТ!');
      } else {
        await sendVipInvoice(cq.message.chat.id);
      }
      return;
    }

    if (data.startsWith('dl:')) {
      const [, key, mode] = data.split(':');
      const item = urlStore.get(key);
      if (!item) {
        await editText(cq.message.chat.id, cq.message.message_id, '⌛ Кнопка устарела. Отправьте ссылку ещё раз.');
        return;
      }
      // Run download asynchronously so polling stays responsive
      handleDownload(cq.message.chat.id, cq.from.id, cq.message.message_id, item, mode);
    }
  }
}

export const WEBHOOK_SECRET = crypto.createHash('sha256').update(`wh:${BOT_TOKEN}`).digest('hex').slice(0, 32);
const PUBLIC_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');

const ENABLE_KEEP_ALIVE = (process.env.ENABLE_KEEP_ALIVE || 'true').toLowerCase() === 'true';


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
