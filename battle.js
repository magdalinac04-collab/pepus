'use strict';
/**
 * Сервер комнат для режима Battle (протокол взят из клиента в index.html).
 *   GET  /api/lobbies                 список публичных комнат
 *   POST /api/create                  создать комнату
 *   POST /api/cancel                  отменить свою комнату
 *   POST /api/join                    войти (по id или коду); dry:true — только узнать цену
 *   GET  /api/state?id&pid            состояние матча (опрос клиентом)
 *   POST /api/chat / GET /api/chat    чат внутри матча
 * Комнаты хранятся в памяти (после перезапуска сервера пропадают).
 */
const express = require('express');
const crypto = require('crypto');

const ROUND_MS = 5500;      // как в клиенте (ROUND)
const START_DELAY = 7000;   // как в клиенте: матч стартует через 7 с после входа второго игрока
const REVEAL_AHEAD = 3500;  // раунд отдаётся клиенту за 3.5 с до старта
const MAX_CASES = 10;

const lobbies = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const rid = n => crypto.randomBytes(n).toString('hex');
function newCode() {
  for (let k = 0; k < 50; k++) {
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (![...lobbies.values()].some(l => l.code === c)) return c;
  }
  return rid(3).toUpperCase();
}

function cleanNick(v) {
  return String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20) || 'Игрок';
}

function validateCases(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CASES) return null;
  const out = [];
  for (const c of raw) {
    if (!c || typeof c !== 'object') return null;
    const p = Math.floor(Number(c.p));
    if (!Number.isFinite(p) || p < 0 || p > 10000000) return null;
    if (!Array.isArray(c.items) || c.items.length < 1 || c.items.length > 400) return null;
    const items = [];
    for (const it of c.items) {
      const v = Math.floor(Number(it && it.v));
      const w = Number(it && it.p);
      if (!Number.isFinite(v) || v < 0 || v > 100000000 || !Number.isFinite(w) || w < 0) return null;
      items.push({ n: String(it.n || '').slice(0, 80), v, p: w });
    }
    if (!items.some(i => i.p > 0)) return null;
    out.push({ t: String(c.t || '').slice(0, 80), p, items });
  }
  return out;
}

function pickWeighted(items) {
  const total = items.reduce((s, g) => s + (g.p || 0), 0);
  let x = crypto.randomInt(1, 1000000001) / 1000000000 * total;
  for (let i = 0; i < items.length; i++) {
    x -= items[i].p || 0;
    if (x <= 0) return i;
  }
  return items.length - 1;
}

function costOf(l) { return l.cases.reduce((s, c) => s + c.p, 0); }
function findPlayer(l, pid) { return l.players.findIndex(p => p.pid === pid); }

function lastRoundAt(l) { return l.startAt + (l.cases.length - 1) * ROUND_MS; }

// чистка устаревших комнат
setInterval(() => {
  const now = Date.now();
  for (const [id, l] of lobbies) {
    if (l.status === 'waiting') {
      if (now - l.players[0].seen > 3 * 60 * 1000) lobbies.delete(id);
    } else {
      const idle = Math.max(...l.players.map(p => p.seen));
      if (now > lastRoundAt(l) + 5 * 60 * 1000 || now - idle > 2 * 60 * 1000) lobbies.delete(id);
    }
  }
}, 15000).unref();

const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now();
  const a = (hits.get(key) || []).filter(t => now - t < ms);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a); return false;
}

