/**
 * Integration tests: real createServer() factory on random ports, real
 * socket.io-client connections.
 */
const http = require('http');
const { io: ioc } = require('socket.io-client');
const { createServer, ROOM_CODE_RE } = require('../app');

const rolesData = require('../../client/src/roles.json');
const contemptRaw = require('../../Contempt.json');
const contemptScript = {
  scriptName: 'Contempt',
  characters: contemptRaw
    .filter(item => item.id !== '_meta')
    .map(item => {
      const role = rolesData.find(r => r.id === item.id);
      return role ? { id: role.id, name: role.name, team: role.team } : null;
    })
    .filter(Boolean),
};

const BIG_LIMITS = {
  create: { points: 1000, duration: 60 },
  join: { points: 1000, duration: 60 },
  global: { points: 100000, duration: 10 },
};

let ctx;
let clients;

async function start(options = {}) {
  const inst = createServer({ limits: BIG_LIMITS, log: () => {}, ...options });
  await new Promise(r => inst.server.listen(0, '127.0.0.1', r));
  inst.url = `http://127.0.0.1:${inst.server.address().port}`;
  ctx = inst;
  return inst;
}

function connect(extra = {}) {
  const c = ioc(ctx.url, { transports: ['websocket'], forceNew: true, reconnection: false, ...extra });
  c.errors = [];
  c.on('error', m => c.errors.push(m));
  clients.push(c);
  return new Promise((resolve, reject) => {
    c.on('connect', () => resolve(c));
    c.on('connect_error', reject);
  });
}

const once = (c, ev, ms = 2000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), ms);
  c.once(ev, (d) => { clearTimeout(t); resolve(d); });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function createRoom(script = contemptScript, st) {
  st = st || await connect();
  const p = once(st, 'room_created');
  st.emit('create_room', script);
  const { roomCode } = await p;
  return { st, roomCode };
}

// Emit and wait for 'error' (returns message)
async function expectError(c, emitFn) {
  const p = once(c, 'error');
  emitFn();
  return p;
}

async function joinPlayer(roomCode, name) {
  const p = await connect();
  const ok = once(p, 'join_success');
  p.emit('join_room', { roomCode, playerName: name });
  await ok;
  return p;
}

beforeEach(() => { clients = []; });
afterEach(async () => {
  clients.forEach(c => c.close());
  if (ctx) await ctx.close();
  ctx = null;
});

describe('Room creation and codes', () => {
  test('room code is 5 chars from the unambiguous alphabet', async () => {
    await start();
    for (let i = 0; i < 10; i++) {
      const { roomCode } = await createRoom();
      expect(roomCode).toMatch(ROOM_CODE_RE);
      expect(roomCode).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    }
  });

  test('games is a Map and prototype-ish codes do not resolve', async () => {
    await start();
    expect(ctx.games).toBeInstanceOf(Map);
    const p = await connect();
    const msg = await expectError(p, () => p.emit('join_room', { roomCode: '__proto__', playerName: 'A' }));
    expect(msg).toMatch(/not found/i);
  });

  test('collision is regenerated', async () => {
    const codes = ['AAAAA', 'AAAAA', 'AAAAA', 'BBBBB'];
    await start({ generateRoomCode: () => codes.shift() });
    const a = await createRoom();
    const b = await createRoom();
    expect(a.roomCode).toBe('AAAAA');
    expect(b.roomCode).toBe('BBBBB');
  });

  test('persistent collision yields Server is busy', async () => {
    await start({ generateRoomCode: () => 'AAAAA' });
    await createRoom();
    const st2 = await connect();
    const msg = await expectError(st2, () => st2.emit('create_room', contemptScript));
    expect(msg).toBe('Server is busy');
  });

  test('room cap', async () => {
    await start({ maxRooms: 2 });
    await createRoom();
    await createRoom();
    const st = await connect();
    const msg = await expectError(st, () => st.emit('create_room', contemptScript));
    expect(msg).toBe('Server is busy');
    expect(ctx.games.size).toBe(2);
  });

  test('one room per storyteller: new room replaces old', async () => {
    await start();
    const { st, roomCode: first } = await createRoom();
    const player = await joinPlayer(first, 'Alice');
    const closed = once(player, 'room_closed');
    const { roomCode: second } = await createRoom(contemptScript, st);
    expect(await closed).toEqual({ reason: 'Room closed' });
    expect(ctx.games.has(first)).toBe(false);
    expect(ctx.games.has(second)).toBe(true);
    expect(ctx.games.size).toBe(1);
    // player is free to join the new room
    const ok = once(player, 'join_success');
    player.emit('join_room', { roomCode: second, playerName: 'Alice' });
    await ok;
  });
});

