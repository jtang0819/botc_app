/**
 * Guard for GET /internal/rooms (spec R12): only a direct request from the machine's (container's)
 * own loopback may read it. Requests here are real HTTP; only the peer address is faked, because
 * a test cannot connect from another host.
 */
const http = require('http');
const { createServer } = require('../app');

let inst;
afterEach(async () => {
  if (inst) await inst.close();
  inst = null;
});

// `peer` replaces the address the server sees for every connection.
async function start(peer) {
  inst = createServer({ log: () => {} });
  if (peer !== undefined) {
    inst.server.prependListener('connection', (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: peer });
    });
  }
  await new Promise(r => inst.server.listen(0, '127.0.0.1', r));
}

function request(headers = {}, { path = '/internal/rooms', method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const { port } = inst.server.address();
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const REFUSED = { status: 404, body: '' };

describe('GET /internal/rooms', () => {
  test.each(['127.0.0.1', '127.0.0.53', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])(
    'answers loopback peer %s', async (peer) => {
      await start(peer);
      expect(await request()).toEqual({ status: 200, body: '{"playing":0}' });
    });

  // 172.18.0.1 is what the container sees for all traffic from the host, tunnel included.
  test.each(['172.18.0.1', '10.0.0.5', '192.168.1.20', '169.254.1.1', '203.0.113.9',
    '::ffff:172.18.0.1', 'fd00::1', 'fe80::1', '2001:db8::1', '::', ''])(
    'refuses non-loopback peer %j, with or without a spoofed header', async (peer) => {
      await start(peer);
      expect(await request()).toEqual(REFUSED);
      for (const spoof of ['127.0.0.1', '::1', '203.0.113.9, 127.0.0.1']) {
        expect(await request({ 'X-Forwarded-For': spoof })).toEqual(REFUSED);
      }
      expect(await request({ Host: '127.0.0.1:3001', 'X-Real-IP': '127.0.0.1' })).toEqual(REFUSED);
    });

  test.each(['X-Forwarded-For', 'X-Forwarded-Proto', 'X-Forwarded-Host', 'Forwarded', 'X-Real-IP', 'Via',
    'CF-Connecting-IP', 'CF-Ray'])(
    'refuses a loopback peer that sends %s (a proxy on the same machine)', async (header) => {
      await start();
      expect(await request({ [header]: '127.0.0.1' })).toEqual(REFUSED);
      expect(await request({ [header]: '' })).toEqual(REFUSED);
    });

  test('path variants and HEAD are refused too', async () => {
    await start('172.18.0.1');
    for (const path of ['/internal/rooms/', '/INTERNAL/Rooms', '/internal/rooms?x=1']) {
      expect(await request({}, { path })).toEqual(REFUSED);
    }
    // These do not match the route, so they may get the SPA page, but never the count.
    for (const path of ['/internal/%72ooms', '//internal/rooms', '/x/../internal/rooms']) {
      expect((await request({}, { path })).body).not.toMatch(/playing/);
    }
    expect(await request({}, { method: 'HEAD' })).toEqual(REFUSED);
  });
});
