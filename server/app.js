const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const helmet = require('helmet');
const cors = require('cors');
const { Server } = require('socket.io');
const { RateLimiterMemory } = require('rate-limiter-flexible');
const { buildAssignments } = require('./gameLogic');

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 5;
const ROOM_CODE_RE = /^[A-Z2-9]{5}$/;
const VALID_TEAMS = new Set([
  'townsfolk', 'outsider', 'minion', 'demon', 'traveller', 'fabled', 'loric', 'Unknown',
]);
const ID_RE = /^[a-z0-9_-]+$/i;
// Control, format (zero-width / bidi), and line/paragraph separator characters.
const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const TOKEN_MAX_LEN = 64;
const REJOIN_FAILED = { reason: 'Could not rejoin. The room may have closed.' };

const DEFAULTS = {
  allowedOrigins: 'https://botc.tangwalksdogs.com,http://localhost:5173,http://localhost:3001',
  maxHttpBufferSize: 100 * 1024,
  maxRooms: 200,
  maxPlayers: 20,
  maxCharacters: 100,
  roomTtlMs: 6 * 60 * 60 * 1000,
  reconnectGraceMs: Number(process.env.RECONNECT_GRACE_MS) || 5 * 60 * 1000,
  sweepIntervalMs: 5 * 60 * 1000,
  publicDir: path.join(__dirname, 'public'),
  generateRoomCode: null,
  log: (...args) => console.log(...args),
  limits: {
    create: { points: 5, duration: 60 },
    // Generous: at an in-person game every phone usually shares ONE Wi-Fi/NAT IP.
    // 60 joins/min still makes guessing a 5-char code (32^5 = 33M) impractical.
    join: { points: 60, duration: 60 },
    global: { points: 300, duration: 10 },
  },
};

const LOOSE_PAYLOAD = new Set(['create_room', 'rejoin', 'leave_room']);

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function tokenMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function validToken(t) {
  return typeof t === 'string' && t.length >= 1 && t.length <= TOKEN_MAX_LEN;
}

// Lower-case, drop any zone id, and unwrap ::ffff:-mapped IPv4 to dotted form.
function normalizeAddr(addr) {
  const a = addr.trim().toLowerCase().split('%')[0];
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (dotted) return dotted[1];
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return a;
}

// True for loopback, private, and link-local peer addresses (IPv4, IPv6, and ::ffff:-mapped IPv4).
// Only such peers (our reverse proxy / docker bridge) may supply X-Forwarded-For.
function isTrustedProxyAddr(addr) {
  if (typeof addr !== 'string') return false;
  const a = normalizeAddr(addr);
  if (net.isIPv4(a)) {
    const [p, q] = a.split('.').map(Number);
    return p === 127 || p === 10 || (p === 172 && q >= 16 && q <= 31)
      || (p === 192 && q === 168) || (p === 169 && q === 254);
  }
  if (net.isIPv6(a)) {
    if (a === '::1') return true;
    const first = parseInt(a.split(':')[0], 16);
    if (Number.isNaN(first)) return false;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

const PROXY_HEADER_RE = /^(x-forwarded-.*|forwarded|x-real-ip|via|cf-.*)$/;

// True only for a request made directly from this machine (in Docker: from inside the container).
// Uses the socket's peer address, never req.ip, which follows X-Forwarded-For. Any proxy header
// means the request came from elsewhere through a local proxy, so it is refused as well.
function isDirectLoopback(req) {
  const peer = req.socket.remoteAddress;
  if (typeof peer !== 'string') return false;
  const a = normalizeAddr(peer);
  if (a !== '::1' && !(net.isIPv4(a) && a.startsWith('127.'))) return false;
  return !Object.keys(req.headers).some(h => PROXY_HEADER_RE.test(h));
}

// Behind Caddy the real client IP is the LAST X-Forwarded-For entry (earlier entries are
// client-forged). XFF is only honoured when the direct peer is loopback/private (our proxy).
function clientIp(handshake) {
  const peer = handshake.address;
  if (isTrustedProxyAddr(peer)) {
    const xff = handshake.headers && handshake.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) {
      const last = xff.split(',').pop().trim();
      if (last) return last;
    }
  }
  return peer || 'unknown';
}

// Map allowed web origins to the matching WebSocket origins for CSP connect-src.
function wsOriginsFor(origins) {
  const out = new Set();
  for (const o of origins) {
    try {
      const u = new URL(o);
      if (u.protocol === 'https:') out.add(`wss://${u.host}`);
      else if (u.protocol === 'http:') out.add(`ws://${u.host}`);
    } catch { /* ignore malformed */ }
  }
  return [...out];
}

function defaultGenerateRoomCode() {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
  }
  return code;
}