describe('Script validation', () => {
  const bad = {
    'not an object': 'hi',
    'array': [],
    'null': null,
    'no characters': { scriptName: 'x' },
    'characters not array': { characters: 'x' },
    'too many characters': { characters: Array.from({ length: 101 }, (_, i) => ({ id: `c${i}`, name: 'n', team: 'townsfolk' })) },
    'bad id chars': { characters: [{ id: 'a b!', name: 'n', team: 'townsfolk' }] },
    'id too long': { characters: [{ id: 'a'.repeat(51), name: 'n', team: 'townsfolk' }] },
    'name too long': { characters: [{ id: 'a', name: 'n'.repeat(61), team: 'townsfolk' }] },
    'bad team': { characters: [{ id: 'a', name: 'n', team: 'wizard' }] },
    'scriptName too long': { scriptName: 'x'.repeat(61), characters: [] },
    'scriptName non-string': { scriptName: 5, characters: [] },
    'character non-object': { characters: ['x'] },
  };
  test.each(Object.entries(bad))('rejects %s', async (_label, payload) => {
    await start();
    const st = await connect();
    const msg = await expectError(st, () => st.emit('create_room', payload));
    expect(typeof msg).toBe('string');
    expect(ctx.games.size).toBe(0);
  });

  test('accepts and strips extra fields; 100 chars ok; Unknown team ok', async () => {
    await start();
    const characters = Array.from({ length: 100 }, (_, i) => ({
      id: `c${i}`, name: 'N', team: i === 0 ? 'Unknown' : 'townsfolk', evil: '<script>', ability: 'x',
    }));
    const { roomCode } = await createRoom({ scriptName: 'S', characters, extra: 1 });
    const game = ctx.games.get(roomCode);
    expect(Object.keys(game.script).sort()).toEqual(['characters', 'scriptName']);
    expect(Object.keys(game.script.characters[0]).sort()).toEqual(['id', 'name', 'team']);
    expect(game.script.characters).toHaveLength(100);
  });
});

describe('Joining', () => {
  test('join_success, storyteller sees [{id,name,connected}] without socket ids', async () => {
    await start();
    const { st, roomCode } = await createRoom();
    const upd = once(st, 'players_updated');
    const p = await connect();
    const ok = once(p, 'join_success');
    p.emit('join_room', { roomCode, playerName: '  Alice ' });
    const joined = await ok;
    expect(joined.roomCode).toBe(roomCode);
    expect(joined.script.characters.length).toBe(contemptScript.characters.length);
    const list = await upd;
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('Alice');
    expect(Object.keys(list[0]).sort()).toEqual(['connected', 'id', 'name']);
    expect(list[0].connected).toBe(true);
    expect(typeof joined.token).toBe('string');
    expect(list[0].id).not.toBe(p.id);
  });

  test('lowercase room code is accepted', async () => {
    await start();
    const { roomCode } = await createRoom();
    await joinPlayer(roomCode.toLowerCase(), 'Al');
  });

  test.each([
    ['empty', ''], ['whitespace', '   '], ['too long', 'x'.repeat(21)],
    ['number', 5], ['null', null], ['control char', 'a\nb'],
  ])('rejects name: %s', async (_l, name) => {
    await start();
    const { roomCode } = await createRoom();
    const p = await connect();
    await expectError(p, () => p.emit('join_room', { roomCode, playerName: name }));
    expect([...ctx.games.get(roomCode).players]).toHaveLength(0);
  });

  test('20-char name ok; duplicates rejected case-insensitively', async () => {
    await start();
    const { roomCode } = await createRoom();
    await joinPlayer(roomCode, 'x'.repeat(20));
    await joinPlayer(roomCode, 'Alice');
    const p = await connect();
    const msg = await expectError(p, () => p.emit('join_room', { roomCode, playerName: ' aLiCe ' }));
    expect(msg).toMatch(/taken/i);
  });

  test('player cap of 20', async () => {
    await start();
    const { roomCode } = await createRoom();
    for (let i = 0; i < 20; i++) await joinPlayer(roomCode, `P${i}`);
    const p = await connect();
    const msg = await expectError(p, () => p.emit('join_room', { roomCode, playerName: 'Extra' }));
    expect(msg).toMatch(/full/i);
    expect(ctx.games.get(roomCode).players.size).toBe(20);
  });

  test('a socket may only be in one room', async () => {
    await start();
    const a = await createRoom();
    const b = await createRoom();
    const p = await joinPlayer(a.roomCode, 'Alice');
    const msg = await expectError(p, () => p.emit('join_room', { roomCode: b.roomCode, playerName: 'Alice' }));
    expect(msg).toMatch(/already/i);
    expect(ctx.games.get(b.roomCode).players.size).toBe(0);
    // storyteller can't join as player either
    const msg2 = await expectError(a.st, () => a.st.emit('join_room', { roomCode: b.roomCode, playerName: 'ST' }));
    expect(msg2).toMatch(/already/i);
  });

  test('nonexistent room errors', async () => {
    await start();
    const p = await connect();
    const msg = await expectError(p, () => p.emit('join_room', { roomCode: 'ZZZZZ', playerName: 'Ghost' }));
    expect(msg).toMatch(/not found/i);
  });
});

