'use strict';
/**
 * Прокси картинок подарков: GET /api/img?u=<url>
 * Отдаёт только картинки с разрешённых хостов (telegifter.ru, t.me), кеширует в памяти.
 * Нужен, когда прямая ссылка на картинку не открывается в мини-аппе.
 */
const express = require('express');

const ALLOWED_HOSTS = new Set(['telegifter.ru', 'www.telegifter.ru', 't.me']);
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ITEMS = 800;
const MAX_BYTES = 1.5 * 1024 * 1024;
const cache = new Map(); // url -> {type, buf, at}

function parseAllowed(raw) {
  if (!raw || raw.length > 700) return null;
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) return null;
  return url.toString();
}

module.exports = function imgRouter() {
  const r = express.Router();
  r.get('/img', async (req, res) => {
    const url = parseAllowed(String(req.query.u || ''));
    if (!url) return res.status(400).end();

    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < TTL_MS) {
      res.set('Content-Type', hit.type).set('Cache-Control', 'public, max-age=86400');
      return res.send(hit.buf);
    }
    try {
      const up = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://telegifter.ru/' },
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      const type = up.headers.get('content-type') || '';
      if (!up.ok || !type.startsWith('image/')) return res.status(404).end();
      const buf = Buffer.from(await up.arrayBuffer());
      if (buf.length > MAX_BYTES) return res.status(404).end();
      if (cache.size >= MAX_ITEMS) cache.delete(cache.keys().next().value);
      cache.set(url, { type, buf, at: Date.now() });
      res.set('Content-Type', type).set('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    } catch (_) {
      return res.status(502).end();
    }
  });
  return r;
};
