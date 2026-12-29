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
  {
    // R12: the deploy script reads this from inside the container to avoid cutting off a live game.
    name: 'room_stats',
    async run(srv) {
      const script = L.loadContempt();
      const stats = (headers) => get(srv, '/internal/rooms', headers);
      const expectPlaying = async (n, when) => {
        const want = JSON.stringify({ playing: n });
        const end = Date.now() + 3000;
        let r;
        do { // a dropped socket takes a moment to register
          r = await stats();
          if (r.status === 200 && r.body === want) return;
          await L.sleep(20);
        } while (Date.now() < end);
        throw new Error(`${when}: want ${want}, got ${r.status} ${r.body.slice(0, 80)}`);
      };
      // For steps that must NOT change the count: let the server see the drop first.
      const expectStill = async (n, when) => { await L.quiet(); await expectPlaying(n, when); };

      await expectPlaying(0, 'no rooms');
      await L.playGame(srv, script, 5, { start: false });
      await expectStill(0, 'waiting room only');
      const a = await L.playGame(srv, script, 5);
      await expectPlaying(1, 'one game');
      const b = await L.playGame(srv, script, 5);
      await expectPlaying(2, 'two games');

      a.players.forEach((p) => p.close());
      await expectStill(2, 'game A has only its Storyteller');
      a.st.close();
      await expectPlaying(1, 'game A abandoned');
      b.st.close();
      b.players.slice(1).forEach((p) => p.close());
      await expectStill(1, 'game B has only one player');

      const back = await L.rejoin(srv, a.roomCode, a.players[0].token);
      assert(back.ok, 'rejoin to abandoned game failed');
      await expectPlaying(2, 'player back in game A');
      back.sock.close();
      await expectPlaying(1, 'game A abandoned again');
      b.players[0].emit('leave_room', {});
      await expectPlaying(0, 'last player left game B');

      for (const headers of [{ 'X-Forwarded-For': '127.0.0.1' }, { 'CF-Connecting-IP': '203.0.113.9' }]) {
        const r = await stats(headers);
        assert(r.status === 404 && !/playing/.test(r.body), `proxied request got ${r.status}`);
      }
      return 'counts only started games with someone connected; proxied requests get 404';
    },
  },
];