module.exports = function battleRouter() {
  const r = express.Router();

  r.get('/lobbies', (_req, res) => {
    const now = Date.now();
    const list = [...lobbies.values()]
      .filter(l => l.status === 'waiting' && l.visibility === 'public' && now - l.players[0].seen < 20000)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50)
      .map(l => ({ id: l.id, nick: l.players[0].nick, cases: l.cases.map(c => c.t), cost: costOf(l) }));
    res.json({ lobbies: list });
  });

  r.post('/create', (req, res) => {
    if (limited('create:' + req.ip, 30, 10 * 60 * 1000)) return res.status(429).json({ error: 'Слишком много комнат, подождите немного' });
    const cases = validateCases(req.body && req.body.cases);
    if (!cases) return res.status(400).json({ error: 'Некорректный набор кейсов' });
    const visibility = req.body.visibility === 'private' ? 'private' : 'public';
    const pid = rid(8);
    const l = {
      id: rid(6), code: visibility === 'private' ? newCode() : null, visibility, cases,
      status: 'waiting', createdAt: Date.now(), startAt: 0, rounds: [],
      players: [{ pid, nick: cleanNick(req.body.nick), seen: Date.now(), itemsSent: 0 }],
      chat: [], n: 0,
    };
    lobbies.set(l.id, l);
    res.json({ lobbyId: l.id, pid, code: l.code });
  });

  r.post('/cancel', (req, res) => {
    const l = lobbies.get(String(req.body && req.body.id));
    if (l && l.status === 'waiting' && l.players[0].pid === String(req.body.pid)) lobbies.delete(l.id);
    res.json({ ok: true });
  });

  r.post('/join', (req, res) => {
    const b = req.body || {};
    let l = null;
    if (b.id) l = lobbies.get(String(b.id));
    else if (b.code) {
      const code = String(b.code).trim().toUpperCase();
      l = [...lobbies.values()].find(x => x.code === code);
    }
    if (!l) return res.status(404).json({ error: 'Комната не найдена' });
    if (l.status !== 'waiting' || l.players.length >= 2) return res.status(409).json({ error: 'Комната уже занята' });
    if (Date.now() - l.players[0].seen > 20000) { lobbies.delete(l.id); return res.status(404).json({ error: 'Комната закрыта' }); }
    if (b.dry) return res.json({ cost: costOf(l) });

    const pid = rid(8);
    l.players.push({ pid, nick: cleanNick(b.nick), seen: Date.now(), itemsSent: 0 });
    l.status = 'playing';
    l.startAt = Date.now() + START_DELAY;
    l.rounds = l.cases.map((c, i) => ({
      round: i,
      idx: [pickWeighted(c.items), pickWeighted(c.items)],
      seed: crypto.randomInt(1, 2147483647),
      startAt: l.startAt + i * ROUND_MS,
    }));
    res.json({ lobbyId: l.id, pid });
  });

  r.get('/state', (req, res) => {
    const l = lobbies.get(String(req.query.id));
    const me = l ? findPlayer(l, String(req.query.pid)) : -1;
    if (!l || me === -1) return res.status(404).json({ error: 'Комната закрыта' });
    const p = l.players[me];
    p.seen = Date.now();
    const now = Date.now();
    const withItems = p.itemsSent < 3;
    p.itemsSent++;
    res.json({
      now,
      you: me,
      players: l.players.map(x => x.nick),
      code: l.code || undefined,
      cases: l.cases.map(c => ({ t: c.t, p: c.p, items: withItems ? c.items : [] })),
      revealed: l.status === 'playing'
        ? l.rounds.filter(x => x.startAt - now <= REVEAL_AHEAD)
        : [],
    });
  });

  r.post('/chat', (req, res) => {
    const l = lobbies.get(String(req.body && req.body.id));
    const me = l ? findPlayer(l, String(req.body.pid)) : -1;
    if (!l || me === -1) return res.status(404).json({ error: 'Комната закрыта' });
    const text = String(req.body.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) return res.json({ ok: true });
    if (limited('chat:' + l.id + ':' + me, 8, 10000)) return res.status(429).json({ error: 'Не так быстро' });
    l.chat.push({ n: ++l.n, from: me, text });
    if (l.chat.length > 100) l.chat.shift();
    res.json({ ok: true });
  });

  r.get('/chat', (req, res) => {
    const l = lobbies.get(String(req.query.id));
    const me = l ? findPlayer(l, String(req.query.pid)) : -1;
    if (!l || me === -1) return res.status(404).json({ error: 'Комната закрыта' });
    l.players[me].seen = Date.now();
    const after = Number(req.query.after) || 0;
    res.json({ messages: l.chat.filter(m => m.n > after) });
  });

  return r;
};
