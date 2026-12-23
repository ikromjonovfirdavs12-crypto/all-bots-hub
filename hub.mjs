import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 10000);

// Load all 6 bot modules in one single low-RAM Node.js process (~55 MB idle!)
import * as ytBot from './bots/yt.mjs';
import * as stickerBot from './bots/sticker.mjs';
import * as anonBot from './bots/anon.mjs';
import * as audioBot from './bots/audio.mjs';
import * as voiceBot from './bots/voice.mjs';
import * as modBot from './bots/mod.mjs';

const BOTS = [
  { key: 'yt', label: '@freedownoald_bot', mod: ytBot },
  { key: 'sticker', label: '@mysticker_bg_bot', mod: stickerBot },
  { key: 'anon', label: '@ask_anonim_msg_bot', mod: anonBot },
  { key: 'audio', label: '@slowed_circle_bot', mod: audioBot },
  { key: 'voice', label: '@voice_tts_pro_bot', mod: voiceBot },
  { key: 'mod', label: '@guard_chat_mod_bot', mod: modBot },
];

const routeMap = new Map();
for (const b of BOTS) {
  if (b.mod.BOT_TOKEN) {
    routeMap.set(`/wh/${b.key}`, b);
  }
}

async function main() {
  // Bind port 10000 IMMEDIATELY (~15ms)
  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    const target = routeMap.get(pathname);

    if (req.method === 'POST' && target) {
      const hdr = req.headers['x-telegram-bot-api-secret-token'];
      if (hdr !== target.mod.WEBHOOK_SECRET) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        try {
          const upd = JSON.parse(body);
          target.mod.handleUpdate(upd).catch((e) => console.error(`[${target.key} update err]`, e.message));
        } catch (e) {
          console.error(`[${target.key} json err]`, e.message);
        }
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`OK - All 6 Telegram Bots Hub running 24/7 (${routeMap.size} active)`);
  });

  await new Promise((resolve) => server.listen(PORT, '0.0.0.0', resolve));
  console.log(`🌐 6-Bot Hub listening on port ${PORT} (${routeMap.size} bots active)`);

  // Register webhooks for all 6 bots in parallel
  if (PUBLIC_URL) {
    await Promise.all(
      BOTS.map(async (b) => {
        if (!b.mod.BOT_TOKEN) return;
        const webhookUrl = `${PUBLIC_URL}/wh/${b.key}`;
        try {
          await b.mod.initHubBot(webhookUrl);
          console.log(`✅ [${b.key}] ${b.label} -> ${webhookUrl}`);
        } catch (e) {
          console.error(`❌ [${b.key}] init failed:`, e.message);
        }
      })
    );

    // Single keep-alive ping every 10 min keeps ALL 6 BOTS 100% awake 24/7 within 750h/mo free tier!
    const pingUrl = `${PUBLIC_URL}/health`;
    setInterval(async () => {
      try {
        const r = await fetch(pingUrl);
        console.log(`[Hub Keep-Alive] ${new Date().toISOString().slice(11, 19)} -> HTTP ${r.status}`);
      } catch (e) {
        console.error('[Hub Keep-Alive err]', e.message);
      }
    }, 10 * 60 * 1000);
    console.log(`💓 Единый авто-пинг запущен (каждые 10 мин -> ${pingUrl})`);
  }
}

main().catch((err) => {
  console.error('[Hub Fatal]', err.message);
  process.exit(1);
});
