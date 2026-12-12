/* ==========================================================================
   PROTOVOID · Servidor PvP en tiempo real v2 (clases, 5 contra 5, captura la bandera)
   Node.js puro, sin dependencias: HTTP + WebSocket (RFC 6455) propio.
   Rutas:  GET /ping  -> OK   ·   GET /  -> estado   ·   WebSocket en /ws
   ========================================================================== */
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = 10;
const FRAG_LIMIT = 20;            // gana quien llegue primero a 20 bajas
const RESPAWN_MS = 3000;
const PICKUP_RESPAWN_MS = 20000;
const MAX_HIT = 200;              // daño máximo aceptado por impacto
const START_HP = 100;
const CLASSES = { cazador: 100, rey: 160, mago: 80, druida: 110, tirador: 85, monje: 115 };
const GAMES = { ffa: { frag: 20 }, tdm: { frag: 30 }, ctf: { caps: 3 }, hub: {}, coop: {}, groove: {} };
const HUB_MAX = 24;
const MAPS_BY_GAME = { ffa: [4, 6], tdm: [6, 4], ctf: [5], hub: [7], coop: [0, 1, 2, 3], groove: [0, 1, 2, 3] };
// bases de las banderas por mapa (coordenadas del mapa del cliente)
const FLAGBASE = { 5: { r: [3.5, 13.5], b: [36.5, 13.5] }, 6: { r: [3.5, 20.5], b: [36.5, 20.5] }, 4: { r: [3.5, 18.5], b: [33.5, 18.5] } };
const FLAG_RETURN_MS = 25000;

/* ------------------------------ salas ------------------------------ */
const rooms = new Map();          // código -> sala
let nextId = 1;

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c; do { c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; } while (rooms.has(c));
  return c;
}
function newRoom(isPublic, game, map) {
  game = GAMES[game] ? game : 'ffa'; const maps = MAPS_BY_GAME[game]; map = maps.includes(map) ? map : maps[Math.floor(Math.random() * maps.length)];
  const r = { code: makeCode(), pub: isPublic, game, map, players: new Map(), picks: {}, created: Date.now(), over: false, score: { r: 0, b: 0 }, flags: null };
  if (game === 'ctf') resetFlags(r);
  rooms.set(r.code, r); return r;
}
function resetFlags(r) { const fb = FLAGBASE[r.map] || FLAGBASE[5]; r.flags = { r: { st: 'base', x: fb.r[0], y: fb.r[1], by: 0, t: 0 }, b: { st: 'base', x: fb.b[0], y: fb.b[1], by: 0, t: 0 } }; }
function findPublicRoom(game) {
  let best = null; game = GAMES[game] ? game : 'ffa';
  for (const r of rooms.values()) if (r.pub && r.game === game && !r.over && r.players.size < roomMax(r) && (!best || r.players.size > best.players.size)) best = r;
  return best || newRoom(true, game);
}
function publicInfo(p) { return { id: p.id, name: p.name, col: p.col, av: p.av, title: p.title || '', cls: p.cls, team: p.team, k: p.k, d: p.d, cap: p.cap || 0, dmg: Math.round(p.dmgDone || 0), hp: p.hp, maxhp: p.maxhp, alive: p.alive, x: p.x, y: p.y, a: p.a, w: p.w }; }
function roomMax(r) { return r.game === 'hub' || r.game === 'groove' ? HUB_MAX : r.game === 'coop' ? 2 : MAX_PLAYERS; }
function teamOf(room) { let r = 0, b = 0; for (const o of room.players.values()) { if (o.team === 'r') r++; else if (o.team === 'b') b++; } return r <= b ? 'r' : 'b'; }
function flagsMsg(room) { return { t: 'flags', flags: room.flags, score: room.score }; }
function send(p, msg) { if (p.sock && !p.sock.destroyed) wsSend(p.sock, JSON.stringify(msg)); }
function broadcast(room, msg, exceptId) { const s = JSON.stringify(msg); for (const p of room.players.values()) if (p.id !== exceptId && p.sock && !p.sock.destroyed) wsSend(p.sock, s); }

