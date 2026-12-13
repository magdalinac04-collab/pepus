'use strict';
/**
 * PepeUpz — сервер заявок на вывод подарков.
 *  - раздаёт мини-апп (public/index.html) и веб-админку (/admin)
 *  - принимает заявки от мини-аппа (проверяя подпись Telegram initData)
 *  - шлёт заявки админам в Telegram-бота с кнопками
 *  - хранит заявки в data/db.json
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------- .env (без внешних зависимостей) ----------
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch (e) { console.warn('Не удалось прочитать .env:', e.message); }

const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const DEV_MODE = String(process.env.DEV_MODE || '').toLowerCase() === 'true';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || (DEV_MODE ? 'admin' : '');
const ADMIN_CHAT_IDS = (process.env.ADMIN_CHAT_IDS || '')
  .split(',').map(s => s.trim()).filter(Boolean).map(Number).filter(Number.isFinite);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

if (!BOT_TOKEN && !DEV_MODE) {
  console.error('❌ Задайте BOT_TOKEN (или DEV_MODE=true для локальной проверки без Telegram).');
  process.exit(1);
}
if (!ADMIN_TOKEN) console.warn('⚠️  ADMIN_TOKEN не задан — веб-админка отключена.');

// ---------- Хранилище (JSON-файл) ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { seq: 0, withdrawals: [], users: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (_) { /* первый запуск */ }
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('Ошибка сохранения БД:', e); }
  }, 50);
}
db.users = db.users || {};
process.on('SIGTERM', () => { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (_) {} process.exit(0); });

// ---------- Telegram helpers ----------
async function tgApi(method, body) {
  if (!BOT_TOKEN) return { ok: false, description: 'no bot token' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

function verifyInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const age = Date.now() / 1000 - Number(params.get('auth_date') || 0);
    if (!(age >= 0 && age < 86400)) return null;
    const u = JSON.parse(params.get('user') || 'null');
    if (!u || !Number.isInteger(u.id)) return null;
    return {
      id: u.id,
      first_name: String(u.first_name || '').slice(0, 64),
      last_name: String(u.last_name || '').slice(0, 64),
      username: u.username ? String(u.username).slice(0, 32) : '',
      photo_url: u.photo_url ? String(u.photo_url).slice(0, 300) : '',
    };
  } catch (_) { return null; }
}