describe('Game start', () => {
  test('20 players can join and start; exactly 5 travellers', async () => {
    await start();
    const travellers = rolesData.filter(r => r.team === 'traveller').map(r => ({ id: r.id, name: r.name, team: r.team }));
    const script = { ...contemptScript, characters: [...contemptScript.characters, ...travellers] };
    const { st, roomCode } = await createRoom(script);
    const players = [];
    for (let i = 0; i < 20; i++) players.push(await joinPlayer(roomCode, `Player${i}`));
    const chars = players.map(p => once(p, 'receive_character'));
    const started = once(st, 'game_started');
    st.emit('start_game', { roomCode });
    const { assignments } = await started;
    const received = await Promise.all(chars);
    expect(assignments).toHaveLength(20);
    expect(received).toHaveLength(20);
    expect(new Set(received.map(r => r.character.id)).size).toBe(20);
    expect(received.filter(r => r.character.team === 'traveller')).toHaveLength(5);
  });

  async function fullGame(n = 7) {
    const { st, roomCode } = await createRoom();
    const players = [];
    for (let i = 0; i < n; i++) players.push(await joinPlayer(roomCode, `Player${i}`));
    const chars = players.map(p => once(p, 'receive_character'));
    const started = once(st, 'game_started');
    st.emit('start_game', { roomCode });
    return { st, roomCode, players, assignments: (await started).assignments, received: await Promise.all(chars) };
  }

  test('assigns roles; each player gets only own role; no duplicates', async () => {
    await start();
    const { assignments, received, players } = await fullGame(7);
    expect(assignments).toHaveLength(7);
    const ids = received.map(r => r.character.id);
    expect(new Set(ids).size).toBe(7);
    assignments.forEach(a => expect(Object.keys(a).sort()).toEqual(['character', 'playerName']));
    // players never see game_started / others' assignments
    let leaked = false;
    players.forEach(p => p.on('game_started', () => { leaked = true; }));
    await sleep(100);
    expect(leaked).toBe(false);
    // storyteller list matches
    received.forEach((r, i) => {
      const a = assignments.find(x => x.playerName === `Player${i}`);
      expect(a.character.id).toBe(r.character.id);
    });
  });

  test('start_game works only once', async () => {
    await start();
    const { st, roomCode, players } = await fullGame(7);
    const got = [];
    players.forEach(p => p.on('receive_character', () => got.push(1)));
    const msg = await expectError(st, () => st.emit('start_game', { roomCode }));
    expect(msg).toMatch(/already/i);
    await sleep(100);
    expect(got).toHaveLength(0);
  });

  test('non-storyteller cannot start', async () => {
    await start();
    const { roomCode } = await createRoom();
    const players = [];
    for (let i = 0; i < 7; i++) players.push(await joinPlayer(roomCode, `P${i}`));
    const msg = await expectError(players[0], () => players[0].emit('start_game', { roomCode }));
    expect(msg).toMatch(/storyteller/i);
    expect(ctx.games.get(roomCode).status).toBe('waiting');
  });

  test('too few players errors and stays waiting', async () => {
    await start();
    const { st, roomCode } = await createRoom();
    await joinPlayer(roomCode, 'A');
    const msg = await expectError(st, () => st.emit('start_game', { roomCode }));
    expect(msg).toMatch(/5-20/);
    expect(ctx.games.get(roomCode).status).toBe('waiting');
  });

  test('cannot join after start', async () => {
    await start();
    const { roomCode } = await fullGame(7);
    const p = await connect();
    const msg = await expectError(p, () => p.emit('join_room', { roomCode, playerName: 'Late' }));
    expect(msg).toMatch(/not found|already started/i);
  });
});

