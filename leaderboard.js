'use strict';
/**
 * Почасовой лидерборд «Кто дороже вывел NFT».
 *
 *  - Раунд = один календарный час (UTC; для МСК это тоже ровный час). Длину можно изменить: LB_CYCLE_MINUTES.
 *  - Очки игрока = стоимость САМОГО ДОРОГОГО NFT, по которому он создал заявку на вывод в течение раунда.
 *    Отклонённые заявки не учитываются (пропадают из рейтинга сами).
 *  - Ничья по очкам — выше тот, кто вывел раньше.
 *  - Когда час заканчивается, раунд закрывается: места фиксируются в истории, призы начисляются
 *    победителям (через очередь команд приложения — предмет появляется в инвентаре при ближайшей синхронизации),
 *    а новый раунд начинается с пустой таблицы: топ-1, топ-2, топ-3 и все остальные места сбрасываются.
 *  - Призы настраиваются в админке (вкладка «Рейтинг») или в DEFAULT_PRIZES ниже.
 *
 * Переменные окружения (всё необязательно):
 *   LB_CYCLE_MINUTES  длина раунда в минутах (по умолчанию 60)
 *   LB_AWARD_MODE     auto — призы выдаются сами (по умолчанию) | manual — только по кнопке в админке
 *   LB_MIN_VALUE      минимальная стоимость NFT, чтобы попасть в рейтинг (по умолчанию 0)
 */
const express = require('express');

const CYCLE_MS = Math.max(1, Math.floor(Number(process.env.LB_CYCLE_MINUTES) || 60)) * 60 * 1000;
const AWARD_MODE = String(process.env.LB_AWARD_MODE || 'auto').toLowerCase() === 'manual' ? 'manual' : 'auto';
const MIN_VALUE = Math.max(0, Math.floor(Number(process.env.LB_MIN_VALUE) || 0));
const MAX_PLACES = 100;      // больше мест в рейтинге не бывает
const HISTORY_KEEP = 48;     // сколько прошедших раундов хранить
const MAX_CATCHUP = 200;     // сколько пропущенных раундов закрывать после простоя сервера
const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'];

// Призы по умолчанию. «Места 4–89 / 90–100»: у пользователя в условии 90 указано дважды —
// сделано 4–89 и 90–100, чтобы диапазоны не пересекались. Значения (★) взяты из каталога игры.
const DEFAULT_PRIZES = [
  { from: 1,  to: 1,   name: 'Resistance Dog', value: 35298, rarity: 'mythic',    icon: '🐶' },
  { from: 2,  to: 2,   name: "Durov's Cap",    value: 52947, rarity: 'legendary', icon: '🧢' },
  { from: 3,  to: 3,   name: 'Heroic Helmet',  value: 14134, rarity: 'epic',      icon: '⛑️' },
  { from: 4,  to: 89,  name: 'Diamond Ring',   value: 3076,  rarity: 'rare',      icon: '💍' },
  { from: 90, to: 100, name: 'Top Hat',        value: 2120,  rarity: 'uncommon',  icon: '🎩' },
];

function cleanPrizes(input) {
  if (!Array.isArray(input) || !input.length || input.length > 20) return null;
  const out = [];
  for (const p of input) {
    const from = Math.floor(Number(p && p.from)), to = Math.floor(Number(p && p.to));
    const value = Math.floor(Number(p && p.value));
    const name = String((p && p.name) || '').trim().slice(0, 80);
    if (!(from >= 1 && to >= from && to <= MAX_PLACES) || !name || !(value >= 0 && value <= 100000000)) return null;
    out.push({
      from, to, name, value,
      rarity: RARITIES.includes(p.rarity) ? p.rarity : 'common',
      icon: String(p.icon || '🎁').slice(0, 8),
    });
  }
  out.sort((a, b) => a.from - b.from);
  for (let i = 1; i < out.length; i++) if (out[i].from <= out[i - 1].to) return null; // пересечение диапазонов
  return out;
}