function clean(s, n) { return String(s || '').replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, n); }
function num(v, lo, hi) { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0; }

function joinRoom(p, m) {
  let room = null;
  if (m.mode === 'create') room = newRoom(false, m.game, num(m.map, 0, 20) | 0);
  else if (m.mode === 'code') {
    room = rooms.get(clean(m.code, 4).toUpperCase());
    if (!room) return send(p, { t: 'err', msg: 'No existe una sala con ese código.' });
    if (room.players.size >= roomMax(room)) return send(p, { t: 'err', msg: 'Esa sala está llena.' });
  } else room = findPublicRoom(m.game);
  p.name = clean(m.name, 14) || 'CAZADOR';
  p.col = /^#[0-9a-fA-F]{6}$/.test(m.col || '') ? m.col : '#fbbf24';
  p.av = num(m.av, 0, 30) | 0;
  p.title = clean(m.title, 24);
  p.cls = CLASSES[m.cls] ? m.cls : 'cazador'; p.maxhp = CLASSES[p.cls]; p.team = room.game === 'ffa' || room.game === 'hub' || room.game === 'coop' || room.game === 'groove' ? '' : teamOf(room); p.cap = 0; p.dmgDone = 0;
  p.room = room; p.hp = p.maxhp; p.alive = true; p.k = 0; p.d = 0; p.x = 0; p.y = 0; p.a = 0; p.w = 2;
  p.host = room.players.size === 0; room.players.set(p.id, p);
  const picks = Object.keys(room.picks).filter(i => room.picks[i] > Date.now()).map(Number);
  send(p, { t: 'welcome', host: !!p.host, id: p.id, code: room.code, pub: room.pub, game: room.game, map: room.map, team: p.team, cls: p.cls, maxhp: p.maxhp, score: room.score, flags: room.flags, max: roomMax(room), frag: (GAMES[room.game].frag || 0), caps: (GAMES[room.game].caps || 0), players: [...room.players.values()].filter(o => o.id !== p.id).map(publicInfo), taken: picks });
  broadcast(room, { t: 'join', p: publicInfo(p) }, p.id);
  log(`${p.name} entró a ${room.code} (${room.players.size}/${roomMax(room)})`);
}
function leaveRoom(p) {
  const room = p.room; if (!room) return; dropFlag(room, p); room.players.delete(p.id); p.room = null;
  broadcast(room, { t: 'leave', id: p.id });
  if (!room.players.size) rooms.delete(room.code);
  log(`${p.name} salió de ${room.code}`);
}
function handle(p, raw) {
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  const now = Date.now();
  // límite simple de mensajes por segundo
  if (now - p.rateT > 1000) { p.rateT = now; p.rate = 0; }
  if (++p.rate > 90) return;
  if (m.t === 'join') { if (p.room) leaveRoom(p); return joinRoom(p, m); }
  if (m.t === 'ping') return send(p, { t: 'pong', c: m.c });
  const room = p.room; if (!room) return;
  if (m.t === 'co') { if (room.game !== 'coop' && room.game !== 'groove') return; const d = JSON.stringify(m.d || null); if (d.length > 24000) return; broadcast(room, { t: 'co', id: p.id, d: m.d }, p.id); return; }
  if ((room.game === 'coop' || room.game === 'groove') && m.t !== 'chat') return;
  if (room.game === 'hub' && (m.t === 'hit' || m.t === 'hazard' || m.t === 'flag' || m.t === 'abil' || m.t === 'drain')) return;
  switch (m.t) {
    case 'st': // posición, ángulo, arma, animación
      if (!p.alive) return;
      p.x = num(m.x, 0, 200); p.y = num(m.y, 0, 200); p.a = num(m.a, -100, 100); p.w = num(m.w, 0, 20) | 0;
      if (room.flags) for (const f of ['r', 'b']) { const F = room.flags[f]; if (F.st === 'carried' && F.by === p.id) { F.x = p.x; F.y = p.y; } }
      broadcast(room, { t: 'st', id: p.id, x: p.x, y: p.y, a: p.a, z: num(m.z, -2, 3), w: p.w, mv: m.mv ? 1 : 0, ar: num(m.ar, 0, 200) | 0 }, p.id);
      break;
    case 'fire':
      if (!p.alive) return;
      broadcast(room, { t: 'fire', id: p.id, w: num(m.w, 0, 20) | 0 }, p.id);
      break;
    case 'hit': { // el que dispara avisa del impacto; el servidor aplica la vida
      const v = room.players.get(m.id | 0); if (!v || !v.alive || !p.alive || v === p || room.over) return;
      if (room.game !== 'ffa' && v.team === p.team) return; // sin fuego amigo
      let dmg = num(m.dmg, 0, MAX_HIT); const ar = num(m.ar, 0, 200);
      if (ar > 0) dmg = dmg * .6; // la armadura de la víctima absorbe parte (el cliente lleva la cuenta fina)
      if ((v.shieldUntil || 0) > now) dmg *= .3;
      if ((p.invUntil || 0) > now) p.invUntil = 0;
      v.hp -= dmg; v.lastBy = p.id; p.dmgDone = (p.dmgDone || 0) + dmg;
      broadcast(room, { t: 'dmg', id: v.id, hp: Math.max(0, Math.round(v.hp)), by: p.id, w: num(m.w, 0, 20) | 0 });
      if (v.hp <= 0) kill(room, v, p, num(m.w, 0, 20) | 0);
      break;
    }
    case 'hazard': { // daño del entorno (pinchos, explosión propia, lava)
      if (!p.alive || room.over) return; p.hp -= num(m.dmg, 0, 100);
      broadcast(room, { t: 'dmg', id: p.id, hp: Math.max(0, Math.round(p.hp)), by: 0 });
      if (p.hp <= 0) kill(room, p, null, 0);
      break;
    }
    case 'pick': { // objetos del mapa compartidos
      const i = num(m.i, 0, 500) | 0; if ((room.picks[i] || 0) > now) return;
      room.picks[i] = now + PICKUP_RESPAWN_MS;
      broadcast(room, { t: 'pk', i, on: 0 }, p.id);
      setTimeout(() => { if (rooms.has(room.code)) broadcast(room, { t: 'pk', i, on: 1 }); }, PICKUP_RESPAWN_MS);
      break;
    }
    case 'heal': { // botiquín recogido: el servidor sube la vida (máx. 100, y no más de 60 cada 2 s)
      if (!p.alive || room.over) return; const want = num(m.hp, 0, 100);
      if (now - (p.healAt || 0) < 2000 || want <= p.hp) return; p.healAt = now; p.hp = Math.min(want, p.hp + 60, p.maxhp);
      broadcast(room, { t: 'dmg', id: p.id, hp: Math.round(p.hp), by: -1 }, p.id);
      break;
    }
    case 'abil': { // habilidades de clase (Q)
      if (!p.alive || room.over) return; const k = clean(m.k, 10); const cd = { dash: 5000, shield: 13000, blink: 6000, heal: 12000, inv: 15000, drain: 11000 }[k]; if (!cd) return;
      if (now - (p.abilAt || 0) < cd - 300) return; p.abilAt = now;
      if (k === 'shield') p.shieldUntil = now + 3000;
      if (k === 'inv') p.invUntil = now + 4000;
      if (k === 'heal') { p.hp = Math.min(p.maxhp, p.hp + 45); broadcast(room, { t: 'dmg', id: p.id, hp: Math.round(p.hp), by: -1 }); }
      if (k === 'drain') { const v = room.players.get(m.id | 0); if (v && v.alive && v !== p && (room.game === 'ffa' || v.team !== p.team) && Math.hypot(v.x - p.x, v.y - p.y) < 8) { v.hp -= 28; v.lastBy = p.id; p.dmgDone += 28; p.hp = Math.min(p.maxhp, p.hp + 28); broadcast(room, { t: 'dmg', id: v.id, hp: Math.max(0, Math.round(v.hp)), by: p.id, w: 99 }); broadcast(room, { t: 'dmg', id: p.id, hp: Math.round(p.hp), by: -1 }); if (v.hp <= 0) kill(room, v, p, 99); } }
      broadcast(room, { t: 'abil', id: p.id, k, x: num(m.x, 0, 200), y: num(m.y, 0, 200) });
      break;
    }
    case 'flag': { // captura la bandera
      if (room.game !== 'ctf' || !room.flags || !p.alive || room.over) return; const f = m.f === 'r' ? 'r' : 'b', F = room.flags[f];
      if (Math.hypot(F.x - p.x, F.y - p.y) > 2.2 && F.st !== 'carried') return;
      if (f !== p.team) { // bandera enemiga
        if (F.st === 'carried') return; F.st = 'carried'; F.by = p.id; broadcast(room, { t: 'flagev', ev: 'take', f, by: p.id }); broadcast(room, flagsMsg(room));
      } else { // la propia
        if (F.st === 'dropped') { const fb = FLAGBASE[room.map] || FLAGBASE[5]; F.st = 'base'; F.x = fb[f][0]; F.y = fb[f][1]; F.by = 0; broadcast(room, { t: 'flagev', ev: 'return', f, by: p.id }); broadcast(room, flagsMsg(room)); }
        else if (F.st === 'base') { const ef = f === 'r' ? 'b' : 'r', E = room.flags[ef]; if (E.st === 'carried' && E.by === p.id) { room.score[p.team]++; p.cap = (p.cap || 0) + 1; const fb = FLAGBASE[room.map] || FLAGBASE[5]; E.st = 'base'; E.x = fb[ef][0]; E.y = fb[ef][1]; E.by = 0;
          broadcast(room, { t: 'flagev', ev: 'cap', f: ef, by: p.id, team: p.team }); broadcast(room, flagsMsg(room)); if (room.score[p.team] >= GAMES.ctf.caps) endRound(room, null, p.team); } }
      }
      break;
    }
    case 'chat': { if (now - (p.chatAt || 0) < 700) return; p.chatAt = now; const msg = clean(m.msg, 90); if (msg) broadcast(room, { t: 'chat', id: p.id, msg }); break; }
    case 'emote': { if (now - (p.emoAt || 0) < 400) return; p.emoAt = now; broadcast(room, { t: 'emote', id: p.id, e: clean(m.e, 12) }, p.id); break; }
    case 'look': { p.cls = CLASSES[m.cls] ? m.cls : p.cls; p.col = /^#[0-9a-fA-F]{6}$/.test(m.col || '') ? m.col : p.col; p.title = clean(m.title, 24); broadcast(room, { t: 'look', id: p.id, cls: p.cls, col: p.col, title: p.title }, p.id); break; }
  }
}
function dropFlag(room, p) {
  if (!room.flags) return; for (const f of ['r', 'b']) { const F = room.flags[f]; if (F.st === 'carried' && F.by === p.id) { F.st = 'dropped'; F.by = 0; F.t = Date.now(); F.x = p.x; F.y = p.y; broadcast(room, { t: 'flagev', ev: 'drop', f, by: p.id }); broadcast(room, flagsMsg(room));
    const tag = F.t; setTimeout(() => { if (!rooms.has(room.code) || !room.flags) return; const G = room.flags[f]; if (G.st === 'dropped' && G.t === tag) { const fb = FLAGBASE[room.map] || FLAGBASE[5]; G.st = 'base'; G.x = fb[f][0]; G.y = fb[f][1]; broadcast(room, { t: 'flagev', ev: 'return', f, by: 0 }); broadcast(room, flagsMsg(room)); } }, FLAG_RETURN_MS); } }
}
function kill(room, victim, killer, w) {
  victim.alive = false; victim.hp = 0; victim.d++; dropFlag(room, victim);
  if (killer && killer !== victim) killer.k++; else if (victim.lastBy && room.players.get(victim.lastBy)) { const k2 = room.players.get(victim.lastBy); k2.k++; killer = k2; }
  if (room.game === 'tdm' && killer && killer.team && killer !== victim) room.score[killer.team]++;
  broadcast(room, { t: 'kill', victim: victim.id, killer: killer ? killer.id : 0, w, k: killer ? killer.k : 0, d: victim.d, score: room.score });
  setTimeout(() => {
    if (!room.players.has(victim.id) || room.over) return;
    victim.hp = victim.maxhp; victim.alive = true; victim.lastBy = 0; victim.shieldUntil = 0;
    broadcast(room, { t: 'respawn', id: victim.id, spawn: Math.floor(Math.random() * 1000), team: victim.team });
  }, RESPAWN_MS);
  if (room.over) return;
  if (room.game === 'ffa' && killer && killer.k >= GAMES.ffa.frag) endRound(room, killer, null);
  if (room.game === 'tdm' && killer && killer.team && room.score[killer.team] >= GAMES.tdm.frag) endRound(room, null, killer.team);
}
function endRound(room, winner, team) {
  room.over = true;
  broadcast(room, { t: 'win', id: winner ? winner.id : 0, name: winner ? winner.name : (team === 'r' ? 'EQUIPO ROJO' : 'EQUIPO AZUL'), team: team || '', score: room.score, board: [...room.players.values()].map(publicInfo) });
  setTimeout(() => { // nueva ronda
    if (!rooms.has(room.code)) return; room.over = false; room.picks = {}; room.score = { r: 0, b: 0 }; if (room.game === 'ctf') resetFlags(room);
    for (const p of room.players.values()) { p.k = 0; p.d = 0; p.cap = 0; p.dmgDone = 0; p.hp = p.maxhp; p.alive = true; }
    broadcast(room, { t: 'round', players: [...room.players.values()].map(publicInfo), score: room.score, flags: room.flags });
  }, 10000);
}
function log(s) { console.log(new Date().toISOString().slice(11, 19), s); }

/* --------------------------- HTTP + WebSocket --------------------------- */
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': '*' };
const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.url === '/ping') { res.writeHead(200, { ...CORS, 'Content-Type': 'text/plain' }); return res.end('OK'); }
  let n = 0; for (const r of rooms.values()) n += r.players.size;
  res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ juego: 'PROTOVOID PvP', version: 5, salas: rooms.size, jugadores: n, publicas: [...rooms.values()].filter(r => r.pub).map(r => ({ codigo: r.code, modo: r.game, mapa: r.map, jugadores: r.players.size })) }));
});

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const p = { id: nextId++, sock, room: null, name: 'CAZADOR', rate: 0, rateT: 0, alive: false, hp: 0, k: 0, d: 0, seen: Date.now() };
  let buf = Buffer.alloc(0);
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 1 << 20) { sock.destroy(); return; }
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80; let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 65536) { sock.destroy(); return; }
      const mk = masked ? 4 : 0; if (buf.length < off + mk + len) return;
      let data = buf.slice(off + mk, off + mk + len);
      if (masked) { const m = buf.slice(off, off + 4); data = Buffer.from(data); for (let i = 0; i < data.length; i++) data[i] ^= m[i & 3]; }
      buf = buf.slice(off + mk + len); p.seen = Date.now();
      if (op === 0x8) { sock.end(); return; }                 // cerrar
      if (op === 0x9) { wsFrame(sock, 0xA, data); continue; }  // ping -> pong
      if (op === 0x1 && fin) handle(p, data.toString('utf8'));
    }
  });
  const bye = () => { if (p.gone) return; p.gone = true; leaveRoom(p); };
  sock.on('close', bye); sock.on('end', bye); sock.on('error', bye);
});
function wsFrame(sock, op, data) {
  const len = data.length; let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  try { sock.write(Buffer.concat([head, data])); } catch (e) { }
}
function wsSend(sock, str) { wsFrame(sock, 0x1, Buffer.from(str, 'utf8')); }

// latido: cierra conexiones muertas y mantiene vivas las que pasan por proxies
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) for (const p of r.players.values()) {
    if (now - p.seen > 45000) { try { p.sock.destroy(); } catch (e) { } continue; }
    wsFrame(p.sock, 0x9, Buffer.alloc(0));
  }
}, 20000);

server.listen(PORT, () => log('PROTOVOID PvP escuchando en el puerto ' + PORT));