describe('Malformed payloads', () => {
  const garbage = [undefined, null, 'str', 42, [], [1, 2], true, {}, { roomCode: {} }, { roomCode: ['A'], playerName: {} },
    { roomCode: 'x'.repeat(50000), playerName: 'y'.repeat(50000) }, { __proto__: null, a: 1 }];

  test.each(['create_room', 'join_room', 'start_game'])('%s survives garbage', async (event) => {
    await start();
    const c = await connect();
    for (const g of garbage) c.emit(event, g);
    c.emit(event); // no args at all
    c.emit(event, () => {}); // ack function only
    await sleep(300);
    expect(c.connected).toBe(true);
    // server still serves valid requests
    const { roomCode } = await createRoom();
    await joinPlayer(roomCode, 'Alice');
    expect(ctx.games.size).toBeGreaterThanOrEqual(1);
  });

  test('unknown events are harmless', async () => {
    await start();
    const c = await connect();
    c.emit('constructor', { a: 1 });
    c.emit('__proto__', 1);
    await sleep(100);
    const { roomCode } = await createRoom();
    expect(roomCode).toMatch(ROOM_CODE_RE);
  });

  test('payload over 100KB drops that connection, server survives', async () => {
    await start();
    const c = await connect();
    const closed = new Promise(r => c.on('disconnect', r));
    c.emit('create_room', { scriptName: 'x'.repeat(300 * 1024), characters: [] });
    await closed;
    const { roomCode } = await createRoom();
    expect(roomCode).toMatch(ROOM_CODE_RE);
  });

  test('HTTP still served after garbage', async () => {
    await start();
    const c = await connect();
    c.emit('join_room', null);
    const res = await fetch(`${ctx.url}/`);
    expect([200, 404]).toContain(res.status);
  });
});

describe('Rate limiting', () => {
  test('create_room limited per IP', async () => {
    await start({ limits: { create: { points: 3, duration: 60 } } });
    const st = await connect();
    let limited = 0;
    st.on('error', m => { if (/too many/i.test(m)) limited++; });
    for (let i = 0; i < 6; i++) st.emit('create_room', contemptScript);
    await sleep(300);
    expect(limited).toBe(3);
  });

  test('failed joins count, and limit is per IP across sockets', async () => {
    await start({ limits: { join: { points: 4, duration: 60 } } });
    const a = await connect();
    const b = await connect();
    const errs = [];
    a.on('error', m => errs.push(m));
    b.on('error', m => errs.push(m));
    for (let i = 0; i < 3; i++) a.emit('join_room', { roomCode: 'ZZZZZ', playerName: 'x' });
    await sleep(100);
    for (let i = 0; i < 3; i++) b.emit('join_room', { roomCode: 'ZZZZZ', playerName: 'x' });
    await sleep(300);
    expect(errs.filter(m => /too many/i.test(m)).length).toBe(2);
  });

  test('X-Forwarded-For last hop (added by the proxy) is used as the key; forged earlier hops are ignored', async () => {
    await start({ limits: { create: { points: 1, duration: 60 } } });
    const a = await connect({ extraHeaders: { 'x-forwarded-for': '9.9.9.9, 1.1.1.1' } });
    const b = await connect({ extraHeaders: { 'x-forwarded-for': '2.2.2.2' } });
    const ra = once(a, 'room_created');
    a.emit('create_room', contemptScript);
    await ra;
    const rb = once(b, 'room_created');
    b.emit('create_room', contemptScript);
    await rb;
    // Same real IP, different forged prefix: still rate limited.
    const a2 = await connect({ extraHeaders: { 'x-forwarded-for': '8.8.8.8, 1.1.1.1' } });
    const msg = await expectError(a2, () => a2.emit('create_room', contemptScript));
    expect(msg).toMatch(/too many/i);
  });

  test('global event limiter', async () => {
    await start({ limits: { global: { points: 5, duration: 10 } } });
    const c = await connect();
    let limited = 0;
    c.on('error', m => { if (/too many/i.test(m)) limited++; });
    for (let i = 0; i < 10; i++) c.emit('whatever', {});
    await sleep(300);
    expect(limited).toBe(5);
  });
});

