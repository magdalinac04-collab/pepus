'use strict';
/**
 * Общий (мультиплеерный) краш.
 *  - один раунд для всех игроков: фаза ставок → полёт → взрыв → пауза → новый раунд
 *  - время и точка взрыва задаются сервером; клиент считает множитель по той же формуле
 *  - точка взрыва зафиксирована хешем (commit) до начала раунда, раскрывается после взрыва
 *  - ставки и кешауты видны всем игрокам
 *
 * Эндпоинты (монтируются на /api/crash):
 *   GET  /state            состояние раунда, ставки всех, история; me — своя ставка (если авторизован)
 *   POST /bet              {amount}  поставить (только в фазе ставок)
 *   POST /cancel           отменить ставку (только в фазе ставок)
 *   POST /cashout          забрать (во время полёта); возвращает множитель и выигрыш
 *
 * Баланс в приложении хранится в браузере (как и раньше), сервер ведёт учёт раундов и ставок.
 */
const crypto = require('crypto');
const express = require('express');

const GROWTH = 0.09;          // множитель = e^(GROWTH * t), t в секундах от старта полёта
const BET_MS = 8000;          // длительность фазы ставок
const PAUSE_MS = 4000;        // пауза после взрыва
const GRACE_MS = 400;         // допуск на задержку сети при кешауте
const MAX_BETS = 500;         // максимум ставок в раунде
const MIN_BET = 10;
const MAX_BET = 1000000;
const HISTORY_LEN = 30;

const floor2 = x => Math.floor(x * 100) / 100;
const mulAt = ms => Math.exp(GROWTH * ms / 1000);
const msToPoint = p => Math.round(Math.log(p) / GROWTH * 1000);

// Распределение точки взрыва (как было в клиенте): 70% 1.10–3.00, 20% 3–6, 8% 6–10, 2% 10–25
function rnd() { return crypto.randomInt(0, 1e9) / 1e9; }
function drawPoint() {
  const r = rnd();
  let p;
  if (r < 0.70) p = 1.10 + rnd() * 1.9;
  else if (r < 0.90) p = 3.0 + rnd() * 3.0;
  else if (r < 0.98) p = 6.0 + rnd() * 4.0;
  else p = 10.0 + rnd() * 15.0;
  return floor2(p);
}

let seq = 0;
let round = null;
const history = [];          // [{id, point}], новые в начале

function newRound() {
  const point = drawPoint();
  const salt = crypto.randomBytes(16).toString('hex');
  round = {
    id: ++seq,
    phase: 'bet',            // 'bet' | 'flight' | 'crashed'
    betEndsAt: Date.now() + BET_MS,
    startAt: 0,
    crashAt: 0,
    point,
    salt,
    commit: crypto.createHash('sha256').update(point.toFixed(2) + ':' + salt).digest('hex'),
    bets: new Map(),         // uid -> {uid, name, photo, amount, status, cashed, win}
  };
  setTimeout(startFlight, BET_MS).unref();
}

function startFlight() {
  if (!round || round.phase !== 'bet') return;
  round.phase = 'flight';
  round.startAt = Date.now();
  round.crashAt = round.startAt + msToPoint(round.point);
  for (const b of round.bets.values()) b.status = 'flight';
  setTimeout(crash, Math.max(0, round.crashAt - Date.now())).unref();
}

function crash() {
  if (!round || round.phase !== 'flight') return;
  round.phase = 'crashed';
  for (const b of round.bets.values()) if (b.status !== 'won') b.status = 'lost';
  history.unshift({ id: round.id, point: round.point });
  if (history.length > HISTORY_LEN) history.length = HISTORY_LEN;
  setTimeout(newRound, PAUSE_MS).unref();
}

function betView(b) {
  return {
    name: b.name,
    photo: b.photo || '',
    amount: b.amount,
    status: b.status,
    cashed: b.cashed,
    win: b.win,
    me: false,
  };
}

module.exports = function crashRouter({ needUser, authUser }) {
  const r = express.Router();
  const hits = new Map();
  function limited(key, max, ms) {
    const now = Date.now();
    const a = (hits.get(key) || []).filter(t => now - t < ms);
    if (a.length >= max) { hits.set(key, a); return true; }
    a.push(now); hits.set(key, a); return false;
  }

  r.get('/state', (req, res) => {
    const me = authUser ? authUser(req) : null;
    const now = Date.now();
    const list = [...round.bets.values()]
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 80)
      .map(b => {
        const v = betView(b);
        if (me && b.uid === me.id) v.me = true;
        return v;
      });
    const pot = [...round.bets.values()].reduce((s, b) => s + b.amount, 0);
    const mine = me ? round.bets.get(me.id) : null;
    res.json({
      now,
      round: {
        id: round.id,
        phase: round.phase,
        betEndsAt: round.betEndsAt,
        startAt: round.startAt || null,
        crashAt: round.phase === 'bet' ? null : round.crashAt,
        commit: round.commit,
        point: round.phase === 'crashed' ? round.point : null,
        salt: round.phase === 'crashed' ? round.salt : null,
        growth: GROWTH,
      },
      bets: list,
      totals: { count: round.bets.size, pot },
      history: history.map(h => h.point),
      me: mine ? { amount: mine.amount, status: mine.status, cashed: mine.cashed, win: mine.win } : null,
    });
  });

  r.post('/bet', needUser, (req, res) => {
    const u = req.tgUser;
    if (limited('cbet:' + u.id, 30, 60 * 1000)) return res.status(429).json({ error: 'too_many_requests' });
    if (round.phase !== 'bet') return res.status(409).json({ error: 'round_closed' });
    const amount = Math.floor(Number(req.body && req.body.amount));
    if (!Number.isFinite(amount) || amount < MIN_BET || amount > MAX_BET) return res.status(400).json({ error: 'bad_amount' });
    if (round.bets.has(u.id)) return res.status(409).json({ error: 'already_bet' });
    if (round.bets.size >= MAX_BETS) return res.status(429).json({ error: 'round_full' });
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? '@' + u.username : 'Игрок');
    round.bets.set(u.id, { uid: u.id, name: String(name).slice(0, 40), photo: u.photo_url || '', amount, status: 'bet', cashed: null, win: 0 });
    res.json({ ok: true, roundId: round.id, betEndsAt: round.betEndsAt });
  });

  r.post('/cancel', needUser, (req, res) => {
    const u = req.tgUser;
    const b = round.bets.get(u.id);
    if (!b) return res.status(404).json({ error: 'no_bet' });
    if (round.phase !== 'bet') return res.status(409).json({ error: 'round_closed' });
    round.bets.delete(u.id);
    res.json({ ok: true, refund: b.amount });
  });

  r.post('/cashout', needUser, (req, res) => {
    const u = req.tgUser;
    const b = round.bets.get(u.id);
    if (!b) return res.status(404).json({ error: 'no_bet' });
    if (b.status === 'won') return res.json({ ok: true, multiplier: b.cashed, win: b.win });
    if (round.phase === 'bet') return res.status(409).json({ error: 'not_started' });
    const now = Date.now();
    // Не позже точки взрыва (с допуском на сеть): множитель не может превысить точку
    const ms = Math.min(now, round.crashAt + GRACE_MS) - round.startAt;
    const m = floor2(Math.min(mulAt(Math.max(0, ms)), round.point));
    if (round.phase === 'crashed' && now > round.crashAt + GRACE_MS) return res.status(409).json({ error: 'too_late' });
    b.status = 'won';
    b.cashed = m;
    b.win = Math.floor(b.amount * m);
    res.json({ ok: true, multiplier: m, win: b.win });
  });

  newRound();
  return r;
};