// Returns { script } or { error }
function validateScript(data) {
  if (!isPlainObject(data)) return { error: 'Invalid script.' };
  const { scriptName, characters } = data;
  let cleanName = 'Custom Script';
  if (scriptName !== undefined) {
    if (typeof scriptName !== 'string' || scriptName.length > 60) {
      return { error: 'Invalid script name.' };
    }
    cleanName = scriptName;
  }
  if (!Array.isArray(characters) || characters.length > 100) {
    return { error: 'Script must have at most 100 characters.' };
  }
  const clean = [];
  const seen = new Set();
  for (const c of characters) {
    if (!isPlainObject(c)) return { error: 'Invalid character in script.' };
    const { id, name, team } = c;
    if (typeof id !== 'string' || id.length === 0 || id.length > 50 || !ID_RE.test(id)) {
      return { error: 'Invalid character id.' };
    }
    if (seen.has(id)) return { error: 'Duplicate character in script.' };
    seen.add(id);
    if (typeof name !== 'string' || name.length > 60) return { error: 'Invalid character name.' };
    if (typeof team !== 'string' || !VALID_TEAMS.has(team)) return { error: 'Invalid character team.' };
    clean.push({ id, name, team });
  }
  return { script: { scriptName: cleanName, characters: clean } };
}

function validateName(name) {
  if (typeof name !== 'string') return { error: 'Invalid name.' };
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 20) return { error: 'Name must be 1-20 characters.' };
  if (CONTROL_RE.test(trimmed)) return { error: 'Invalid name.' };
  return { name: trimmed };
}