describe('Disconnect cleanup and TTL', () => {
  test('player leaving while waiting is removed after grace and storyteller updated', async () => {
    await start({ reconnectGraceMs: 150 });
    const { st, roomCode } = await createRoom();
    await joinPlayer(roomCode, 'Alice');
    const bob = await joinPlayer(roomCode, 'Bob');
    const upd = once(st, 'players_updated');
    bob.close();
    const flagged = await upd;
    expect(flagged.find(p => p.name === 'Bob').connected).toBe(false);
    const list = await new Promise(r => st.on('players_updated', l => { if (l.length === 1) r(l); }));
    expect(list.map(p => p.name)).toEqual(['Alice']);
    expect(ctx.games.get(roomCode).players.size).toBe(1);
  });

  test('storyteller leaving while waiting deletes room after grace and notifies players', async () => {
    await start({ reconnectGraceMs: 150 });
    const { st, roomCode } = await createRoom();
    const p = await joinPlayer(roomCode, 'Alice');
    const err = once(p, 'room_closed');
    st.close();
    await sleep(50);
    expect(ctx.games.has(roomCode)).toBe(true);
    expect(await err).toEqual({ reason: 'Room closed' });
    expect(ctx.games.has(roomCode)).toBe(false);
    // freed player can join elsewhere
    const other = await createRoom();
    const ok = once(p, 'join_success');
    p.emit('join_room', { roomCode: other.roomCode, playerName: 'Alice' });
    await ok;
  });

  test('room persists when storyteller leaves mid-game (until TTL)', async () => {
    await start();
    const { st, roomCode } = await createRoom();
    for (let i = 0; i < 7; i++) await joinPlayer(roomCode, `P${i}`);
    const started = once(st, 'game_started');
    st.emit('start_game', { roomCode });
    await started;
    st.close();
    await sleep(100);
    expect(ctx.games.has(roomCode)).toBe(true);
  });

  test('TTL sweep deletes old rooms (interval timer)', async () => {
    await start({ roomTtlMs: 150, sweepIntervalMs: 50 });
    const { roomCode, st } = await createRoom();
    const exp = once(st, 'room_closed');
    await sleep(400);
    expect(ctx.games.has(roomCode)).toBe(false);
    expect(await exp).toEqual({ reason: 'Room expired' });
  });

  test('manual sweep respects age', async () => {
    await start({ roomTtlMs: 1000, sweepIntervalMs: 100000 });
    const { roomCode } = await createRoom();
    ctx.sweep(Date.now());
    expect(ctx.games.has(roomCode)).toBe(true);
    ctx.sweep(Date.now() + 2000);
    expect(ctx.games.has(roomCode)).toBe(false);
  });

  test('close() stops the sweep timer and server', async () => {
    const inst = await start();
    await inst.close();
    expect(inst.server.listening).toBe(false);
    ctx = null;
  });
});