function authUser(req) {
  const initData = req.get('x-init-data');
  if (initData) {
    const u = verifyInitData(initData);
    if (u) return u;
  }
  if (DEV_MODE) {
    try {
      const u = JSON.parse(req.get('x-dev-user') || 'null');
      if (u && Number.isInteger(u.id)) {
        return {
          id: u.id,
          first_name: String(u.first_name || 'Dev').slice(0, 64),
          last_name: '',
          username: /^[A-Za-z0-9_]{0,32}$/.test(u.username || '') ? (u.username || '') : '',
          photo_url: '',
        };
      }
    } catch (_) { /* ignore */ }
  }
  return null;
}

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fullName = u => [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Без имени';

// ---------- Сообщение админу ----------
function messageText(w) {
  const lines = [
    `🎁 <b>Заявка на вывод #${w.id}</b>`,
    '',
    `Пользователь хочет вывести <b>${esc(w.item.name)}</b> (<b>${w.item.value} ★</b>)`,
    '',
    `👤 Заявитель: ${esc(w.user.name)}${w.user.username ? ' @' + esc(w.user.username) : ''} (id <code>${w.user.id}</code>)`,
  ];
  if (w.recipient.mode === 'gift') {
    lines.push(`🎯 Получатель подарка: @${esc(w.recipient.username)}`);
  } else {
    lines.push('🎯 Получатель: сам заявитель');
  }
  if (w.status === 'closed') lines.push('', '✅ <b>Заявка закрыта</b>');
  if (w.status === 'rejected') lines.push('', '❌ <b>Заявка отклонена</b>');
  return lines.join('\n');
}

function keyboardFor(w) {
  const rows = [[{ text: '👤 Перейти в профиль', url: w.recipient.profileUrl }]];
  if (w.recipient.mode === 'gift') rows.push([{ text: '🙋 Профиль заявителя', url: w.user.profileUrl }]);
  if (w.status === 'pending') {
    rows.push([
      { text: '❌ Отклонить заявку', callback_data: `rej:${w.id}` },
      { text: '✅ Закрыть заявку', callback_data: `close:${w.id}` },
    ]);
  }
  return { inline_keyboard: rows };
}

async function notifyAdmins(w) {
  w.messages = w.messages || [];
  for (const chatId of ADMIN_CHAT_IDS) {
    const r = await tgApi('sendMessage', {
      chat_id: chatId, text: messageText(w), parse_mode: 'HTML',
      reply_markup: keyboardFor(w), disable_web_page_preview: true,
    });
    if (r.ok) w.messages.push({ chat_id: chatId, message_id: r.result.message_id });
    else console.warn('Не удалось отправить админу', chatId, r.description);
  }
  saveDb();
}

async function refreshMessages(w) {
  for (const m of w.messages || []) {
    await tgApi('editMessageText', {
      chat_id: m.chat_id, message_id: m.message_id, text: messageText(w),
      parse_mode: 'HTML', reply_markup: keyboardFor(w), disable_web_page_preview: true,
    });
  }
}

function changeStatus(id, status) {
  const w = db.withdrawals.find(x => x.id === id);
  if (!w) return { error: 'not_found' };
  if (w.status !== 'pending') return { error: 'already_' + w.status, w };
  w.status = status;
  w.closedAt = Date.now();
  saveDb();
  refreshMessages(w).catch(() => {});
  return { w };
}

// ---------- Бот: polling ----------
async function pollBot() {
  if (!BOT_TOKEN) return;
  let offset = 0;
  console.log('🤖 Бот запущен (long polling)');
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const r = await tgApi('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
    if (!r.ok) { await new Promise(res => setTimeout(res, 5000)); continue; }
    for (const upd of r.result) {
      offset = upd.update_id + 1;
      try {
        if (upd.message && upd.message.text && upd.message.text.startsWith('/start')) {
          await tgApi('sendMessage', {
            chat_id: upd.message.chat.id,
            text: `Ваш Telegram ID: ${upd.message.chat.id}\nДобавьте его в ADMIN_CHAT_IDS, чтобы получать заявки.`,
          });
        }
        if (upd.callback_query) {
          const cq = upd.callback_query;
          if (!ADMIN_CHAT_IDS.includes(cq.from.id)) {
            await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет доступа', show_alert: true });
            continue;
          }
          const [act, idStr] = String(cq.data || '').split(':');
          const res = changeStatus(Number(idStr), act === 'close' ? 'closed' : act === 'rej' ? 'rejected' : '');
          let text = 'Готово';
          if (act !== 'close' && act !== 'rej') text = 'Неизвестное действие';
          else if (res.error) text = res.error === 'not_found' ? 'Заявка не найдена' : 'Заявка уже обработана';
          else text = act === 'close' ? '✅ Заявка закрыта' : '❌ Заявка отклонена';
          await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text });
        }
      } catch (e) { console.error('Ошибка обработки апдейта:', e); }
    }
  }
}

// ---------- Express ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '300kb' }));
app.use((err, _req, res, next) => (err ? res.status(400).json({ error: 'bad_request' }) : next()));

// простой лимит запросов на создание заявок
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}

const needUser = (req, res, next) => {
  const u = authUser(req);
  if (!u) return res.status(401).json({ error: 'unauthorized' });
  req.tgUser = u; next();
};

const needAdmin = (req, res, next) => {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: 'admin_disabled' });
  const given = Buffer.from(String(req.get('x-admin-token') || ''));
  const real = Buffer.from(ADMIN_TOKEN);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    return res.status(401).json({ error: 'bad_token' });
  }
  next();
};

app.get('/api/config', (_req, res) => res.json({ devMode: DEV_MODE }));

