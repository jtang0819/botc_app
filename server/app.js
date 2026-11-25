const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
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
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const DEFAULTS = {
  allowedOrigins: 'https://botc.tangwalksdogs.com,http://localhost:5173,http://localhost:3001',
  maxHttpBufferSize: 100 * 1024,
  maxRooms: 200,
  maxPlayers: 20,
  maxCharacters: 100,
  roomTtlMs: 6 * 60 * 60 * 1000,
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

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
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
  for (const c of characters) {
    if (!isPlainObject(c)) return { error: 'Invalid character in script.' };
    const { id, name, team } = c;
    if (typeof id !== 'string' || id.length === 0 || id.length > 50 || !ID_RE.test(id)) {
      return { error: 'Invalid character id.' };
    }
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
        connectSrc: ["'self'", 'ws:', 'wss:'],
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

  const games = new Map(); // roomCode -> game

  // Caddy (the only entry point once port 3001 is bound to localhost) appends the
  // real client IP as the LAST X-Forwarded-For entry. Earlier entries come from
  // the client and can be forged, so they are never used as the rate-limit key.
  function getIp(socket) {
    const xff = socket.handshake.headers && socket.handshake.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) {
      const last = xff.split(',').pop().trim();
      if (last) return last;
    }
    return socket.handshake.address || 'unknown';
  }

  function emitTo(socketId, event, payload) {
    const s = io.sockets.sockets.get(socketId);
    if (s) s.emit(event, payload);
    return s;
  }

  function playersList(game) {
    return [...game.players.values()].map(p => ({ id: p.key, name: p.name }));
  }

  // Remove a room, release its sockets. `reason` is sent to everyone except `exceptId`.
  function deleteRoom(roomCode, reason, exceptId) {
    const game = games.get(roomCode);
    if (!game) return;
    games.delete(roomCode);
    const ids = [game.storytellerId, ...game.players.keys()];
    for (const id of ids) {
      const s = io.sockets.sockets.get(id);
      if (!s) continue;
      s.leave(roomCode);
      s.data.room = null;
      s.data.role = null;
      if (reason && id !== exceptId) s.emit('error', reason);
    }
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
          if (!isPlainObject(payload) && event !== 'create_room') {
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

      games.set(roomCode, {
        storytellerId: socket.id,
        script,
        players: new Map(),
        nextKey: 1,
        status: 'waiting',
        createdAt: Date.now(),
      });
      socket.data.room = roomCode;
      socket.data.role = 'storyteller';
      socket.join(roomCode);
      socket.emit('room_created', { roomCode });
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

      game.players.set(socket.id, { key: `p${game.nextKey++}`, name, character: null });
      socket.data.room = code;
      socket.data.role = 'player';
      socket.join(code);
      emitTo(game.storytellerId, 'players_updated', playersList(game));
      socket.emit('join_success', { roomCode: code, script: game.script });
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
      const list = assignments.map(({ playerId, character }) => {
        const p = game.players.get(playerId);
        p.character = character;
        emitTo(playerId, 'receive_character', { character });
        return { playerName: p.name, character };
      });
      socket.emit('game_started', { assignments: list });
    });

    socket.on('disconnect', () => {
      try {
        const code = socket.data.room;
        const game = code && games.get(code);
        if (!game) return;
        if (socket.data.role === 'storyteller') {
          if (game.status === 'waiting') deleteRoom(code, 'Room closed', socket.id);
        } else if (game.status === 'waiting') {
          game.players.delete(socket.id);
          emitTo(game.storytellerId, 'players_updated', playersList(game));
        }
      } catch (e) {
        log('Disconnect error:', e && e.message);
      }
    });
  });

  function close() {
    clearInterval(sweepTimer);
    return new Promise((resolve) => {
      io.close(() => resolve());
      // io.close errors silently if http server was never listening; still resolve.
      setImmediate(() => { if (!server.listening) resolve(); });
    });
  }

  return { app, server, io, games, close, sweep };
}

module.exports = { createServer, validateScript, validateName, isPlainObject, ROOM_CODE_RE };