describe('HTTP security', () => {
  test('helmet headers present, x-powered-by absent', async () => {
    await start();
    const res = await fetch(`${ctx.url}/`);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = res.headers.get('content-security-policy');
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toMatch(/connect-src 'self' /);
    expect(csp).not.toMatch(/connect-src[^;]*\bwss?:(?=[\s;]|$)/);
    expect(csp).toMatch(/wss:\/\/botc\.tangwalksdogs\.com/);
    expect(csp).toMatch(/ws:\/\/localhost:5173/);
    expect(csp).not.toMatch(/upgrade-insecure-requests/);
    expect(res.headers.get('x-frame-options')).toBeTruthy();
  });

  test('CORS: disallowed origin gets no ACAO header; allowed origin does', async () => {
    await start();
    const bad = await fetch(`${ctx.url}/`, { headers: { Origin: 'https://evil.example' } });
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
    const good = await fetch(`${ctx.url}/`, { headers: { Origin: 'https://botc.tangwalksdogs.com' } });
    expect(good.headers.get('access-control-allow-origin')).toBe('https://botc.tangwalksdogs.com');
  });

  test('socket handshake from disallowed origin is refused', async () => {
    await start();
    const c = ioc(ctx.url, {
      transports: ['websocket'], forceNew: true, reconnection: false,
      extraHeaders: { Origin: 'https://evil.example' },
    });
    clients.push(c);
    const err = await new Promise(r => c.on('connect_error', r));
    expect(err).toBeTruthy();
    expect(c.connected).toBe(false);
  });

  test('socket handshake from allowed and same-host origins works', async () => {
    await start();
    const c1 = await connect({ extraHeaders: { Origin: 'http://localhost:5173' } });
    expect(c1.connected).toBe(true);
    const c2 = await connect({ extraHeaders: { Origin: ctx.url } });
    expect(c2.connected).toBe(true);
  });

  test('unmatched route without build output does not crash', async () => {
    await start({ publicDir: '/nonexistent-dir-xyz' });
    const res = await fetch(`${ctx.url}/some/spa/route`);
    expect(res.status).toBe(404);
    await new Promise(r => http.get(ctx.url, r).on('response', x => { x.resume(); r(); }));
  });
});

