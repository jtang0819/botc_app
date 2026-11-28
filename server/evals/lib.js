'use strict';
// Shared helpers for black-box evals: spawn the real server, drive it with socket.io-client + http.
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');
const { TEAM_COMPOSITION } = require('../gameLogic');

const SERVER_JS = path.join(__dirname, '..', 'server.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

// Spawns `node server/server.js` with production env on a random port (never 3001).
async function startServer() {
  const port = await freePort();
  assert(port !== 3001, 'refusing port 3001');
  const env = { ...process.env, PORT: String(port), NODE_ENV: 'production', RECONNECT_GRACE_MS: '800' };
  delete env.ALLOWED_ORIGINS;
  const child = spawn(process.execPath, [SERVER_JS], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const srv = { port, child, out: '', err: '', exited: false, exitInfo: null, sockets: new Set() };
  child.stdout.on('data', (d) => { srv.out += d; });
  child.stderr.on('data', (d) => { srv.err += d; });
  child.on('exit', (code, sig) => { srv.exited = true; srv.exitInfo = `code=${code} signal=${sig}`; });
  const deadline = Date.now() + 10000;
  while (!/running on/.test(srv.out)) {
    if (srv.exited) throw new Error(`server exited at startup: ${srv.exitInfo} ${srv.err}`);
    if (Date.now() > deadline) throw new Error('server did not start in 10s');
    await sleep(25);
  }
  srv.url = `http://127.0.0.1:${port}`;
  srv.stop = async () => {
    for (const s of srv.sockets) { try { s.close(); } catch { /* ignore */ } }
    if (!srv.exited) {
      child.kill('SIGTERM');
      const t = Date.now();
      while (!srv.exited && Date.now() - t < 3000) await sleep(20);
      if (!srv.exited) child.kill('SIGKILL');
    }
  };
  return srv;
}

let ipCounter = 0;
// Unique fake client IP (server keys rate limits on the LAST X-Forwarded-For hop).
function uniqueIp() {
  ipCounter++;
  return `198.18.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
}

// Connect a socket.io client (websocket transport) with a given forged client IP.
function connect(srv, { ip = uniqueIp(), xff, headers = {}, transports = ['websocket'] } = {}) {
  return new Promise((resolve, reject) => {
    const sock = io(srv.url, {
      transports,
      forceNew: true,
      reconnection: false,
      extraHeaders: { 'X-Forwarded-For': xff || ip, ...headers },
    });
    sock.events = []; // {event, args, t}
    sock.ip = ip;
    sock.onAny((event, ...args) => sock.events.push({ event, args, t: Date.now() }));
    srv.sockets.add(sock);
    const to = setTimeout(() => reject(new Error('connect timeout')), 5000);
    sock.on('connect', () => { clearTimeout(to); resolve(sock); });
    sock.on('connect_error', (e) => { clearTimeout(to); reject(new Error('connect_error: ' + e.message)); });
  });
}

// Wait until sock has an event matching name (+ optional predicate) at index >= from.
async function waitEvent(sock, event, { pred = () => true, timeout = 3000, from = 0 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    for (let i = from; i < sock.events.length; i++) {
      const e = sock.events[i];
      if (e.event === event && pred(e.args[0], e)) return e.args[0];
    }
    if (Date.now() > end) throw new Error(`timeout waiting for '${event}' (got: ${sock.events.map((e) => e.event).join(',') || 'nothing'})`);
    await sleep(10);
  }
}

// Wait for the next 'error' event after the current end of the log.
async function emitExpectError(sock, event, payload, { match, timeout = 3000 } = {}) {
  const from = sock.events.length;
  sock.emit(event, payload);
  return waitEvent(sock, 'error', {
    from, timeout,
    pred: (m) => (match ? (match instanceof RegExp ? match.test(m) : String(m).includes(match)) : true),
  });
}

async function quiet(ms = 150) { await sleep(ms); }

// ---- Script construction (mirrors client StorytellerView.jsx) ----
function loadContempt() {
  const root = path.join(__dirname, '..', '..');
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'Contempt.json'), 'utf8'));
  const roles = JSON.parse(fs.readFileSync(path.join(root, 'client', 'src', 'roles.json'), 'utf8'));
  const formatName = (id) => id.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (s) => s.toUpperCase()).trim();
  const script = { scriptName: 'Custom Script', characters: [] };
  for (const item of raw) {
    if (item.id === '_meta') { script.scriptName = item.name || 'Custom Script'; continue; }
    const role = roles.find((r) => r.id === item.id);
    script.characters.push(role
      ? { id: item.id, name: item.name || role.name, team: item.team || role.team }
      : { id: item.id, name: item.name || formatName(item.id), team: item.team || 'Unknown' });
  }
  return script;
}

// Mirrors the client: scripts with no Travellers get all roles.json Travellers appended.
function withTravellers(script) {
  if (script.characters.some((c) => c.team === 'traveller')) return script;
  const roles = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'roles.json'), 'utf8'));
  const trav = roles.filter((r) => r.team === 'traveller').map((r) => ({ id: r.id, name: r.name, team: r.team }));
  return { ...script, characters: [...script.characters, ...trav].slice(0, 100) };
}

// ---- Game flow helpers ----
async function createRoom(srv, script, opts) {
  const st = await connect(srv, opts);
  st.emit('create_room', script);
  const { roomCode, token } = await waitEvent(st, 'room_created');
  st.token = token;
  return { st, roomCode, token };
}

// Reconnect as a brand-new socket and try to rejoin with a token.
// Resolves { sock, ok, data } where data is rejoin_success or rejoin_failed payload.
async function rejoin(srv, roomCode, token, opts) {
  const sock = await connect(srv, opts);
  sock.emit('rejoin', { roomCode, token });
  const from = 0;
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    for (let i = from; i < sock.events.length; i++) {
      const e = sock.events[i];
      if (e.event === 'rejoin_success') return { sock, ok: true, data: e.args[0] };
      if (e.event === 'rejoin_failed') return { sock, ok: false, data: e.args[0] };
    }
    await sleep(10);
  }
  throw new Error('no rejoin response');
}

async function joinRoom(srv, roomCode, name, opts) {
  const p = await connect(srv, opts);
  p.emit('join_room', { roomCode, playerName: name });
  const res = await waitEvent(p, 'join_success');
  p.token = res.token;
  p.joinIndex = p.events.findIndex((e) => e.event === 'join_success') + 1;
  return { p, res };
}

// Full game: n players, returns everything. All sockets share `ip` unless given otherwise.
async function playGame(srv, script, n, { start = true } = {}) {
  const ip = uniqueIp();
  const { st, roomCode } = await createRoom(srv, script, { ip });
  const players = [];
  for (let i = 0; i < n; i++) {
    const { p } = await joinRoom(srv, roomCode, `Player${i + 1}`, { ip });
    players.push(p);
  }
  let started = null;
  if (start) {
    st.emit('start_game', { roomCode });
    started = await waitEvent(st, 'game_started');
  }
  return { st, roomCode, players, started, ip };
}

function teamCounts(chars) {
  const c = { townsfolk: 0, outsider: 0, minion: 0, demon: 0, traveller: 0 };
  for (const ch of chars) c[ch.team] = (c[ch.team] || 0) + 1;
  return c;
}

function sameComposition(a, b) {
  return ['townsfolk', 'outsider', 'minion', 'demon', 'traveller'].every((t) => (a[t] || 0) === (b[t] || 0));
}

// Raw engine.io send (bypasses socket.io-client serialization limits).
function rawSend(sock, str) {
  sock.io.engine.send(str);
}

module.exports = {
  sleep, assert, startServer, connect, waitEvent, emitExpectError, quiet, loadContempt, withTravellers,
  createRoom, joinRoom, rejoin, playGame, teamCounts, sameComposition, rawSend, uniqueIp, TEAM_COMPOSITION,
};