// Проверка юзернейма (для карточки профиля)
app.get('/api/lookup', needUser, async (req, res) => {
  const username = String(req.query.username || '').replace(/^@/, '');
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'bad_username' });
  const out = { username, name: null };
  // Bot API находит только публичные чаты и тех, кто уже писал боту — иначе имя останется null.
  const r = await tgApi('getChat', { chat_id: '@' + username });
  if (r.ok && r.result && r.result.type === 'private') {
    out.name = [r.result.first_name, r.result.last_name].filter(Boolean).join(' ') || null;
  }
  res.json(out);
});

// Создать заявку
app.post('/api/withdrawals', needUser, (req, res) => {
  const u = req.tgUser;
  upsertUser(u);
  if (rateLimited('wd:' + u.id, 10, 3600 * 1000)) return res.status(429).json({ error: 'too_many_requests' });

  const it = (req.body && req.body.item) || {};
  const tg = (req.body && req.body.target) || {};
  const item = {
    id: String(it.id || '').slice(0, 80),
    name: String(it.name || '').slice(0, 80),
    icon: String(it.icon || '🎁').slice(0, 8),
    rarity: String(it.rarity || 'common').slice(0, 16),
    value: Math.floor(Number(it.value)),
  };
  if (!item.id || !item.name || !Number.isFinite(item.value) || item.value < 0 || item.value > 10000000) {
    return res.status(400).json({ error: 'bad_item' });
  }

  let recipient;
  if (tg.mode === 'gift') {
    const un = String(tg.username || '').replace(/^@/, '');
    if (!USERNAME_RE.test(un)) return res.status(400).json({ error: 'bad_username' });
    recipient = { mode: 'gift', username: un, profileUrl: `https://t.me/${un}` };
  } else {
    recipient = {
      mode: 'self', username: u.username || '',
      profileUrl: u.username ? `https://t.me/${u.username}` : `tg://user?id=${u.id}`,
    };
  }

  if (db.withdrawals.some(w => w.user.id === u.id && w.item.id === item.id)) {
    return res.status(409).json({ error: 'duplicate' });
  }
  if (db.withdrawals.filter(w => w.user.id === u.id && w.status === 'pending').length >= 20) {
    return res.status(429).json({ error: 'too_many_pending' });
  }

  const w = {
    id: ++db.seq,
    status: 'pending',
    createdAt: Date.now(),
    item,
    user: {
      id: u.id, name: fullName(u), username: u.username, photo: u.photo_url,
      profileUrl: u.username ? `https://t.me/${u.username}` : `tg://user?id=${u.id}`,
    },
    recipient,
    messages: [],
  };
  db.withdrawals.push(w);
  saveDb();
  notifyAdmins(w).catch(e => console.error('notifyAdmins:', e));
  res.json({ ok: true, id: w.id, status: w.status });
});

// Статусы моих заявок
app.get('/api/withdrawals/mine', needUser, (req, res) => {
  const list = db.withdrawals
    .filter(w => w.user.id === req.tgUser.id)
    .map(w => ({ id: w.id, itemId: w.item.id, status: w.status }));
  res.json({ withdrawals: list });
});

// ----- админка -----
const adminView = w => ({
  id: w.id, status: w.status, createdAt: w.createdAt, closedAt: w.closedAt || null,
  item: w.item, user: w.user, recipient: w.recipient,
});

app.get('/api/admin/withdrawals', needAdmin, (req, res) => {
  const closed = req.query.tab === 'closed';
  const list = db.withdrawals
    .filter(w => (closed ? w.status !== 'pending' : w.status === 'pending'))
    .sort((a, b) => closed ? (b.closedAt || 0) - (a.closedAt || 0) : b.createdAt - a.createdAt)
    .map(adminView);
  const counts = {
    open: db.withdrawals.filter(w => w.status === 'pending').length,
    closed: db.withdrawals.filter(w => w.status !== 'pending').length,
  };
  res.json({ withdrawals: list, counts });
});

