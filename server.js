'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 8000, pingTimeout: 8000 });

const HOST_GRACE_MS = 60 * 1000;
const MAX_PLAYERS = 100;
const MAX_ROOMS = 500;
const ROOM_EMPTY_MS = 30 * 60 * 1000;
const ROOM_EXIT_MS = Number(process.env.ROOM_EXIT_MS) || 150 * 1000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
const WRONG_LOCK_MS = 10 * 1000;
const EARLY_GRACE_MS = 500;
const AFTER_RIGHT_MS = 3000;
const REOPEN_AFTER_RIGHT_MS = 4000;
const EARLY_NOTE_MS = 3000;
const EMOJIS = ['🦁', '🚀', '⚽', '🐯', '🦅', '🔥', '⭐', '🐺', '🦊', '🐼', '👑', '🎯'];
const startedAt = Date.now();

const pages = {
  '/': 'index.html',
  '/player': 'player.html',
  '/host': 'host.html',
  '/display': 'display.html',
  '/style.css': 'style.css',
  '/common.js': 'common.js',
  '/qr.js': 'qr.js',
  '/manifest.json': 'manifest.json',
  '/icon-192.png': 'icon-192.png',
  '/icon-512.png': 'icon-512.png'
};
Object.keys(pages).forEach((route) => {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, pages[route])));
});
app.get('/health', (req, res) => res.send('ok'));
app.get('/fonts/:name', (req, res) => {
  if (!/^[a-z0-9-]+\.woff2$/.test(req.params.name)) return res.sendStatus(404);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(path.join(__dirname, 'fonts', req.params.name), (err) => { if (err && !res.headersSent) res.sendStatus(404); });
});
app.get('/api/theme', (req, res) => {
  const room = rooms.get(normCode(req.query.r));
  res.json({ theme: room ? room.theme.v : 'tv' });
});
app.get('/api/room', (req, res) => {
  res.json({ exists: rooms.has(normCode(req.query.r)) });
});