module.exports = function createLeaderboard({ db, saveDb, needUser, needAdmin, addCommand, rateLimited }) {
  const router = express.Router();

  // ---------- состояние в db.json ----------
  const curCycle = (t = Date.now()) => Math.floor(t / CYCLE_MS);
  db.lb = db.lb || {};
  const lb = db.lb;
  if (!Array.isArray(lb.history)) lb.history = [];
  if (!cleanPrizes(lb.prizes)) lb.prizes = DEFAULT_PRIZES.map(p => ({ ...p }));
  // Первый запуск: не начисляем призы за заявки, созданные до появления рейтинга.
  if (!Number.isInteger(lb.lastFinalized)) lb.lastFinalized = curCycle() - 1;

  const prizeFor = (rank, prizes = lb.prizes) => prizes.find(p => rank >= p.from && rank <= p.to) || null;
  const maxPrizePlace = (prizes = lb.prizes) => prizes.reduce((m, p) => Math.max(m, p.to), 0);
  const prizeView = p => (p ? { name: p.name, value: p.value, rarity: p.rarity, icon: p.icon } : null);

  // ---------- подсчёт мест за раунд ----------
  function standings(cycleId) {
    const start = cycleId * CYCLE_MS, end = start + CYCLE_MS;
    const best = new Map();
    // заявки лежат в порядке создания — идём с конца и останавливаемся, когда вышли за начало раунда
    for (let i = db.withdrawals.length - 1; i >= 0; i--) {
      const w = db.withdrawals[i];
      if (w.createdAt < start) break;
      if (w.createdAt >= end || w.status === 'rejected') continue;
      const value = Number(w.item && w.item.value) || 0;
      if (value < MIN_VALUE) continue;
      const uid = w.user.id, prev = best.get(uid);
      if (!prev || value > prev.score || (value === prev.score && w.createdAt < prev.at)) {
        best.set(uid, {
          userId: uid, name: w.user.name || 'Игрок', username: w.user.username || '',
          photo: w.user.photo || '', score: value, itemName: w.item.name, itemIcon: w.item.icon, at: w.createdAt,
        });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score || a.at - b.at || a.userId - b.userId);
  }

  // ---------- закрытие раунда и выдача призов ----------
  function deliver(entry) {
    let sent = 0, failed = 0;
    for (const win of entry.winners) {
      if (win.delivered || !win.prize) continue;
      const rec = db.users[String(win.userId)];
      const ok = !!rec && addCommand(rec, {
        type: 'item_add',
        item: { name: win.prize.name, icon: win.prize.icon || '🎁', value: win.prize.value, rarity: win.prize.rarity },
      }, `Приз рейтинга: ${win.rank} место — «${win.prize.name}» (${win.prize.value} ★)`);
      if (ok) { win.delivered = true; sent++; } else failed++;
    }
    entry.delivered = entry.winners.every(w => w.delivered || !w.prize);
    saveDb();
    return { sent, failed };
  }

  function finalize(cycleId) {
    const list = standings(cycleId);
    if (list.length) {
      const prizes = lb.prizes.map(p => ({ ...p }));
      const top = Math.min(list.length, maxPrizePlace(prizes));
      const entry = {
        cycleId, startedAt: cycleId * CYCLE_MS, endedAt: (cycleId + 1) * CYCLE_MS,
        participants: list.length, prizes,
        winners: list.slice(0, top).map((p, i) => ({
          rank: i + 1, userId: p.userId, name: p.name, username: p.username, photo: p.photo,
          score: p.score, itemName: p.itemName, prize: prizeView(prizeFor(i + 1, prizes)), delivered: false,
        })),
        delivered: false,
      };
      lb.history.unshift(entry);
      if (lb.history.length > HISTORY_KEEP) lb.history.length = HISTORY_KEEP;
      if (AWARD_MODE === 'auto') deliver(entry);
    }
    lb.lastFinalized = cycleId;
    saveDb();
  }

  function tick() {
    const target = curCycle() - 1; // последний завершённый раунд
    if (lb.lastFinalized >= target) return;
    if (target - lb.lastFinalized > MAX_CATCHUP) lb.lastFinalized = target - MAX_CATCHUP;
    while (lb.lastFinalized < target) finalize(lb.lastFinalized + 1);
  }
  tick();
  setInterval(() => { try { tick(); } catch (e) { console.error('leaderboard tick:', e); } }, 3000).unref();

  // ---------- публичный API ----------
  const lastView = (uid) => {
    const e = lb.history[0];
    if (!e) return null;
    const mine = e.winners.find(w => w.userId === uid);
    return {
      cycleId: e.cycleId, endedAt: e.endedAt, participants: e.participants,
      top: e.winners.slice(0, 3).map(w => ({ rank: w.rank, name: w.name, score: w.score, prize: w.prize })),
      me: mine ? { rank: mine.rank, score: mine.score, prize: mine.prize, delivered: mine.delivered } : null,
    };
  };

  router.get('/', needUser, (req, res) => {
    if (rateLimited('lb:' + req.tgUser.id, 120, 60 * 1000)) return res.status(429).json({ error: 'too_many_requests' });
    tick();
    const now = Date.now(), cycleId = curCycle(now);
    const list = standings(cycleId);
    const uid = req.tgUser.id;
    const myIdx = list.findIndex(p => p.userId === uid);
    const places = maxPrizePlace();
    res.json({
      serverTime: now, cycleId, cycleMs: CYCLE_MS,
      startsAt: cycleId * CYCLE_MS, endsAt: (cycleId + 1) * CYCLE_MS,
      places, participants: list.length,
      prizes: lb.prizes.map(prizeView).map((p, i) => ({ ...p, from: lb.prizes[i].from, to: lb.prizes[i].to })),
      top: list.slice(0, MAX_PLACES).map((p, i) => ({
        rank: i + 1, name: p.name, score: p.score, itemName: p.itemName, isMe: p.userId === uid,
        // фото — только подписанное Telegram (photo_url); по username аватар не строим, чтобы не светить юзернеймы
        photo: p.photo || '', prize: prizeView(prizeFor(i + 1)),
      })),
      me: myIdx === -1 ? null : {
        rank: myIdx + 1, score: list[myIdx].score, itemName: list[myIdx].itemName, prize: prizeView(prizeFor(myIdx + 1)),
      },
      last: lastView(uid),
    });
  });

  // ---------- админка ----------
  router.get('/admin', needAdmin, (_req, res) => {
    tick();
    const cycleId = curCycle();
    res.json({
      config: { cycleMinutes: CYCLE_MS / 60000, awardMode: AWARD_MODE, minValue: MIN_VALUE, places: maxPrizePlace() },
      serverTime: Date.now(), endsAt: (cycleId + 1) * CYCLE_MS,
      prizes: lb.prizes,
      current: standings(cycleId).slice(0, MAX_PLACES).map((p, i) => ({
        rank: i + 1, userId: p.userId, name: p.name, username: p.username, photo: p.photo,
        score: p.score, itemName: p.itemName, prize: prizeView(prizeFor(i + 1)),
      })),
      history: lb.history.slice(0, 24),
    });
  });

  router.post('/admin/prizes', needAdmin, (req, res) => {
    const prizes = cleanPrizes(req.body && req.body.prizes);
    if (!prizes) return res.status(400).json({ error: 'bad_prizes' });
    lb.prizes = prizes; // действует с ближайшего закрытия раунда; уже закрытые раунды не меняются
    saveDb();
    res.json({ ok: true, prizes });
  });

  router.post('/admin/deliver', needAdmin, (req, res) => {
    const entry = lb.history.find(e => e.cycleId === Number(req.body && req.body.cycleId));
    if (!entry) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, ...deliver(entry) });
  });

  return router;
};
module.exports.DEFAULT_PRIZES = DEFAULT_PRIZES;