for (const [action, status] of [['close', 'closed'], ['reject', 'rejected']]) {
  app.post(`/api/admin/withdrawals/:id/${action}`, needAdmin, (req, res) => {
    const r = changeStatus(Number(req.params.id), status);
    if (r.error) return res.status(r.error === 'not_found' ? 404 : 409).json({ error: r.error });
    res.json({ ok: true, withdrawal: adminView(r.w) });
  });
}

// ================= Игроки: синхронизация баланса/инвентаря =================
// Баланс и инвентарь живут в приложении игрока. Приложение присылает их снимок сюда,
// а команды админа (пополнить, списать, выдать/удалить предмет) попадают в очередь
// и применяются в приложении при ближайшей синхронизации (обычно до 10 секунд).
const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'];
const photoOf = r => r.photo || (r.username ? `https://t.me/i/userpic/320/${r.username}.jpg` : '');

function upsertUser(u) {
  const key = String(u.id);
  const r = db.users[key] || (db.users[key] = {
    id: u.id, name: '', username: '', photo: '', balance: 0, inventory: [],
    firstSeen: Date.now(), lastSeen: 0, commands: [], log: [],
  });
  r.name = fullName(u);
  r.username = u.username || '';
  if (u.photo_url) r.photo = u.photo_url;
  r.lastSeen = Date.now();
  return r;
}

app.post('/api/sync', needUser, (req, res) => {
  const u = req.tgUser;
  if (rateLimited('sync:' + u.id, 90, 60 * 1000)) return res.status(429).json({ error: 'too_many_requests' });
  const rec = upsertUser(u);
  const b = req.body || {};

  // подтверждения применённых команд
  if (Array.isArray(b.ack) && b.ack.length) {
    const ack = new Set(b.ack.map(String));
    rec.commands = rec.commands.filter(c => !ack.has(c.id));
    rec.log.forEach(e => { if (ack.has(e.id)) e.applied = true; });
  }

  // снимок состояния от игрока
  const bal = Math.floor(Number(b.balance));
  if (Number.isFinite(bal) && bal >= 0 && bal <= 1e12) rec.balance = bal;
  if (Array.isArray(b.inventory)) {
    rec.inventory = b.inventory.slice(0, 500).map(x => ({
      id: String((x && x.id) || '').slice(0, 80),
      name: String((x && x.name) || 'Предмет').slice(0, 80),
      icon: String((x && x.icon) || '🎁').slice(0, 8),
      value: Math.max(0, Math.min(100000000, Math.floor(Number(x && x.value)) || 0)),
      rarity: RARITIES.includes(x && x.rarity) ? x.rarity : 'common',
    })).filter(x => x.id);
  }
  rec.lastSync = Date.now();
  saveDb();
  res.json({ ok: true, commands: rec.commands.slice(0, 50) });
});

function pendingDelta(rec) {
  return rec.commands.reduce((s, c) => s + (c.type === 'balance_add' ? c.amount : c.type === 'balance_sub' ? -c.amount : 0), 0);
}

const userCard = r => ({
  id: r.id, name: r.name, username: r.username, photo: photoOf(r),
  balance: r.balance, lastSeen: r.lastSeen, lastSync: r.lastSync || 0,
});
const userFull = r => ({
  ...userCard(r),
  inventory: r.inventory,
  pending: r.commands.map(c => ({ id: c.id, type: c.type, amount: c.amount, item: c.item, itemId: c.itemId })),
  pendingDelta: pendingDelta(r),
  log: r.log.slice(-30).reverse(),
});

function addCommand(rec, cmd, text) {
  if (rec.commands.length >= 100) return false;
  cmd.id = crypto.randomBytes(6).toString('hex');
  cmd.at = Date.now();
  rec.commands.push(cmd);
  rec.log.push({ id: cmd.id, at: cmd.at, text, applied: false });
  if (rec.log.length > 100) rec.log.splice(0, rec.log.length - 100);
  saveDb();
  return true;
}