/* ---------------- الحالة ---------------- */
function freshRound() {
  return { current: null, excluded: [], endsAt: 0, finished: false, onlyUnits: null };
}
function freshState() {
  return {
    mode: 'solo',
    teams: [],
    players: {},
    scores: {},
    locks: {},
    practice: false,
    entryLocked: false,
    hidden: false,
    ended: false,
    tiebreak: false,
    bell: 'open',
    verdict: null,
    duration: 3,
    value: 1,
    question: '',
    round: freshRound(),
    lastClosedAt: 0,
    lastRulingAt: 0,
    lastRuling: null,
    host: { token: null, socketId: null, lastSeen: 0 }
  };
}
/* ---------------- الغرف ---------------- */
const rooms = new Map();
const createLog = new Map();
let R = null;
let S = null;
let THEME = null;
function enter(room) { R = room; S = room.S; THEME = room.theme; }
function inRoom(room, fn) {
  if (rooms.get(room.code) !== room) return;
  enter(room);
  fn();
}
function normCode(x) {
  return String(x || '').trim().toUpperCase()
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[^A-Z0-9]/g, '').slice(0, 4);
}
function genCode() {
  for (let i = 0; i < 200; i++) {
    let c = '';
    for (let j = 0; j < 4; j++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
function makeRoom(code, key) {
  const room = { code, S: freshState(), theme: { v: 'tv' }, timer: null, hostKey: key, emptySince: 0 };
  room.S.host.token = key;
  rooms.set(code, room);
  return room;
}
function destroyRoom(room) {
  clearTimeout(room.timer);
  clearTimeout(room.exitTimer);
  rooms.delete(room.code);
}
const meta = new Map();

const tok = () => crypto.randomBytes(16).toString('hex');
function newPid(pref) {
  const used = new Set(Object.values(S.players).map((p) => p.pid));
  if (pref && /^[a-z0-9]{4,10}$/.test(String(pref)) && !used.has(String(pref))) return String(pref);
  let x;
  do { x = crypto.randomBytes(4).toString('hex'); } while (used.has(x));
  return x;
}
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 20);
const okEmoji = (e) => (EMOJIS.includes(e) ? e : '');
const okColor = (c) => (/^#[0-9a-fA-F]{6}$/.test(String(c)) ? String(c) : '#e11d48');
const teamById = (id) => S.teams.find((t) => t.id === id);
const playerByPid = (pid) => Object.values(S.players).find((p) => p.pid === pid);
function nameTaken(name, exceptId) {
  const low = name.toLowerCase();
  return Object.values(S.players).some((p) => p.id !== exceptId && p.name.toLowerCase() === low);
}
function unitOf(p) {
  return S.mode === 'teams' && p.teamId && teamById(p.teamId) ? 't:' + p.teamId : 'p:' + p.pid;
}
function membersOf(u) {
  return Object.values(S.players).filter((p) => unitOf(p) === u);
}
function unitInfo(u) {
  if (u.startsWith('t:')) {
    const t = teamById(u.slice(2));
    return t ? { name: t.name, emoji: '', color: t.color } : { name: '؟', emoji: '', color: '#888888' };
  }
  const p = playerByPid(u.slice(2));
  return p ? { name: p.name, emoji: p.emoji, color: '#f5b301' } : { name: '؟', emoji: '', color: '#888888' };
}
function blockReason(p) {
  const u = unitOf(p);
  if (S.mode === 'teams' && !(p.teamId && teamById(p.teamId))) return 'noteam';
  if (p.manualLock) return 'host';
  if ((S.locks[u] || 0) > Date.now()) return 'wrong';
  if (S.round.excluded.includes(u)) return 'excluded';
  if (S.round.onlyUnits && !S.round.onlyUnits.includes(u)) return 'tiebreak';
  return null;
}

/* ---------------- العرض ---------------- */
function rows(real) {
  let list;
  if (S.mode === 'teams') {
    list = S.teams.map((t) => {
      const u = 't:' + t.id;
      const mem = membersOf(u);
      return {
        unit: u, name: t.name, emoji: '', color: t.color,
        members: mem.map((m) => (m.emoji ? m.emoji + ' ' : '') + m.name),
        connected: mem.some((m) => m.sockets.size > 0)
      };
    });
  } else {
    list = Object.values(S.players).map((p) => ({
      unit: 'p:' + p.pid, name: p.name, emoji: p.emoji, color: '#f5b301',
      members: [], connected: p.sockets.size > 0
    }));
  }
  list.forEach((r) => { r.score = S.scores[r.unit] || 0; });
  list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  let rank = 0, prev = null;
  list.forEach((r, i) => { if (r.score !== prev) { rank = i + 1; prev = r.score; } r.rank = rank; });
  list.forEach((r) => { r.tied = list.filter((x) => x.rank === r.rank).length > 1; });
  if (S.hidden && !real) {
    list.sort((a, b) => a.name.localeCompare(b.name));
    list.forEach((r) => { r.score = null; r.rank = null; r.tied = false; });
  }
  return list;
}
const THEMES = ["tv", "cartoon", "graphic", "majlis", "neon", "pixel", "space", "paper", "desert", "manga", "ocean", "minimal", "pastel", "stadium", "gold", "forest", "ice", "sunset", "coffee", "dark"];
function pub() {
  const now = Date.now();
  const shown = rows(false);
  const real = rows(true);
  const top = real[0];
  const tieAvail = S.ended && !S.hidden && !!top && top.score > 0 &&
    real.filter((r) => r.rank === 1).length > 1;
  return {
    now, startedAt,
    theme: THEME.v,
    code: R.code, maxPlayers: MAX_PLAYERS,
    mode: S.mode, teams: S.teams, practice: S.practice, entryLocked: S.entryLocked,
    hidden: S.hidden, ended: S.ended, tiebreak: S.tiebreak,
    bell: S.bell, duration: S.duration, value: S.value, question: S.question,
    first: S.round.current ? Object.assign({ unit: S.round.current }, unitInfo(S.round.current)) : null,
    endsAt: S.round.endsAt,
    verdict: S.verdict && (S.verdict.type === 'right' || S.verdict.until > now) ? { type: S.verdict.type, name: S.verdict.name, emoji: S.verdict.emoji } : null,
    rows: shown, tieAvail, canUndo: !!S.lastRuling,
    players: Object.values(S.players).map((p) => ({
      pid: p.pid, name: p.name, emoji: p.emoji, teamId: p.teamId,
      connected: p.sockets.size > 0, manualLock: p.manualLock, penalty: p.penalty,
      wrongLock: (S.locks[unitOf(p)] || 0) > now
    })),
    _real: real
  };
}
function meInfo(p) {
  const u = unitOf(p);
  const now = Date.now();
  let status, reason = null;
  if (S.ended) status = 'ended';
  else if (S.bell === 'closed') status = 'closed';
  else if (S.bell === 'answering') status = S.round.current === u ? 'first' : 'other';
  else { reason = blockReason(p); status = reason ? 'locked' : 'ready'; }
  return {
    pid: p.pid, name: p.name, emoji: p.emoji, teamId: p.teamId, status, reason,
    pending: !!S.round.current && S.round.current === u && !S.round.finished && !S.ended,
    verdict: S.verdict && S.verdict.unit === u && (S.verdict.type === 'right' || S.verdict.until > now) ? S.verdict.type : null,
    penalty: p.penalty, lockEndsAt: (S.locks[u] || 0) > now ? S.locks[u] : 0
  };
}
function sendAll() {
  const base = pub();
  const real = base._real;
  delete base._real;
  const ids = {};
  Object.values(S.players).forEach((p) => { ids[p.pid] = p.id; });
  const ids2 = io.sockets.adapter.rooms.get(R.code) || new Set();
  ids2.forEach((sid) => {
    const s = io.sockets.sockets.get(sid);
    if (!s) return;
    const m = meta.get(s.id);
    if (m && m.role === 'player') {
      const p = S.players[m.id];
      s.emit('state', p ? Object.assign({}, base, { me: meInfo(p) }) : base);
    } else if (m && m.role === 'host') {
      s.emit('state', Object.assign({}, base, {
        isHost: true, rowsReal: real, scoresRaw: S.scores, hostIds: ids
      }));
    } else {
      s.emit('state', base);
    }
  });
}
const broadcast = sendAll;
function evt(e) { io.to(R.code).emit('evt', e); }

/* ---------------- منطق الجولة ---------------- */
function openBell() {
  if (S.ended) return;
  if (S.bell !== 'closed') return;
  if (S.round.finished) {
    const only = S.tiebreak ? S.round.onlyUnits : null;
    S.round = { current: null, excluded: [], endsAt: 0, finished: false, onlyUnits: only };
  }
  Object.values(S.players).forEach((p) => {
    if (p.penalty) {
      const u = unitOf(p);
      if (!S.round.excluded.includes(u)) S.round.excluded.push(u);
      p.penalty = false;
    }
  });
  S.bell = 'open';
  S.verdict = null;
  broadcast();
}
function closeBell() {
  clearTimeout(R.timer);
  S.bell = 'closed';
  S.lastClosedAt = Date.now();
  S.round.endsAt = 0;
  broadcast();
}
function handlePress(p, socket) {
  const now = Date.now();
  const u = unitOf(p);
  if (S.ended) return;
  if (S.bell === 'open') {
    if (blockReason(p)) return;
    S.bell = 'answering';
    S.round.current = u;
    S.round.endsAt = now + S.duration * 1000;
    S.round.excluded.push(u);
    if (!S.practice) S.entryLocked = true;
    clearTimeout(R.timer);
    const room = R;
    R.timer = setTimeout(() => inRoom(room, () => {
      if (S.bell === 'answering') { S.bell = 'open'; broadcast(); }
    }), S.duration * 1000);
    const info = unitInfo(u);
    socket.emit('youFirst');
    evt({ type: 'press', name: info.name, emoji: info.emoji });
    broadcast();
  } else if (S.bell === 'closed') {
    if (now - S.lastClosedAt < EARLY_GRACE_MS) return;
    if (now - S.lastRulingAt < AFTER_RIGHT_MS) return;
    if (now - (p.lastEarlyAt || 0) < EARLY_NOTE_MS) return;
    p.lastEarlyAt = now;
    const info = unitInfo(u);
    evt({ type: 'early', name: info.name, emoji: info.emoji });
  }
}
function ruling(type) {
  const u = S.round.current;
  if (!u || S.ended) return;
  const now = Date.now();
  clearTimeout(R.timer);
  const info = unitInfo(u);
  if (type === 'right') {
    const counted = !S.practice;
    if (counted) S.scores[u] = (S.scores[u] || 0) + S.value;
    S.lastRuling = { type, unit: u, value: S.value, counted, wasTiebreak: S.tiebreak };
    S.verdict = { type: 'right', unit: u, name: info.name, emoji: info.emoji };
    S.question = '';
    S.bell = 'closed';
    S.round.finished = true;
    S.round.endsAt = 0;
    S.lastRulingAt = now;
    S.lastClosedAt = now;
    if (S.tiebreak) { S.tiebreak = false; S.round.onlyUnits = null; S.ended = true; }
    const stamp = now;
    const room = R;
    setTimeout(() => inRoom(room, () => {
      if (S.lastRulingAt === stamp && S.bell === 'closed' && S.round.finished && !S.ended && !S.tiebreak) openBell();
    }), REOPEN_AFTER_RIGHT_MS);
    evt({ type: 'ruling', result: 'right', name: info.name, emoji: info.emoji, value: counted ? S.value : 0 });
  } else {
    S.locks[u] = now + WRONG_LOCK_MS;
    S.round.excluded = S.round.excluded.filter((x) => x !== u);
    S.round.current = null;
    S.round.endsAt = 0;
    if (S.bell === 'answering') S.bell = 'open';
    S.lastRuling = { type, unit: u };
    S.verdict = { type: 'wrong', unit: u, name: info.name, emoji: info.emoji, until: now + WRONG_LOCK_MS };
    const room2 = R;
    setTimeout(() => inRoom(room2, broadcast), WRONG_LOCK_MS + 150);
    evt({ type: 'ruling', result: 'wrong', name: info.name, emoji: info.emoji });
  }
  broadcast();
}
function undo() {
  const r = S.lastRuling;
  if (!r) return;
  if (r.type === 'right') {
    if (r.counted) S.scores[r.unit] = Math.max(0, (S.scores[r.unit] || 0) - r.value);
    if (r.wasTiebreak) { S.tiebreak = true; S.ended = false; }
    S.bell = 'open';
    S.round.finished = false;
    S.round.current = r.unit;
    if (!S.round.excluded.includes(r.unit)) S.round.excluded.push(r.unit);
  } else {
    S.locks[r.unit] = 0;
    S.round.current = r.unit;
    if (!S.round.excluded.includes(r.unit)) S.round.excluded.push(r.unit);
  }
  S.lastRuling = null;
  S.verdict = null;
  evt({ type: 'undo' });
  broadcast();
}
function resetPoints() {
  clearTimeout(R.timer);
  S.scores = {};
  S.locks = {};
  S.ended = false;
  S.hidden = false;
  S.tiebreak = false;
  S.bell = 'open';
  S.round = freshRound();
  S.lastRuling = null;
  S.verdict = null;
  Object.values(S.players).forEach((p) => { p.penalty = false; p.manualLock = false; });
  broadcast();
}
function kickPlayer(p) {
  p.sockets.forEach((sid) => {
    const s = io.sockets.sockets.get(sid);
    if (s) { s.emit('kicked'); meta.delete(sid); }
  });
  delete S.scores['p:' + p.pid];
  delete S.locks['p:' + p.pid];
  delete S.players[p.id];
}

/* ---------------- الاتصال ---------------- */
function getIp(socket) {
  const xf = socket.handshake.headers['x-forwarded-for'];
  return xf ? String(xf).split(',')[0].trim() : socket.handshake.address;
}
function isHost(socket) {
  const m = meta.get(socket.id);
  return !!(m && m.role === 'host' && S.host.socketId === socket.id);
}
function shutRoom(room) {
  io.to(room.code).emit('roomClosed');
  const ids = Array.from(io.sockets.adapter.rooms.get(room.code) || []);
  ids.forEach((sid) => {
    const sk = io.sockets.sockets.get(sid);
    if (sk) { sk.leave(room.code); sk.data.room = ''; meta.delete(sid); }
  });
  destroyRoom(room);
}
function takeSeat(socket) {
  clearTimeout(R.exitTimer);
  S.host.socketId = socket.id;
  S.host.lastSeen = Date.now();
  meta.set(socket.id, { role: 'host' });
}

function rateOk(ip) {
  const now = Date.now();
  const list = (createLog.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (list.length >= 8) { createLog.set(ip, list); return false; }
  list.push(now);
  createLog.set(ip, list);
  return true;
}

io.on('connection', (socket) => {
  const code = normCode(socket.handshake.query && socket.handshake.query.room);
  const first = rooms.get(code);
  if (first) {
    socket.data.room = code;
    socket.join(code);
    enter(first);
    first.emptySince = 0;
    socket.emit('state', Object.assign(pub(), { _real: undefined }));
  } else {
    socket.data.room = '';
    socket.emit('noRoom');
  }
  const on = (ev, fn) => socket.on(ev, function () {
    const room = rooms.get(socket.data.room);
    const args = Array.prototype.slice.call(arguments);
    if (!room) {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') cb({ error: 'noroom' });
      return;
    }
    enter(room);
    fn.apply(null, args);
  });

  socket.on('createRoom', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    d = d || {};
    if (rooms.has(socket.data.room)) return cb({ error: 'أنت داخل غرفة بالفعل' });
    if (!rateOk(getIp(socket))) return cb({ error: 'محاولات كثيرة، انتظر شوي' });
    if (rooms.size >= MAX_ROOMS) return cb({ error: 'السيرفر ممتلئ حاليًا، جرّب بعد قليل' });
    const wantCode = normCode(d.code);
    const wantKey = String(d.key || '');
    let c = CODE_RE.test(wantCode) && !rooms.has(wantCode) ? wantCode : genCode();
    if (!c) return cb({ error: 'تعذّر إنشاء الغرفة' });
    const key = /^[a-f0-9]{32}$/.test(wantKey) && c === wantCode ? wantKey : tok();
    const room = makeRoom(c, key);
    socket.data.room = c;
    socket.join(c);
    enter(room);
    takeSeat(socket);
    cb({ ok: true, code: c, key });
    sendAll();
  });

  on('watch', () => { meta.set(socket.id, { role: 'display' }); sendAll(); });

  on('join', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    d = d || {};
    const id = String(d.id || '').slice(0, 64);
    if (!/^[a-zA-Z0-9]{8,64}$/.test(id)) return cb({ error: 'خطأ في الدخول، حدّث الصفحة' });
    let p = S.players[id];
    const wantName = cleanName(d.name);
    /* لاعب رجع بنفس الاسم (مسح بيانات المتصفح مثلًا) والاسم صاحبه غير متصل: يرجع لمكانه */
    const old = !p && wantName ? Object.values(S.players).find((x) => x.sockets.size === 0 && x.name.toLowerCase() === wantName.toLowerCase()) : null;
    if (old) {
      delete S.players[old.id];
      old.id = id;
      S.players[id] = old;
      p = old;
    }
    if (!p) {
      const name = wantName;
      if (S.entryLocked) return cb({ error: 'الدخول مقفل حاليًا، اطلب من المقدّم يفتحه' });
      if (Object.keys(S.players).length >= MAX_PLAYERS) return cb({ error: 'الغرفة ممتلئة' });
      if (!name) return cb({ error: 'اكتب اسمك' });
      if (nameTaken(name, id)) return cb({ error: 'الاسم محجوز، اختر اسم ثاني' });
      p = S.players[id] = {
        id, pid: newPid(), name, emoji: okEmoji(d.emoji), teamId: null,
        sockets: new Set(), manualLock: false, penalty: false
      };
    }
    if (d.teamId && teamById(String(d.teamId))) p.teamId = String(d.teamId);
    p.sockets.add(socket.id);
    meta.set(socket.id, { role: 'player', id });
    cb({ ok: true });
    sendAll();
  });

  on('setTeam', (teamId) => {
    const m = meta.get(socket.id);
    if (!m || m.role !== 'player') return;
    const p = S.players[m.id];
    if (p && teamById(String(teamId))) { p.teamId = String(teamId); sendAll(); }
  });

  on('press', () => {
    const m = meta.get(socket.id);
    if (!m || m.role !== 'player') return;
    const p = S.players[m.id];
    if (p) handlePress(p, socket);
  });

  on('leave', () => {
    const m = meta.get(socket.id);
    if (!m || m.role !== 'player') return;
    const p = S.players[m.id];
    if (p) { kickPlayer(p); sendAll(); }
  });

  on('hostResume', (key, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!key || String(key) !== R.hostKey) return cb({ error: 'login' });
    takeSeat(socket);
    cb({ ok: true });
    sendAll();
  });

  on('cmd', (c, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!isHost(socket) || !c) return cb({ error: 'not host' });
    const a = c.a;
    switch (a) {
      case 'hostExit': {
        THEME.v = 'tv';
        const room = R;
        clearTimeout(room.exitTimer);
        room.exitTimer = setTimeout(() => {
          if (rooms.get(room.code) === room && !room.S.host.socketId) shutRoom(room);
        }, ROOM_EXIT_MS);
        S.host.socketId = null;
        S.host.lastSeen = Date.now();
        meta.set(socket.id, { role: 'display' });
        break;
      }
      case 'closeRoom': {
        shutRoom(R);
        return cb({ ok: true });
      }
      case 'newCode': {
        const nc = genCode();
        if (!nc) return cb({ error: 'تعذّر تغيير الرمز' });
        const old = R.code;
        const ids = Array.from(io.sockets.adapter.rooms.get(old) || []);
        rooms.delete(old);
        R.code = nc;
        rooms.set(nc, R);
        ids.forEach((sid) => {
          const sk = io.sockets.sockets.get(sid);
          if (sk) { sk.leave(old); sk.join(nc); sk.data.room = nc; }
        });
        io.to(nc).emit('roomCode', nc);
        break;
      }
      case 'setMode':
        if (c.mode === 'solo' || c.mode === 'teams') S.mode = c.mode;
        break;
      case 'addTeam': {
        const name = cleanName(c.name);
        if (!name || S.teams.length >= 12) return cb({ error: 'اسم الفريق مطلوب' });
        if (S.teams.some((t) => t.name.toLowerCase() === name.toLowerCase())) return cb({ error: 'الاسم مكرر' });
        S.teams.push({ id: crypto.randomBytes(4).toString('hex'), name, color: okColor(c.color) });
        break;
      }
      case 'removeTeam':
        S.teams = S.teams.filter((t) => t.id !== c.id);
        Object.values(S.players).forEach((p) => { if (p.teamId === c.id) p.teamId = null; });
        delete S.scores['t:' + c.id];
        break;
      case 'setTheme': if (THEMES.includes(c.v)) THEME.v = c.v; break;
      case 'setPractice': S.practice = !!c.on; break;
      case 'setEntryLocked': S.entryLocked = !!c.on; break;
      case 'setDuration': if ([3, 5, 10].includes(Number(c.v))) S.duration = Number(c.v); break;
      case 'setValue': if ([1, 2, 3].includes(Number(c.v))) S.value = Number(c.v); break;
      case 'setQuestion': S.question = String(c.text || '').slice(0, 300); break;
      case 'openBell': openBell(); return cb({ ok: true });
      case 'closeBell': closeBell(); return cb({ ok: true });
      case 'ruling': if (c.r === 'right' || c.r === 'wrong') ruling(c.r); return cb({ ok: true });
      case 'undo': undo(); return cb({ ok: true });
      case 'lockPlayer': {
        const p = playerByPid(String(c.pid));
        if (p) {
          const lock = !!c.on;
          p.manualLock = lock;
          if (!lock) {
            p.penalty = false;
            const u = unitOf(p);
            S.locks[u] = 0;
            S.round.excluded = S.round.excluded.filter((x) => x !== u);
          }
        }
        break;
      }
      case 'kick': {
        const p = playerByPid(String(c.pid));
        if (p) kickPlayer(p);
        break;
      }
      case 'adjust': {
        const u = String(c.unit || '');
        const d = Number(c.d);
        if ((u.startsWith('p:') || u.startsWith('t:')) && (d === 1 || d === -1)) {
          S.scores[u] = Math.max(0, (S.scores[u] || 0) + d);
        }
        break;
      }
      case 'end':
        clearTimeout(R.timer);
        S.ended = true; S.bell = 'closed'; S.tiebreak = false; S.hidden = false;
        break;
      case 'hide': S.hidden = !!c.on; break;
      case 'reveal':
        S.hidden = false; S.ended = true; S.bell = 'closed';
        clearTimeout(R.timer);
        evt({ type: 'reveal' });
        break;
      case 'tiebreak': {
        const real = rows(true);
        if (!(S.ended && real[0] && real[0].score > 0)) break;
        const tied = real.filter((r) => r.rank === 1).map((r) => r.unit);
        if (tied.length < 2) break;
        S.ended = false; S.tiebreak = true; S.bell = 'closed';
        S.round = { current: null, excluded: [], endsAt: 0, finished: true, onlyUnits: tied };
        break;
      }
      case 'resetPoints': resetPoints(); return cb({ ok: true });
      case 'clearAll': {
        Object.values(S.players).slice().forEach(kickPlayer);
        const keep = { host: S.host, mode: S.mode };
        clearTimeout(R.timer);
        S = freshState();
        S.host = keep.host;
        S.mode = keep.mode;
        R.S = S;
        break;
      }
      case 'restore': {
        const snap = c.snap;
        if (!snap || typeof snap !== 'object') break;
        if (snap.mode === 'teams' || snap.mode === 'solo') S.mode = snap.mode;
        if (Array.isArray(snap.teams)) {
          S.teams = snap.teams.slice(0, 12).map((t) => ({
            id: String(t.id || '').slice(0, 20), name: cleanName(t.name), color: okColor(t.color)
          })).filter((t) => t.id && t.name);
        }
        const map = {};
        (Array.isArray(snap.players) ? snap.players : []).slice(0, 300).forEach((sp) => {
          const id = String(sp.id || '').slice(0, 64);
          if (!/^[a-zA-Z0-9]{8,64}$/.test(id)) return;
          let p = S.players[id];
          if (!p) {
            const name = cleanName(sp.name);
            if (!name || nameTaken(name, id)) return;
            p = S.players[id] = {
              id, pid: newPid(sp.pid), name, emoji: okEmoji(sp.emoji), teamId: null,
              sockets: new Set(), manualLock: false, penalty: false
            };
          }
          if (sp.teamId && teamById(String(sp.teamId))) p.teamId = String(sp.teamId);
          map[String(sp.pid)] = p.pid;
        });
        const sc = {};
        Object.keys(snap.scores || {}).forEach((k) => {
          const n = Number(snap.scores[k]);
          if (!isFinite(n) || n < 0) return;
          if (k.startsWith('p:')) { const np = map[k.slice(2)]; if (np) sc['p:' + np] = n; }
          else if (k.startsWith('t:') && teamById(k.slice(2))) sc[k] = n;
        });
        S.scores = sc;
        break;
      }
      default:
        return cb({ error: 'unknown' });
    }
    cb({ ok: true });
    sendAll();
  });

  socket.on('disconnect', () => {
    const m = meta.get(socket.id);
    meta.delete(socket.id);
    const room = rooms.get(socket.data.room);
    if (!room) return;
    enter(room);
    if (m && m.role === 'player') {
      const p = S.players[m.id];
      if (p) p.sockets.delete(socket.id);
    }
    if (S.host.socketId === socket.id) {
      S.host.socketId = null;
      S.host.lastSeen = Date.now();
      setTimeout(() => inRoom(room, () => {
        if (!S.host.socketId && Date.now() - S.host.lastSeen >= HOST_GRACE_MS) { THEME.v = 'tv'; sendAll(); }
      }), HOST_GRACE_MS + 500);
    }
    sendAll();
  });
});

/* حذف الغرف الفاضية بعد نصف ساعة */
setInterval(() => {
  const now = Date.now();
  rooms.forEach((room) => {
    const n = (io.sockets.adapter.rooms.get(room.code) || new Set()).size;
    if (n > 0) { room.emptySince = 0; return; }
    if (!room.emptySince) { room.emptySince = now; return; }
    if (now - room.emptySince > ROOM_EMPTY_MS) destroyRoom(room);
  });
  createLog.forEach((list, ip) => {
    const l = list.filter((t) => now - t < 10 * 60 * 1000);
    if (l.length) createLog.set(ip, l); else createLog.delete(ip);
  });
}, 60 * 1000).unref();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Buzzer server on port ' + PORT);
});
