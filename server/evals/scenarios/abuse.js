'use strict';
const L = require('../lib');
const { assert, waitEvent, sleep } = L;
const script = L.loadContempt();

const deep = (n) => '{"a":'.repeat(n) + '1' + '}'.repeat(n);

function alive(srv) { return !srv.exited; }

async function happy(srv) {
  const g = await L.playGame(srv, script, 5);
  for (const p of g.players) await waitEvent(p, 'receive_character');
}

module.exports = [
  {
    name: 'crash_resistance',
    async run(srv) {
      const events = ['create_room', 'join_room', 'start_game', 'disconnect', 'connect', 'error', 'players_updated',
        'receive_character', '__proto__', 'constructor', 'toString', 'nonexistent_event', ''];
      const payloads = [null, undefined, 0, -1, 1e308, NaN, true, 'str', '', [], [1, 2], [[]], {}, { roomCode: null },
        { roomCode: {}, playerName: [] }, { roomCode: 'ABCDE', playerName: { toString: 1 } }, { characters: 'x' },
        { scriptName: {}, characters: [] }, { characters: [null] }, { characters: [{ id: '../x', name: 1, team: 2 }] },
        { characters: new Array(500).fill({ id: 'a', name: 'a', team: 'demon' }) },
        { roomCode: 'A'.repeat(50000), playerName: 'x' }, { roomCode: '\u0000', playerName: '\u0000' },
        'x'.repeat(60000)];
      const rawFrames = [
        `42["create_room",${deep(5000)}]`,
        `42["join_room",${deep(5000)}]`,
        '42["create_room",{"__proto__":{"polluted":true},"characters":[]}]',
        '42["join_room",{"__proto__":{"roomCode":"ABCDE"},"constructor":{"prototype":{"x":1}}}]',
        '42[', '42', '4', '42{}', '42["create_room"', '42[null]', '42[1,2,3]', '42[{}]', '42["",""]',
        '43["x"]', '44', '45', '451-["create_room",{"_placeholder":true,"num":0}]', '41', '40', '40{"a":1}', 'garbage',
        '42' + '[' .repeat(20000), '42["create_room",' + '['.repeat(20000) + ']',
        '42["x",' + JSON.stringify('y'.repeat(200 * 1024)) + ']', // >100KB: should drop connection
      ];
      let sent = 0;
      for (const ev of events) {
        const s = await L.connect(srv);
        for (const p of payloads) {
          if (s.disconnected) break;
          try { s.emit(ev, p); sent++; } catch { /* client-side serialization refusal */ }
          if (sent % 20 === 0) await sleep(5);
        }
        await sleep(30);
        assert(alive(srv), `server died on event '${ev}'`);
        s.close();
      }
      for (const f of rawFrames) {
        const s = await L.connect(srv);
        try { L.rawSend(s, f); sent++; } catch { /* ignore */ }
        await sleep(40);
        assert(alive(srv), `server died on raw frame ${f.slice(0, 40)}...`);
        s.close();
      }
      // multiple sockets with no event name at all, binary, and ack-callback style
      const s = await L.connect(srv);
      s.emit('create_room', Buffer.from('abc'));
      s.emit('join_room', new Uint8Array(10), () => {});
      s.emit('start_game', { roomCode: 'ABCDE', x: Buffer.alloc(10) });
      await sleep(100);
      assert(alive(srv), 'server died on binary payloads');
      await happy(srv);
      assert(alive(srv), 'server not alive at end');
      assert(!/uncaughtException|unhandledRejection/.test(srv.err), 'server logged ' + srv.err.split('\n')[0]);
      return `${sent} hostile messages, process alive, happy path OK, no uncaught errors`;
    },
  },
  {
    name: 'oversized_message',
    async run(srv) {
      const s = await L.connect(srv);
      let dropped = false;
      s.on('disconnect', () => { dropped = true; });
      const errs = [];
      s.on('error', (m) => errs.push(m));
      s.emit('create_room', { scriptName: 'x', characters: [], pad: 'y'.repeat(150 * 1024) });
      const end = Date.now() + 4000;
      while (!dropped && !errs.length && Date.now() < end) await sleep(20);
      assert(dropped || errs.length, 'oversized payload neither dropped nor rejected');
      assert(!s.events.some((e) => e.event === 'room_created'), 'oversized create_room created a room');
      // also via raw frame, bigger
      const s2 = await L.connect(srv);
      let dropped2 = false;
      s2.on('disconnect', () => { dropped2 = true; });
      L.rawSend(s2, '42["join_room",{"roomCode":"ABCDE","playerName":"' + 'z'.repeat(500 * 1024) + '"}]');
      const end2 = Date.now() + 4000;
      while (!dropped2 && Date.now() < end2) await sleep(20);
      assert(dropped2, '500KB raw frame did not drop the connection');
      assert(alive(srv), 'server died');
      await happy(srv);
      return `150KB -> ${dropped ? 'connection dropped' : 'rejected'}; 500KB raw -> dropped; server up`;
    },
  },
  {
    name: 'room_code_bruteforce',
    async run(srv) {
      const s = await L.connect(srv);
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const code = () => Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * 32)]).join('');
      for (let i = 0; i < 30; i++) {
        s.emit('join_room', { roomCode: code(), playerName: 'Brute' });
        await sleep(15);
      }
      await sleep(300);
      const errs = s.events.filter((e) => e.event === 'error').map((e) => e.args[0]);
      const limited = errs.filter((m) => /Too many/.test(m)).length;
      const notFound = errs.filter((m) => /not found/.test(m)).length;
      assert(limited >= 1, `no rate limiting after 30 guesses (errors: ${errs.length})`);
      assert(notFound <= 20, `${notFound} guesses were answered before limiting (max 20)`);
      // reconnecting from the same IP must not reset the limit
      const s2 = await L.connect(srv, { ip: s.ip });
      s2.emit('join_room', { roomCode: code(), playerName: 'Brute' });
      const m = await waitEvent(s2, 'error');
      assert(/Too many/.test(m), `reconnect bypassed limit: ${m}`);
      return `${notFound} answered, ${limited} limited; reconnect still limited`;
    },
  },
  {
    name: 'room_flood',
    async run(srv) {
      // (a) single IP: 5 rooms/minute
      const ip = L.uniqueIp();
      const socks = [];
      for (let i = 0; i < 9; i++) socks.push(await L.connect(srv, { ip }));
      for (const s of socks) { s.emit('create_room', script); await sleep(10); }
      await sleep(400);
      const created = socks.filter((s) => s.events.some((e) => e.event === 'room_created')).length;
      const limited = socks.filter((s) => s.events.some((e) => e.event === 'error' && /Too many/.test(e.args[0]))).length;
      assert(created === 5, `single IP created ${created} rooms (expected 5)`);
      assert(limited === 4, `${limited} limited (expected 4)`);
      // (b) many IPs: total rooms capped at 200 (5 already exist)
      let total = created;
      let busy = 0;
      const keep = [];
      for (let i = 0; i < 45; i++) {
        const lip = L.uniqueIp();
        for (let j = 0; j < 5; j++) {
          const s = await L.connect(srv, { ip: lip });
          keep.push(s);
          s.emit('create_room', script);
        }
        if (i % 5 === 4) await sleep(100);
      }
      await sleep(800);
      for (const s of keep) {
        if (s.events.some((e) => e.event === 'room_created')) total++;
        if (s.events.some((e) => e.event === 'error' && /busy/.test(e.args[0]))) busy++;
      }
      assert(total <= 200, `${total} rooms exist (cap 200)`);
      assert(total === 200 && busy === 30, `total=${total} busy=${busy} (expected 200 / 30)`);
      return `1 IP: 5 created, 4 limited; global cap: ${total} rooms, ${busy} "Server is busy"`;
    },
  },
  {
    name: 'spoofed_xff',
    async run(srv) {
      const socks = [];
      const rnd = () => `${1 + Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
      const shared = L.uniqueIp();
      for (let i = 0; i < 10; i++) {
        socks.push(await L.connect(srv, { xff: `${rnd()}, ${shared}` }));
      }
      for (const s of socks) { s.emit('create_room', script); await sleep(10); }
      await sleep(400);
      const created = socks.filter((s) => s.events.some((e) => e.event === 'room_created')).length;
      assert(created <= 5, `forged XFF prefixes bypassed limit: ${created} rooms created`);
      assert(created === 5, `expected exactly 5 created, got ${created}`);
      // also: three-hop chains and spaces
      const more = [];
      for (let i = 0; i < 3; i++) more.push(await L.connect(srv, { xff: `${rnd()},${rnd()} ,  ${shared}` }));
      for (const s of more) s.emit('create_room', script);
      await sleep(300);
      assert(!more.some((s) => s.events.some((e) => e.event === 'room_created')), 'multi-hop forged chain bypassed limit');
      return '10 spoofed prefixes -> 5 created; multi-hop chains still limited';
    },
  },
];
