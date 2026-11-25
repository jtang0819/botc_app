'use strict';
const http = require('http');
const L = require('../lib');
const { assert } = L;

function get(srv, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: srv.port, path, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('http timeout')));
  });
}

module.exports = [
  {
    name: 'http_headers',
    async run(srv) {
      const r = await get(srv, '/');
      assert(r.status === 200, `GET / status ${r.status}`);
      assert(/<div id="root"/.test(r.body), 'GET / did not return the SPA index.html');
      const csp = r.headers['content-security-policy'];
      assert(csp, 'no Content-Security-Policy');
      assert(/frame-ancestors 'none'/.test(csp) || r.headers['x-frame-options'], 'no frame protection');
      assert(/default-src 'self'/.test(csp), 'CSP lacks default-src self');
      assert(!('x-powered-by' in r.headers), 'X-Powered-By present');
      assert(r.headers['x-content-type-options'] === 'nosniff', 'no nosniff');
      const spa = await get(srv, '/some/deep/route');
      assert(spa.status === 200 && /<div id="root"/.test(spa.body), 'SPA fallback broken');
      const poll = '/socket.io/?EIO=4&transport=polling';
      const evil = await get(srv, poll, { Origin: 'https://evil.example' });
      assert(evil.status >= 400, `evil origin accepted (status ${evil.status})`);
      assert(!/"sid"/.test(evil.body), 'evil origin got a session id');
      const good = await get(srv, poll, { Origin: 'https://botc.tangwalksdogs.com' });
      assert(good.status === 200 && /"sid"/.test(good.body), `allowed origin rejected (status ${good.status})`);
      const none = await get(srv, poll);
      assert(none.status === 200, `no-origin request status ${none.status}`);
      // websocket from evil origin is rejected too
      const { io } = require('socket.io-client');
      const rejected = await new Promise((resolve) => {
        const s = io(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { Origin: 'https://evil.example' } });
        s.on('connect', () => { s.close(); resolve(false); });
        s.on('connect_error', () => { s.close(); resolve(true); });
        setTimeout(() => { s.close(); resolve(true); }, 3000);
      });
      assert(rejected, 'websocket from evil origin connected');
      return `CSP+frame-ancestors, no X-Powered-By; evil origin ${evil.status}, allowed origin 200`;
    },
  },
];