describe('Rejoin, grace period, leave_room', () => {
  const GRACE = { reconnectGraceMs: 250 };

  // Create a room with `n` joined players. Returns tokens too.
  async function lobby(n, opts = GRACE) {
    await start(opts);
    const stP = connect();
    const st = await stP;
    const created = once(st, 'room_created');
    st.emit('create_room', contemptScript);
    const { roomCode, token: stToken } = await created;
    const players = [];
    for (let i = 0; i < n; i++) {
      const p = await connect();
      const ok = once(p, 'join_success');
      p.emit('join_room', { roomCode, playerName: `P${i + 1}` });
      const { token } = await ok;
      players.push({ sock: p, token, name: `P${i + 1}` });
    }
    return { st, stToken, roomCode, players };
  }

  async function rejoin(roomCode, token) {
    const c = await connect();
    const res = Promise.race([
      once(c, 'rejoin_success').then(d => ({ ok: true, d })),
      once(c, 'rejoin_failed').then(d => ({ ok: false, d })),
    ]);
    c.emit('rejoin', { roomCode, token });
    return { c, res: await res };
  }

  async function startGame(st, roomCode) {
    const started = once(st, 'game_started');
    st.emit('start_game', { roomCode });
    return started;
  }

  test('tokens are distinct url-safe strings', async () => {
    const { stToken, players } = await lobby(2);
    const all = [stToken, ...players.map(p => p.token)];
    expect(new Set(all).size).toBe(3);
    for (const t of all) expect(t).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });

  test('player rejoin while waiting keeps seat and name, connected flag toggles', async () => {
    const { st, roomCode, players } = await lobby(2, { reconnectGraceMs: 2000 });
    const seen = [];
    st.on('players_updated', l => seen.push(l.map(p => `${p.name}:${p.connected}`).join(',')));
    players[0].sock.close();
    await sleep(80);
    expect(seen[seen.length - 1]).toBe('P1:false,P2:true');
    const { c, res } = await rejoin(roomCode, players[0].token);
    expect(res.ok).toBe(true);
    expect(res.d).toMatchObject({ role: 'player', roomCode, character: null });
    expect(res.d.script.characters.length).toBe(contemptScript.characters.length);
    await sleep(50);
    expect(seen[seen.length - 1]).toBe('P1:true,P2:true');
    const game = ctx.games.get(roomCode);
    expect(game.players.size).toBe(2);
    expect(game.players.has(c.id)).toBe(true);
    expect(ctx.pendingTimers()).toBe(0);
    // name still reserved against newcomers
    const dup = await connect();
    const err = once(dup, 'error');
    dup.emit('join_room', { roomCode, playerName: 'p1' });
    expect(await err).toBe('That name is already taken.');
  });

  test('grace expiry removes player, then storyteller sees updated list', async () => {
    const { st, roomCode, players } = await lobby(2);
    const gone = new Promise(r => st.on('players_updated', l => { if (l.length === 1) r(l); }));
    players[1].sock.close();
    const list = await gone;
    expect(list[0].name).toBe('P1');
    expect(ctx.pendingTimers()).toBe(0);
    const { res } = await rejoin(roomCode, players[1].token);
    expect(res.ok).toBe(false);
  });

  test('grace expiry of storyteller closes room', async () => {
    const { st, roomCode, players } = await lobby(1);
    const closed = once(players[0].sock, 'room_closed');
    st.close();
    expect(await closed).toEqual({ reason: 'Room closed' });
    expect(ctx.games.has(roomCode)).toBe(false);
  });

  test('storyteller rejoin during grace keeps room alive, then game can start', async () => {
    const { st, stToken, roomCode, players } = await lobby(5, { reconnectGraceMs: 400 });
    st.close();
    await sleep(100);
    const { c: st2, res } = await rejoin(roomCode, stToken);
    expect(res.ok).toBe(true);
    expect(res.d.role).toBe('storyteller');
    expect(res.d.assignments).toBeNull();
    expect(res.d.players.map(p => p.name)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5']);
    await sleep(500);
    expect(ctx.games.has(roomCode)).toBe(true);
    const chars = players.map(p => once(p.sock, 'receive_character'));
    const started = await startGame(st2, roomCode);
    expect(started.assignments).toHaveLength(5);
    await Promise.all(chars);
  });

  test('storyteller rejoin while playing returns assignments', async () => {
    const { st, stToken, roomCode } = await lobby(5);
    const started = await startGame(st, roomCode);
    st.close();
    await sleep(50);
    const { res } = await rejoin(roomCode, stToken);
    expect(res.ok).toBe(true);
    expect(res.d.assignments).toEqual(started.assignments);
    expect(ctx.pendingTimers()).toBe(0);
  });

  test('disconnected waiting player still gets character after start via rejoin', async () => {
    const { st, roomCode, players } = await lobby(5, { reconnectGraceMs: 2000 });
    players[2].sock.close();
    await sleep(50);
    const started = await startGame(st, roomCode);
    expect(started.assignments).toHaveLength(5);
    const { res } = await rejoin(roomCode, players[2].token);
    expect(res.ok).toBe(true);
    const mine = started.assignments.find(a => a.playerName === 'P3');
    expect(res.d.character).toEqual(mine.character);
    // grace timer firing after start must not remove them
    expect(ctx.games.get(roomCode).players.size).toBe(5);
  });

  test('player rejoin while playing does not remove them after grace', async () => {
    const { st, roomCode, players } = await lobby(5);
    await startGame(st, roomCode);
    players[0].sock.close();
    await sleep(400);
    expect(ctx.games.get(roomCode).players.size).toBe(5);
    const { res } = await rejoin(roomCode, players[0].token);
    expect(res.ok).toBe(true);
    expect(res.d.character).toBeTruthy();
  });

  test.each([
    ['wrong token', (rc) => ({ roomCode: rc, token: 'nope' })],
    ['unknown room', (rc, t) => ({ roomCode: rc === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ', token: t })],
    ['bad room type', (rc, t) => ({ roomCode: 5, token: t })],
    ['token too long', (rc) => ({ roomCode: rc, token: 'a'.repeat(65) })],
    ['empty token', (rc) => ({ roomCode: rc, token: '' })],
    ['token wrong type', (rc) => ({ roomCode: rc, token: 7 })],
    ['null payload', () => null],
    ['array payload', () => []],
  ])('rejoin_failed: %s', async (_label, mk) => {
    const { roomCode, players } = await lobby(1);
    const c = await connect();
    const failed = once(c, 'rejoin_failed');
    c.emit('rejoin', mk(roomCode, players[0].token));
    expect(await failed).toEqual({ reason: 'Could not rejoin. The room may have closed.' });
  });

  test('rejoin_failed when socket is already in a room', async () => {
    const { roomCode, players } = await lobby(2);
    const failed = once(players[0].sock, 'rejoin_failed');
    players[0].sock.emit('rejoin', { roomCode, token: players[1].token });
    await failed;
  });

  test('two-tab takeover detaches the old socket', async () => {
    const { roomCode, players, st } = await lobby(1, { reconnectGraceMs: 2000 });
    const kicked = once(players[0].sock, 'room_closed');
    const { c, res } = await rejoin(roomCode, players[0].token);
    expect(res.ok).toBe(true);
    expect(await kicked).toEqual({ reason: 'Opened on another device.' });
    const game = ctx.games.get(roomCode);
    expect([...game.players.keys()]).toEqual([c.id]);
    expect(game.players.get(c.id).connected).toBe(true);
    // old socket dropping later changes nothing
    players[0].sock.close();
    await sleep(80);
    expect(game.players.get(c.id).connected).toBe(true);
    expect(ctx.pendingTimers()).toBe(0);
    expect(st.connected).toBe(true);
  });

  test('two-tab takeover for storyteller', async () => {
    const { st, stToken, roomCode } = await lobby(1);
    const kicked = once(st, 'room_closed');
    const { c, res } = await rejoin(roomCode, stToken);
    expect(res.ok).toBe(true);
    expect(await kicked).toEqual({ reason: 'Opened on another device.' });
    expect(ctx.games.get(roomCode).storytellerId).toBe(c.id);
  });

  test('leave_room: storyteller deletes room, others get room_closed, caller gets left_room', async () => {
    const { st, roomCode, players } = await lobby(2, { reconnectGraceMs: 2000 });
    const closed = players.map(p => once(p.sock, 'room_closed'));
    const left = once(st, 'left_room');
    st.emit('leave_room', {});
    expect(await left).toEqual({});
    for (const c of closed) expect(await c).toEqual({ reason: 'Room closed' });
    expect(ctx.games.has(roomCode)).toBe(false);
  });

  test('leave_room: player in waiting room is removed', async () => {
    const { st, players } = await lobby(2, { reconnectGraceMs: 2000 });
    const upd = new Promise(r => st.on('players_updated', l => { if (l.length === 1) r(l); }));
    const left = once(players[0].sock, 'left_room');
    players[0].sock.emit('leave_room', {});
    await left;
    expect((await upd)[0].name).toBe('P2');
    expect(ctx.pendingTimers()).toBe(0);
  });

  test('leave_room: player in playing room is kept, marked disconnected', async () => {
    const { st, roomCode, players } = await lobby(5);
    await startGame(st, roomCode);
    const upd = once(st, 'players_updated');
    const left = once(players[0].sock, 'left_room');
    players[0].sock.emit('leave_room');
    await left;
    const list = await upd;
    expect(list).toHaveLength(5);
    expect(list.find(p => p.name === 'P1').connected).toBe(false);
    // can still be re-joined with the token, and the socket is free for another room
    const { res } = await rejoin(roomCode, players[0].token);
    expect(res.ok).toBe(true);
  });

  test('leave_room when not in a room still acks', async () => {
    await start();
    const c = await connect();
    const left = once(c, 'left_room');
    c.emit('leave_room', {});
    expect(await left).toEqual({});
  });

  test('left player can join another room; old room deletion does not touch them', async () => {
    const { st, roomCode, players } = await lobby(1, { reconnectGraceMs: 2000 });
    const left = once(players[0].sock, 'left_room');
    players[0].sock.emit('leave_room', {});
    await left;
    const other = await createRoom();
    const ok = once(players[0].sock, 'join_success');
    players[0].sock.emit('join_room', { roomCode: other.roomCode, playerName: 'P1' });
    await ok;
    st.emit('leave_room', {});
    await sleep(80);
    expect(ctx.games.has(roomCode)).toBe(false);
    expect(players[0].sock.connected).toBe(true);
  });

  test('close() clears pending grace timers', async () => {
    const { st, players } = await lobby(1, { reconnectGraceMs: 60000 });
    players[0].sock.close();
    await sleep(50);
    expect(ctx.pendingTimers()).toBe(1);
    st.close();
    await sleep(50);
    expect(ctx.pendingTimers()).toBe(2);
    await ctx.close();
    expect(ctx.pendingTimers()).toBe(0);
    ctx = null;
  });

  test('rate limit key honours XFF from a loopback peer', async () => {
    await start({ limits: { create: { points: 1, duration: 60 } } });
    const mk = async (xff) => {
      const c = await connect({ extraHeaders: { 'X-Forwarded-For': xff } });
      const room = once(c, 'room_created');
      const err = once(c, 'error');
      c.emit('create_room', contemptScript);
      return Promise.race([room.then(() => 'ok'), err.then(() => 'limited')]);
    };
    expect(await mk('1.1.1.1')).toBe('ok');
    expect(await mk('2.2.2.2')).toBe('ok');
    expect(await mk('2.2.2.2')).toBe('limited');
  });
});
