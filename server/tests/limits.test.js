/**
 * Default limits (spec "Limits and targets", decision botc_app-capacity-targets).
 *
 * createServer() runs here with no limit options, as server.js runs it, and the DEFAULTS are
 * checked through what the server does. Changing a number needs a new owner decision.
 */
const fs = require('fs');
const path = require('path');
const { io: ioc } = require('socket.io-client');

const mockLimiters = [];
jest.mock('rate-limiter-flexible', () => {
  const actual = jest.requireActual('rate-limiter-flexible');
  return {
    ...actual,
    RateLimiterMemory: class extends actual.RateLimiterMemory {
      constructor(options) {
        super(options);
        mockLimiters.push({ points: options.points, duration: options.duration });
      }
    },
  };
});

// DEFAULTS reads this once at load time; the documented default applies when it is unset.
delete process.env.RECONNECT_GRACE_MS;
const { createServer, validateScript } = require('../app');
const { TEAM_COMPOSITION } = require('../gameLogic');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const SCRIPT = { scriptName: 'Limits', characters: [] };

let inst;
let clients;

beforeEach(async () => {
  mockLimiters.length = 0;
  clients = [];
  inst = createServer({ log: () => {} });
  await new Promise(r => inst.server.listen(0, '127.0.0.1', r));
});

afterEach(async () => {
  jest.restoreAllMocks();
  clients.forEach(c => c.close());
  await inst.close();
});

async function connect() {
  const c = ioc(`http://127.0.0.1:${inst.server.address().port}`, {
    transports: ['websocket'], forceNew: true, reconnection: false,
  });
  clients.push(c);
  await new Promise((resolve, reject) => {
    c.on('connect', resolve);
    c.on('connect_error', reject);
  });
  return c;
}

// Emit, then resolve with [event, payload] for the first of `replies` to arrive.
function ask(client, event, payload, replies) {
  return new Promise((resolve) => {
    replies.forEach(name => client.once(name, data => resolve([name, data])));
    client.emit(event, payload);
  });
}

const createRoom = client => ask(client, 'create_room', SCRIPT, ['room_created', 'error']);
const joinRoom = (client, roomCode, playerName) =>
  ask(client, 'join_room', { roomCode, playerName }, ['join_success', 'error']);

function fillRooms(count) {
  for (let i = 0; i < count; i++) {
    inst.games.set(`filler-${i}`, { players: new Map(), createdAt: Date.now(), status: 'waiting' });
  }
}

describe('default limits', () => {
  test('server.js starts the server without overriding any default', () => {
    const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    expect(source.match(/createServer\([^)]*\)/g)).toEqual(['createServer()']);
  });

  test('200 rooms: the 200th is created, the 201st is refused', async () => {
    fillRooms(199);
    expect((await createRoom(await connect()))[0]).toBe('room_created');
    expect(inst.games.size).toBe(200);
    expect(await createRoom(await connect())).toEqual(['error', 'Server is busy']);
  });

  test('20 players per room: the 20th joins, the 21st is refused', async () => {
    const [, { roomCode }] = await createRoom(await connect());
    const { players } = inst.games.get(roomCode);
    for (let i = 0; i < 19; i++) players.set(`filler-${i}`, { key: `f${i}`, name: `Filler ${i}`, connected: true });
    expect((await joinRoom(await connect(), roomCode, 'Twentieth'))[0]).toBe('join_success');
    expect(players.size).toBe(20);
    expect(await joinRoom(await connect(), roomCode, 'Extra')).toEqual(['error', 'Room is full.']);
  });

  test('games can be dealt for exactly 5 to 20 players', () => {
    const counts = Object.keys(TEAM_COMPOSITION).map(Number).sort((a, b) => a - b);
    expect(counts).toEqual(Array.from({ length: 16 }, (_, i) => i + 5));
  });

  test('rooms live for 6 hours', () => {
    fillRooms(1);
    const { createdAt } = inst.games.get('filler-0');
    inst.sweep(createdAt + 6 * HOUR - 1);
    expect(inst.games.size).toBe(1);
    inst.sweep(createdAt + 6 * HOUR);
    expect(inst.games.size).toBe(0);
  });

  test('rate limits: create 5/min, join 60/min, global 300/10 s', () => {
    expect(mockLimiters).toEqual([
      { points: 5, duration: 60 },
      { points: 60, duration: 60 },
      { points: 300, duration: 10 },
    ]);
  });

  test('the reconnect grace period is 5 minutes', async () => {
    const [, { roomCode }] = await createRoom(await connect());
    const player = await connect();
    await joinRoom(player, roomCode, 'Dropper');
    const [seat] = inst.games.get(roomCode).players.values();
    const timers = jest.spyOn(global, 'setTimeout');
    const disconnected = new Promise((resolve) => {
      inst.io.sockets.sockets.get(player.id).on('disconnect', resolve);
    });
    player.close();
    await disconnected;
    const index = timers.mock.results.findIndex(r => r.value === seat.timer);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(timers.mock.calls[index][1]).toBe(5 * MINUTE);
  });

  test('messages are capped at 100 KB and scripts at 100 characters', () => {
    expect(inst.io.engine.opts.maxHttpBufferSize).toBe(100 * 1024);
    const characters = Array.from({ length: 101 }, (_, i) => ({ id: `c${i}`, name: `C${i}`, team: 'townsfolk' }));
    expect(validateScript({ characters: characters.slice(0, 100) }).error).toBeUndefined();
    expect(validateScript({ characters }).error).toMatch(/at most 100/);
  });
});