// поиск игрока по username (также по имени или Telegram ID)
app.get('/api/admin/users', needAdmin, (req, res) => {
  const q = String(req.query.q || '').trim().replace(/^@/, '').toLowerCase();
  if (!q) return res.json({ users: [] });
  const list = Object.values(db.users).filter(r =>
    r.username.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || String(r.id) === q);
  list.sort((a, b) => (b.username.toLowerCase() === q) - (a.username.toLowerCase() === q) || b.lastSeen - a.lastSeen);
  res.json({ users: list.slice(0, 15).map(userCard) });
});

const getRec = (req, res) => {
  const r = db.users[String(req.params.id)];
  if (!r) { res.status(404).json({ error: 'user_not_found' }); return null; }
  return r;
};

app.get('/api/admin/users/:id', needAdmin, (req, res) => {
  const r = getRec(req, res); if (!r) return;
  res.json({ user: userFull(r) });
});

app.post('/api/admin/users/:id/balance', needAdmin, (req, res) => {
  const r = getRec(req, res); if (!r) return;
  const amount = Math.floor(Number(req.body && req.body.amount));
  const op = req.body && req.body.op;
  if (!(amount >= 1 && amount <= 100000000) || (op !== 'add' && op !== 'sub')) return res.status(400).json({ error: 'bad_amount' });
  const ok = addCommand(r, { type: op === 'add' ? 'balance_add' : 'balance_sub', amount },
    op === 'add' ? `Пополнение баланса +${amount} ★` : `Списание с баланса −${amount} ★`);
  if (!ok) return res.status(429).json({ error: 'too_many_pending' });
  res.json({ ok: true, user: userFull(r) });
});

app.post('/api/admin/users/:id/items', needAdmin, (req, res) => {
  const r = getRec(req, res); if (!r) return;
  const it = (req.body && req.body.item) || {};
  const item = {
    name: String(it.name || '').trim().slice(0, 80),
    icon: String(it.icon || '🎁').slice(0, 8),
    value: Math.floor(Number(it.value)),
    rarity: RARITIES.includes(it.rarity) ? it.rarity : 'common',
  };
  if (!item.name || !(item.value >= 0 && item.value <= 100000000)) return res.status(400).json({ error: 'bad_item' });
  const ok = addCommand(r, { type: 'item_add', item }, `Выдан предмет «${item.name}» (${item.value} ★)`);
  if (!ok) return res.status(429).json({ error: 'too_many_pending' });
  res.json({ ok: true, user: userFull(r) });
});

app.post('/api/admin/users/:id/items/remove', needAdmin, (req, res) => {
  const r = getRec(req, res); if (!r) return;
  const itemId = String((req.body && req.body.itemId) || '');
  const item = r.inventory.find(x => x.id === itemId);
  if (!item) return res.status(404).json({ error: 'item_not_found' });
  if (r.commands.some(c => c.type === 'item_remove' && c.itemId === itemId)) return res.status(409).json({ error: 'already_pending' });
  const ok = addCommand(r, { type: 'item_remove', itemId }, `Удалён предмет «${item.name}» (${item.value} ★)`);
  if (!ok) return res.status(429).json({ error: 'too_many_pending' });
  res.json({ ok: true, user: userFull(r) });
});

// ================= Battle: сервер комнат =================
app.use('/api/crash', require('./crash')({ needUser, authUser }));
// Почасовой лидерборд «Кто дороже вывел NFT» (см. leaderboard.js)
app.use('/api/leaderboard', require('./leaderboard')({ db, saveDb, needUser, needAdmin, addCommand, rateLimited }));
app.use('/api', require('./imgproxy')());
app.use('/api', require('./battle')());
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/healthz', (_req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));

app.listen(PORT, () => {
  console.log(`✅ Сервер: http://localhost:${PORT}   Админка: http://localhost:${PORT}/admin`);
  if (DEV_MODE) console.log('🧪 DEV_MODE включён (вход без Telegram разрешён). Токен админки по умолчанию: admin');
  if (!ADMIN_CHAT_IDS.length) console.log('ℹ️  ADMIN_CHAT_IDS пуст — уведомления в Telegram отправляться не будут (заявки видны в /admin).');
  pollBot().catch(e => console.error('pollBot:', e));
});
