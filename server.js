const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const sharp = require('sharp');

const { GIPHY_KEY, SIGHTENGINE_USER, SIGHTENGINE_SECRET } = process.env;
const MOD_URL = process.env.MOD_URL || 'https://api.sightengine.com/1.0/check.json';
const uploadsOn = Boolean(SIGHTENGINE_USER && SIGHTENGINE_SECRET);
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_FRAMES = 6;

async function isSafe(jpeg) {
  const form = new FormData();
  form.append('media', new Blob([jpeg], { type: 'image/jpeg' }), 'frame.jpg');
  form.append('models', 'nudity-2.1,gore-2.0');
  form.append('api_user', SIGHTENGINE_USER);
  form.append('api_secret', SIGHTENGINE_SECRET);
  const res = await fetch(MOD_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(8000) });
  const r = await res.json();
  if (r.status !== 'success') throw new Error('moderation failed');
  const n = r.nudity;
  return Math.max(n.sexual_activity, n.sexual_display, n.erotica, n.very_suggestive, r.gore.prob) < 0.4;
}

// Only frames that were checked are sent on. Re-encoding also strips photo metadata.
async function clean(buf) {
  const opts = { limitInputPixels: 40e6 };
  const meta = await sharp(buf, opts).metadata();
  if (!['jpeg', 'png', 'webp', 'gif'].includes(meta.format)) throw new Error('type');
  const total = meta.pages || 1;
  const count = Math.min(total, MAX_FRAMES);
  const frames = [];
  for (let i = 0; i < count; i++) {
    const png = await sharp(buf, { ...opts, page: Math.floor(i * total / count) })
      .rotate().resize(320, 320, { fit: 'contain', background: '#00000000' }).png().toBuffer();
    const jpeg = await sharp(png).flatten({ background: '#fff' }).jpeg().toBuffer();
    if (!(await isSafe(jpeg))) return null;
    frames.push(png);
  }
  const out = count > 1
    ? sharp(frames, { join: { animated: true } }).webp({ delay: Array(count).fill(200), loop: 0 })
    : sharp(frames[0]).webp();
  return 'data:image/webp;base64,' + (await out.toBuffer()).toString('base64');
}

const reports = new Map(); // ip -> { by: Set, until }
const banned = (ip) => (reports.get(ip)?.until || 0) > Date.now();

const STICKERS = ['😀','😂','🥹','😍','😎','🤔','😴','😭','😡','🤯','🥳','🤡','👻','👽','🤖','💀',
  '🐶','🐱','🐼','🐸','🐵','🦄','🐙','🦖','🍕','🍔','🍩','🍉','☕','🍜','🎉','🔥',
  '❤️','💔','👍','👎','👋','🙏','💃','🕺','🚀','🌈','⭐','🌙','⚽','🎮','🎸','🎁'];
const allowed = new Set(STICKERS);

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: MAX_BYTES + 1024 });
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/config', (_req, res) => res.json({ stickers: STICKERS, uploads: uploadsOn, gifs: Boolean(GIPHY_KEY) }));

const waiting = new Set();
const online = () => io.emit('online', io.engine.clientsCount);

function leave(socket) {
  waiting.delete(socket);
  const partner = socket.data.partner;
  socket.data.partner = null;
  if (partner) {
    partner.data.partner = null;
    partner.emit('left');
  }
}

function find(socket) {
  leave(socket);
  const pool = [...waiting].filter(o => !socket.data.blocked.has(o.data.ip) && !o.data.blocked.has(socket.data.ip));
  if (!pool.length) {
    waiting.add(socket);
    return socket.emit('waiting');
  }
  const other = pool[Math.floor(Math.random() * pool.length)];
  waiting.delete(other);
  socket.data.partner = other;
  other.data.partner = socket;
  socket.emit('matched');
  other.emit('matched');
}

io.on('connection', (socket) => {
  // The last x-forwarded-for entry is the one added by the host's proxy.
  const ip = socket.handshake.headers['x-forwarded-for']?.split(',').pop().trim() || socket.handshake.address;
  if (banned(ip)) return socket.disconnect(true);
  Object.assign(socket.data, { ip, blocked: new Set(), gifs: new Map() });
  online();
  let busy = false, lastMedia = 0, lastSearch = 0;

  const reply = (ack, data) => typeof ack === 'function' && ack(data);
  const deliver = (partner, src) => {
    if (socket.data.partner !== partner) return;
    partner.emit('media', src);
    socket.emit('sentMedia', src);
  };

  socket.on('image', async (buf, ack) => {
    const partner = socket.data.partner;
    if (!uploadsOn || !partner || busy || Date.now() - lastMedia < 3000) return reply(ack, 'Wait a moment.');
    if (!Buffer.isBuffer(buf) || buf.length > MAX_BYTES) return reply(ack, 'Max size is 3 MB.');
    busy = true;
    lastMedia = Date.now();
    try {
      const src = await clean(buf);
      if (!src) return reply(ack, 'That image is not allowed.');
      deliver(partner, src);
      reply(ack, '');
    } catch {
      reply(ack, 'Could not send that image.');
    } finally {
      busy = false;
    }
  });

  socket.on('searchGifs', async (q, ack) => {
    if (!GIPHY_KEY || typeof q !== 'string' || !q.trim() || Date.now() - lastSearch < 1000) return reply(ack, []);
    lastSearch = Date.now();
    try {
      const url = 'https://api.giphy.com/v1/gifs/search?' +
        new URLSearchParams({ api_key: GIPHY_KEY, q: q.slice(0, 40), limit: '12', rating: 'g' });
      const { data } = await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json();
      const list = data.map(g => ({ id: g.id, src: g.images.fixed_width.url }));
      list.forEach(g => socket.data.gifs.set(g.id, g.src));
      reply(ack, list);
    } catch {
      reply(ack, []);
    }
  });

  socket.on('gif', (id) => {
    const src = socket.data.gifs.get(id);
    if (!src || !socket.data.partner || Date.now() - lastMedia < 1000) return;
    lastMedia = Date.now();
    deliver(socket.data.partner, src);
  });

  socket.on('report', () => {
    const partner = socket.data.partner;
    if (!partner) return;
    const bad = partner.data.ip;
    socket.data.blocked.add(bad);
    const rec = reports.get(bad) || { by: new Set(), until: 0 };
    rec.by.add(ip);
    reports.set(bad, rec);
    leave(socket);
    if (rec.by.size >= 3) {
      rec.until = Date.now() + 60 * 60 * 1000;
      rec.by.clear();
      partner.disconnect(true);
    }
    socket.emit('reported');
  });
  let lastSent = 0, lastFind = 0;
  socket.on('find', () => {
    if (Date.now() - lastFind < 500) return;
    lastFind = Date.now();
    find(socket);
  });
  socket.on('sticker', (s) => {
    const partner = socket.data.partner;
    if (!partner || !allowed.has(s) || Date.now() - lastSent < 400) return;
    lastSent = Date.now();
    partner.emit('sticker', s);
    socket.emit('sent', s);
  });
  socket.on('disconnect', () => { leave(socket); online(); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('http://localhost:' + PORT));