function createServer(options = {}) {
  const opts = {
    ...DEFAULTS,
    ...options,
    limits: {
      create: { ...DEFAULTS.limits.create, ...(options.limits && options.limits.create) },
      join: { ...DEFAULTS.limits.join, ...(options.limits && options.limits.join) },
      global: { ...DEFAULTS.limits.global, ...(options.limits && options.limits.global) },
    },
  };
  const log = opts.log;
  const generateRoomCode = opts.generateRoomCode || defaultGenerateRoomCode;

  const allowedOrigins = new Set(
    (options.allowedOrigins || process.env.ALLOWED_ORIGINS || DEFAULTS.allowedOrigins)
      .split(',').map(s => s.trim()).filter(Boolean)
  );

  const games = new Map(); // roomCode -> game

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", ...wsOriginsFor(allowedOrigins)],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  }));
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)),
    methods: ['GET', 'POST'],
  }));
  // Lets the deploy script wait for live games. Everyone but the container itself gets a 404.
  app.get('/internal/rooms', (req, res) => {
    if (!isDirectLoopback(req)) return res.status(404).end();
    res.json({ playing: countLiveGames() });
  });
  app.use(express.static(opts.publicDir));
  app.get('*', (req, res) => {
    res.sendFile(path.join(opts.publicDir, 'index.html'), (err) => {
      if (err && !res.headersSent) res.status(err.statusCode || 404).end();
    });
  });
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    log('HTTP error:', err && err.message);
    if (!res.headersSent) res.status(500).end();
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: opts.maxHttpBufferSize,
    cors: { origin: [...allowedOrigins], methods: ['GET', 'POST'] },
    allowRequest: (req, cb) => {
      const origin = req.headers.origin;
      if (!origin || allowedOrigins.has(origin)) return cb(null, true);
      // Same-origin (e.g. LAN IP access): Origin host matches Host header.
      try {
        if (new URL(origin).host === req.headers.host) return cb(null, true);
      } catch { /* fall through */ }
      return cb('Origin not allowed', false);
    },
  });

  const limiters = {
    create: new RateLimiterMemory(opts.limits.create),
    join: new RateLimiterMemory(opts.limits.join),
    global: new RateLimiterMemory(opts.limits.global),
  };

  let closing = false;

  function getIp(socket) {
    return clientIp(socket.handshake);
  }

  function emitTo(socketId, event, payload) {
    const s = io.sockets.sockets.get(socketId);
    if (s) s.emit(event, payload);
    return s;
  }

  function playersList(game) {
    return [...game.players.values()].map(p => ({ id: p.key, name: p.name, connected: p.connected }));
  }

  // Started games with at least one member (Storyteller or player) still connected.
  function countLiveGames() {
    let n = 0;
    for (const game of games.values()) {
      if (game.status !== 'playing') continue;
      if (game.storytellerConnected || [...game.players.values()].some(p => p.connected)) n++;
    }
    return n;
  }

  function notifyPlayers(game) {
    emitTo(game.storytellerId, 'players_updated', playersList(game));
  }

  function clearTimers(game) {
    if (game.storytellerTimer) { clearTimeout(game.storytellerTimer); game.storytellerTimer = null; }
    for (const p of game.players.values()) {
      if (p.timer) { clearTimeout(p.timer); p.timer = null; }
    }
  }

  // Remove a room, release its sockets. `reason` is sent to everyone except `exceptId`.
  function deleteRoom(roomCode, reason, exceptId) {
    const game = games.get(roomCode);
    if (!game) return;
    games.delete(roomCode);
    clearTimers(game);
    const ids = [game.storytellerId, ...game.players.keys()];
    for (const id of ids) {
      const s = io.sockets.sockets.get(id);
      // Skip sockets that already left this room (they may be in another one now).
      if (!s || s.data.room !== roomCode) continue;
      s.leave(roomCode);
      s.data.room = null;
      s.data.role = null;
      if (reason && id !== exceptId) s.emit('room_closed', { reason });
    }
  }

  function detachSocket(s, code, reason) {
    s.leave(code);
    s.data.room = null;
    s.data.role = null;
    if (reason) s.emit('room_closed', { reason });
  }

  function removePlayer(game, key) {
    const p = game.players.get(key);
    if (p && p.timer) clearTimeout(p.timer);
    game.players.delete(key);
  }

  function startPlayerGrace(game, code, p) {
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      try {
        p.timer = null;
        if (games.get(code) !== game || game.status !== 'waiting' || p.connected) return;
        for (const [key, v] of game.players) {
          if (v === p) { game.players.delete(key); break; }
        }
        notifyPlayers(game);
      } catch (e) { log('Grace timer error:', e && e.message); }
    }, opts.reconnectGraceMs);
    p.timer.unref();
  }

  function startStorytellerGrace(game, code) {
    if (game.storytellerTimer) clearTimeout(game.storytellerTimer);
    game.storytellerTimer = setTimeout(() => {
      try {
        game.storytellerTimer = null;
        if (games.get(code) !== game || game.status !== 'waiting' || game.storytellerConnected) return;
        deleteRoom(code, 'Room closed');
      } catch (e) { log('Grace timer error:', e && e.message); }
    }, opts.reconnectGraceMs);
    game.storytellerTimer.unref();
  }

  function sweep(now = Date.now()) {
    for (const [code, game] of [...games]) {
      if (now - game.createdAt >= opts.roomTtlMs) deleteRoom(code, 'Room expired');
    }
  }
  const sweepTimer = setInterval(() => {
    try { sweep(); } catch (e) { log('Sweep error:', e); }
  }, opts.sweepIntervalMs);
  sweepTimer.unref();

  function newRoomCode() {
    for (let i = 0; i < 20; i++) {
      const code = generateRoomCode();
      if (typeof code === 'string' && ROOM_CODE_RE.test(code) && !games.has(code)) return code;
    }
    return null;
  }

  io.on('connection', (socket) => {
    socket.data.room = null;
    socket.data.role = null;
    const ip = getIp(socket);

    // Global per-IP event limiter (also covers unknown events).
    socket.use(([event], next) => {
      limiters.global.consume(ip).then(() => next()).catch(() => {
        socket.emit('error', 'Too many requests. Slow down.');
      });
    });

    // Wrap each handler: validate payload shape + never let an exception escape.
    const on = (event, limiterName, fn) => {
      socket.on(event, async (payload) => {
        try {
          if (limiterName) {
            try {
              await limiters[limiterName].consume(ip);
            } catch {
              return socket.emit('error', 'Too many requests. Try again later.');
            }
          }
          if (!isPlainObject(payload) && !LOOSE_PAYLOAD.has(event)) {
            return socket.emit('error', 'Invalid request.');
          }
          fn(payload);
        } catch (e) {
          log(`Handler error (${event}):`, e && e.message);
          try { socket.emit('error', 'Server error.'); } catch { /* ignore */ }
        }
      });
    };

    on('create_room', 'create', (scriptData) => {
      if (socket.data.role === 'player') return socket.emit('error', 'Already in a room.');
      const { script, error } = validateScript(scriptData);
      if (error) return socket.emit('error', error);

      // One active room per storyteller: replace any previous room.
      if (socket.data.role === 'storyteller' && socket.data.room) {
        deleteRoom(socket.data.room, 'Room closed', socket.id);
      }
      if (games.size >= opts.maxRooms) return socket.emit('error', 'Server is busy');
      const roomCode = newRoomCode();
      if (!roomCode) return socket.emit('error', 'Server is busy');

      const token = newToken();
      games.set(roomCode, {
        storytellerId: socket.id,
        storytellerToken: token,
        storytellerConnected: true,
        storytellerTimer: null,
        assignments: null,
        script,
        players: new Map(),
        nextKey: 1,
        status: 'waiting',
        createdAt: Date.now(),
      });
      socket.data.room = roomCode;
      socket.data.role = 'storyteller';
      socket.join(roomCode);
      socket.emit('room_created', { roomCode, token });
    });

    on('join_room', 'join', ({ roomCode, playerName }) => {
      if (socket.data.room) return socket.emit('error', 'Already in a room.');
      if (typeof roomCode !== 'string') return socket.emit('error', 'Room not found or game already started.');
      const code = roomCode.trim().toUpperCase();
      const game = ROOM_CODE_RE.test(code) ? games.get(code) : undefined;
      if (!game || game.status !== 'waiting') {
        return socket.emit('error', 'Room not found or game already started.');
      }
      const { name, error } = validateName(playerName);
      if (error) return socket.emit('error', error);
      if (game.players.size >= opts.maxPlayers) return socket.emit('error', 'Room is full.');
      const lower = name.toLowerCase();
      for (const p of game.players.values()) {
        if (p.name.toLowerCase() === lower) return socket.emit('error', 'That name is already taken.');
      }

      const token = newToken();
      game.players.set(socket.id, {
        key: `p${game.nextKey++}`, name, character: null, token, connected: true, timer: null,
      });
      socket.data.room = code;
      socket.data.role = 'player';
      socket.join(code);
      notifyPlayers(game);
      socket.emit('join_success', { roomCode: code, script: game.script, token });
    });

    on('start_game', null, ({ roomCode }) => {
      if (typeof roomCode !== 'string') return socket.emit('error', 'Invalid request.');
      const code = roomCode.trim().toUpperCase();
      const game = games.get(code);
      if (!game || game.storytellerId !== socket.id) {
        return socket.emit('error', 'Only the storyteller can start the game.');
      }
      if (game.status !== 'waiting') return socket.emit('error', 'Game already started.');

      const playerIds = [...game.players.keys()];
      const { assignments, error } = buildAssignments(playerIds, game.script.characters);
      if (error) return socket.emit('error', error);

      game.status = 'playing';
      clearTimers(game);
      const list = assignments.map(({ playerId, character }) => {
        const p = game.players.get(playerId);
        p.character = character;
        emitTo(playerId, 'receive_character', { character });
        return { playerName: p.name, character };
      });
      game.assignments = list;
      socket.emit('game_started', { assignments: list });
    });

    on('rejoin', 'join', (payload) => {
      const fail = () => socket.emit('rejoin_failed', REJOIN_FAILED);
      if (socket.data.room || !isPlainObject(payload)) return fail();
      const { roomCode, token } = payload;
      if (typeof roomCode !== 'string' || !validToken(token)) return fail();
      const code = roomCode.trim().toUpperCase();
      const game = ROOM_CODE_RE.test(code) ? games.get(code) : undefined;
      if (!game) return fail();

      // Check every token (no early exit) so timing does not reveal which seat matched.
      const isST = tokenMatches(token, game.storytellerToken);
      let seatKey = null;
      let seat = null;
      for (const [key, p] of game.players) {
        if (tokenMatches(token, p.token)) { seatKey = key; seat = p; }
      }
      if (!isST && !seat) return fail();

      if (isST) {
        const old = io.sockets.sockets.get(game.storytellerId);
        if (old && old.id !== socket.id && game.storytellerConnected && old.data.room === code) {
          detachSocket(old, code, 'Opened on another device.');
        }
        if (game.storytellerTimer) { clearTimeout(game.storytellerTimer); game.storytellerTimer = null; }
        game.storytellerId = socket.id;
        game.storytellerConnected = true;
        socket.data.room = code;
        socket.data.role = 'storyteller';
        socket.join(code);
        return socket.emit('rejoin_success', {
          role: 'storyteller', roomCode: code, players: playersList(game), assignments: game.assignments,
        });
      }

      const old = io.sockets.sockets.get(seatKey);
      if (old && old.id !== socket.id && seat.connected && old.data.room === code) {
        detachSocket(old, code, 'Opened on another device.');
      }
      if (seat.timer) { clearTimeout(seat.timer); seat.timer = null; }
      // Re-key to the new socket id, preserving list order.
      const rebuilt = new Map();
      for (const [key, p] of game.players) rebuilt.set(p === seat ? socket.id : key, p);
      game.players = rebuilt;
      seat.connected = true;
      socket.data.room = code;
      socket.data.role = 'player';
      socket.join(code);
      notifyPlayers(game);
      socket.emit('rejoin_success', {
        role: 'player', roomCode: code, script: game.script, character: seat.character || null,
      });
    });

    on('leave_room', null, () => {
      const code = socket.data.room;
      const game = code && games.get(code);
      if (game) {
        if (socket.data.role === 'storyteller' && game.storytellerId === socket.id) {
          deleteRoom(code, 'Room closed', socket.id);
        } else if (socket.data.role === 'player') {
          const p = game.players.get(socket.id);
          if (p) {
            if (game.status === 'waiting') {
              removePlayer(game, socket.id);
            } else {
              p.connected = false;
            }
            notifyPlayers(game);
          }
        }
      }
      if (code) socket.leave(code);
      socket.data.room = null;
      socket.data.role = null;
      socket.emit('left_room', {});
    });

    socket.on('disconnect', () => {
      try {
        if (closing) return;
        const code = socket.data.room;
        const game = code && games.get(code);
        if (!game) return;
        if (socket.data.role === 'storyteller') {
          if (game.storytellerId !== socket.id) return;
          game.storytellerConnected = false;
          if (game.status === 'waiting') startStorytellerGrace(game, code);
        } else {
          const p = game.players.get(socket.id);
          if (!p) return;
          p.connected = false;
          if (game.status === 'waiting') startPlayerGrace(game, code, p);
          notifyPlayers(game);
        }
      } catch (e) {
        log('Disconnect error:', e && e.message);
      }
    });
  });

  function pendingTimers() {
    let n = 0;
    for (const game of games.values()) {
      if (game.storytellerTimer) n++;
      for (const p of game.players.values()) if (p.timer) n++;
    }
    return n;
  }

  function close() {
    closing = true;
    clearInterval(sweepTimer);
    for (const game of games.values()) clearTimers(game);
    return new Promise((resolve) => {
      io.close(() => resolve());
      // io.close errors silently if http server was never listening; still resolve.
      setImmediate(() => { if (!server.listening) resolve(); });
    });
  }

  return { app, server, io, games, close, sweep, pendingTimers };
}

module.exports = {
  createServer, validateScript, validateName, isPlainObject, isTrustedProxyAddr, clientIp, ROOM_CODE_RE,
};
