/**
 * Client <-> server socket contract (spec R13, architecture section 4).
 *
 * The lists below are the whole protocol. A new event is a new feature: adding one here
 * needs an owner decision, cited in the PR. Do not extend a list just to get to green.
 */
const fs = require('fs');
const path = require('path');
const { io: ioc } = require('socket.io-client');
const { createServer } = require('../app');

const CLIENT_TO_SERVER = ['create_room', 'join_room', 'leave_room', 'rejoin', 'start_game'];
const SERVER_TO_CLIENT = [
  'error', 'game_started', 'join_success', 'left_room', 'players_updated', 'receive_character',
  'rejoin_failed', 'rejoin_success', 'room_closed', 'room_created',
];
// Sent by the server but not listened for by the client: the client does not wait for the ack.
const UNHEARD_BY_CLIENT = ['left_room'];
// Raised by socket.io itself, never sent by app.js.
const CLIENT_BUILT_INS = ['connect', 'connect_error', 'disconnect'];
// socket.io adds its own no-op 'error' listener to every server socket.
const SERVER_BUILT_INS = ['disconnect', 'error'];

const CLIENT_SRC = path.join(__dirname, '../../client/src');
const APP_JS = path.join(__dirname, '../app.js');

// Drop block comments and whole-line comments, so a commented-out call does not count.
const stripComments = src => src.replace(/^\s*(\{\s*)?\/\*[\s\S]*?\*\/\s*\}?/gm, '').replace(/^\s*\/\/.*$/gm, '');
const sorted = names => [...new Set(names)].sort();

function clientFiles(dir = CLIENT_SRC) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'test' ? [] : clientFiles(full);
    return /\.[jt]sx?$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name) ? [full] : [];
  });
}

// Every call to one of `methods`, as { file, method, event }. `event` is null when the first
// argument is not a plain string literal, i.e. when this test cannot see the name.
function findCalls(files, methods) {
  const re = new RegExp(`\\.(${methods.join('|')})\\s*\\(\\s*(?:(['"\`])([\\w:-]+)\\2\\s*[,)])?`, 'g');
  return files.flatMap(file => [...stripComments(fs.readFileSync(file, 'utf8')).matchAll(re)]
    .map(m => ({ file: path.basename(file), method: m[1], event: m[3] || null })));
}

const clientEmits = findCalls(clientFiles(), ['emit', 'emitWithAck']);
const clientListens = findCalls(clientFiles(), ['on', 'once', 'off']);

const appSource = stripComments(fs.readFileSync(APP_JS, 'utf8'));
const directEmits = findCalls([APP_JS], ['emit']);
const emitToCalls = [...appSource.matchAll(/\bemitTo\(\s*[\w.]+\s*,\s*(?:'([\w:-]+)')?/g)]
  .map(m => m[1] || null)
  .slice(1); // the first match is the emitTo(socketId, event, payload) definition
const serverEmits = [...directEmits.map(c => c.event), ...emitToCalls].filter(Boolean);

// Ask a live server which events a connected socket really handles.
async function registeredHandlers() {
  const inst = createServer({ log: () => {} });
  let client;
  try {
    await new Promise(r => inst.server.listen(0, '127.0.0.1', r));
    client = ioc(`http://127.0.0.1:${inst.server.address().port}`, {
      transports: ['websocket'], forceNew: true, reconnection: false,
    });
    await new Promise((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
    });
    return inst.io.sockets.sockets.get(client.id).eventNames()
      .filter(name => !SERVER_BUILT_INS.includes(name));
  } finally {
    if (client) client.close();
    await inst.close();
  }
}

describe('socket contract between client/src and server/app.js', () => {
  let handlers;
  beforeAll(async () => { handlers = await registeredHandlers(); });

  test('every client event name is a string literal this test can read', () => {
    expect(clientEmits.length).toBeGreaterThan(0);
    expect(clientListens.length).toBeGreaterThan(0);
    expect([...clientEmits, ...clientListens].filter(c => c.event === null)).toEqual([]);
  });

  test('every server emit is readable, except the one inside the emitTo helper', () => {
    expect(directEmits.filter(c => c.event === null)).toHaveLength(1);
    expect(emitToCalls.length).toBeGreaterThan(0);
    expect(emitToCalls).not.toContain(null);
  });

  test('every event the client emits has a server handler', () => {
    expect(clientEmits.filter(c => !handlers.includes(c.event))).toEqual([]);
  });

  test('every event the client listens for is emitted by the server', () => {
    const known = [...serverEmits, ...CLIENT_BUILT_INS];
    expect(clientListens.filter(c => !known.includes(c.event))).toEqual([]);
  });

  test('the protocol is exactly the approved list of events', () => {
    expect(sorted(handlers)).toEqual(CLIENT_TO_SERVER);
    expect(sorted(serverEmits)).toEqual(SERVER_TO_CLIENT);
  });

  test('the client uses every event, apart from the known unheard ack', () => {
    expect(sorted(clientEmits.map(c => c.event))).toEqual(CLIENT_TO_SERVER);
    const heard = clientListens.filter(c => c.method !== 'off').map(c => c.event);
    expect(SERVER_TO_CLIENT.filter(name => !heard.includes(name))).toEqual(UNHEARD_BY_CLIENT);
  });
});
