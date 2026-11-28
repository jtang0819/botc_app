'use strict';
const L = require('../lib');
const { assert, waitEvent, emitExpectError, sleep } = L;
const script = L.loadContempt();
const byId = new Map(script.characters.map((c) => [c.id, c]));

module.exports = [
  {
    name: 'happy_path_7_players',
    async run(srv) {
      const g = await L.playGame(srv, script, 7);
      const { st, players, started } = g;
      const asg = started.assignments;
      assert(asg.length === 7, `storyteller got ${asg.length} assignments`);
      const got = [];
      for (const p of players) {
        await waitEvent(p, 'receive_character');
        const rc = p.events.filter((e) => e.event === 'receive_character');
        assert(rc.length === 1, `a player got ${rc.length} receive_character events`);
        got.push(rc[0].args[0].character);
      }
      await L.quiet();
      const ids = new Set(got.map((c) => c.id));
      assert(ids.size === 7, 'duplicate characters assigned');
      for (const c of got) assert(byId.has(c.id) && byId.get(c.id).team === c.team, `bad character ${c.id}`);
      assert(L.sameComposition(L.teamCounts(got), L.TEAM_COMPOSITION[7]), `team counts ${JSON.stringify(L.teamCounts(got))}`);
      assert(L.sameComposition(L.teamCounts(asg.map((a) => a.character)), L.TEAM_COMPOSITION[7]), 'storyteller assignment composition wrong');
      // storyteller's view matches what players received
      for (let i = 0; i < 7; i++) {
        const a = asg.find((x) => x.playerName === `Player${i + 1}`);
        assert(a && a.character.id === got[i].id, `storyteller list mismatches player ${i + 1}`);
      }
      assert(!st.events.some((e) => e.event === 'receive_character'), 'storyteller received receive_character');
      // no leakage: after join_success, a player's traffic must only mention its own character
      for (let i = 0; i < 7; i++) {
        const p = players[i];
        const after = p.events.slice(p.joinIndex);
        const blob = JSON.stringify(after);
        for (let j = 0; j < 7; j++) {
          if (j === i) continue;
          assert(!blob.includes(`"${got[j].id}"`) && !blob.includes(`"${got[j].name}"`),
            `player ${i + 1} saw player ${j + 1}'s character ${got[j].id}`);
        }
        assert(after.every((e) => e.event === 'receive_character'), `player ${i + 1} got unexpected events: ${after.map((e) => e.event)}`);
      }
      return '7 players, 5/0/1/1 composition, no leaks';
    },
  },
  {
    name: 'full_range',
    async run(srv) {
      const fullScript = L.withTravellers(script);
      for (let n = 5; n <= 20; n++) {
        const g = await L.playGame(srv, fullScript, n);
        assert(g.started.assignments.length === n, `n=${n} assignments`);
        for (const p of g.players) await waitEvent(p, 'receive_character');
        assert(L.sameComposition(L.teamCounts(g.started.assignments.map((a) => a.character)), L.TEAM_COMPOSITION[n]), `n=${n} composition`);
        const trav = g.started.assignments.filter((a) => a.character.team === 'traveller').length;
        assert(trav === Math.max(0, n - 15), `n=${n} travellers=${trav}`);
      }
      // 4 players: clean failure
      {
        const g = await L.playGame(srv, script, 4, { start: false });
        const m = await emitExpectError(g.st, 'start_game', { roomCode: g.roomCode });
        assert(/Need 5-20/.test(m), `4 players error: ${m}`);
        await L.quiet();
        assert(!g.players.some((p) => p.events.some((e) => e.event === 'receive_character')), 'chars sent with 4 players');
        assert(!g.st.events.some((e) => e.event === 'game_started'), 'game_started with 4 players');
      }
      // 21 players: the 21st join is refused, game does not exceed 20
      {
        const g = await L.playGame(srv, fullScript, 20, { start: false });
        const p21 = await L.connect(srv, { ip: L.uniqueIp() });
        const m = await emitExpectError(p21, 'join_room', { roomCode: g.roomCode, playerName: 'Player21' });
        assert(/full/i.test(m), `21st join error: ${m}`);
        assert(!p21.events.some((e) => e.event === 'join_success'), '21st player joined');
      }
      return '5..20 start OK (5 travellers at 20); 4 -> "Need 5-20"; 21st join -> "Room is full"';
    },
  },
  {
    // Real game night: every phone is on the same Wi-Fi, so the server sees ONE IP.
    // Typos and duplicate names must not lock the room out via rate limiting.
    name: 'shared_wifi_20_players',
    async run(srv) {
      const ip = L.uniqueIp();
      const { st, roomCode } = await L.createRoom(srv, L.withTravellers(script), { ip });
      const wrongCode = roomCode === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ';
      let mistakes = 0;
      const players = [];
      for (let i = 0; i < 20; i++) {
        if (i % 2 === 0) { // every other player makes a mistake first
          const bad = await L.connect(srv, { ip });
          const m = i % 4 === 0
            ? await emitExpectError(bad, 'join_room', { roomCode: wrongCode, playerName: `Player${i + 1}` })
            : await emitExpectError(bad, 'join_room', { roomCode, playerName: i > 0 ? 'player1' : '' });
          assert(!/Too many/.test(m), `rate limited on mistake ${mistakes + 1}: ${m}`);
          mistakes++;
          bad.close();
        }
        const { p } = await L.joinRoom(srv, roomCode, `Player${i + 1}`, { ip });
        players.push(p);
      }
      st.emit('start_game', { roomCode });
      const started = await waitEvent(st, 'game_started');
      assert(started.assignments.length === 20, `assignments ${started.assignments.length}`);
      for (const p of players) await waitEvent(p, 'receive_character');
      return `20 players + ${mistakes} mistakes from one IP; game started, 5 travellers`;
    },
  },
  {
    name: 'impersonation',
    async run(srv) {
      const g = await L.playGame(srv, script, 7, { start: false });
      const { st, players, roomCode } = g;
      const m1 = await emitExpectError(players[0], 'start_game', { roomCode });
      assert(/storyteller/i.test(m1), `player start error: ${m1}`);
      const outsider = await L.connect(srv);
      const m2 = await emitExpectError(outsider, 'start_game', { roomCode });
      assert(/storyteller/i.test(m2), `outsider start error: ${m2}`);
      await L.quiet();
      assert(!st.events.some((e) => e.event === 'game_started'), 'impersonator started game');
      assert(!players.some((p) => p.events.some((e) => e.event === 'receive_character')), 'chars sent via impersonator');
      st.emit('start_game', { roomCode });
      const first = await waitEvent(st, 'game_started');
      for (const p of players) await waitEvent(p, 'receive_character');
      const m3 = await emitExpectError(st, 'start_game', { roomCode });
      assert(/already started/i.test(m3), `second start error: ${m3}`);
      // lowercase/padded code variant must also not re-roll
      st.emit('start_game', { roomCode: ' ' + roomCode.toLowerCase() + ' ' });
      await L.quiet(300);
      assert(st.events.filter((e) => e.event === 'game_started').length === 1, 'game_started emitted twice');
      for (const p of players) {
        assert(p.events.filter((e) => e.event === 'receive_character').length === 1, 'player re-rolled character');
      }
      assert(first.assignments.length === 7, 'assignments changed');
      return 'non-storyteller blocked; second start rejected, no re-roll';
    },
  },
  {
    name: 'lobby_cleanup',
    async run(srv) {
      const g = await L.playGame(srv, script, 3, { start: false });
      const { st, players, roomCode } = g;
      // A dropped player stays listed (disconnected) during the grace period, then is removed.
      const from = st.events.length;
      players[1].close();
      const flagged = await waitEvent(st, 'players_updated', {
        from, pred: (l) => l.some((p) => p.name === 'Player2' && p.connected === false),
      });
      assert(flagged.length === 3, 'player removed immediately instead of after grace');
      const list = await waitEvent(st, 'players_updated', { from, timeout: 4000, pred: (l) => l.length === 2 });
      assert(!list.some((p) => p.name === 'Player2'), 'disconnected player still listed after grace');
      // Storyteller drop: room survives the grace period start, then closes with room_closed.
      st.close();
      await sleep(200);
      assert(!players[0].events.some((e) => e.event === 'room_closed'), 'room closed before grace expired');
      for (const i of [0, 2]) {
        const m = await waitEvent(players[i], 'room_closed', { timeout: 4000 });
        assert(m.reason === 'Room closed', `room_closed reason: ${m.reason}`);
      }
      await sleep(100);
      const late = await L.connect(srv);
      const m = await emitExpectError(late, 'join_room', { roomCode, playerName: 'Late' });
      assert(/not found/i.test(m), `join after close: ${m}`);
      return 'dropped player removed after grace; ST gone past grace -> room_closed, code dead';
    },
  },
  {
    name: 'phone_lock_rejoin',
    async run(srv) {
      const ip = L.uniqueIp();
      const { st, roomCode } = await L.createRoom(srv, script, { ip });
      const players = [];
      for (let i = 0; i < 6; i++) players.push((await L.joinRoom(srv, roomCode, `Player${i + 1}`, { ip })).p);
      // Phones lock: ST + players 1,2 drop; player 6 drops and never comes back.
      const tokens = players.map((p) => p.token);
      const stToken = st.token;
      for (const s of [st, players[0], players[1], players[5]]) s.close();
      await sleep(250);
      // Forged / swapped tokens fail without disturbing anything.
      const bad = await L.rejoin(srv, roomCode, 'x'.repeat(24), { ip });
      assert(!bad.ok && /Could not rejoin/.test(bad.data.reason), 'forged token accepted');
      const wrongRoom = await L.rejoin(srv, roomCode === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ', stToken, { ip });
      assert(!wrongRoom.ok, 'token worked for another room');
      // Storyteller returns on a new socket.
      const st2 = await L.rejoin(srv, roomCode, stToken, { ip });
      assert(st2.ok && st2.data.role === 'storyteller', 'ST rejoin failed');
      assert(st2.data.assignments === null, 'assignments before start');
      assert(st2.data.players.length === 6, `players ${st2.data.players.length}`);
      assert(st2.data.players.filter((p) => !p.connected).length === 3, 'connected flags wrong');
      const p1 = await L.rejoin(srv, roomCode, tokens[0], { ip });
      const p2 = await L.rejoin(srv, roomCode, tokens[1], { ip });
      assert(p1.ok && p2.ok && p1.data.role === 'player' && p1.data.character === null, 'player rejoin failed');
      // Player 6 never returns: wait past the grace period, then they are removed.
      const gone = await waitEvent(st2.sock, 'players_updated', { timeout: 4000, pred: (l) => l.length === 5 });
      assert(!gone.some((p) => p.name === 'Player6'), 'Player6 not removed after grace');
      assert((await L.rejoin(srv, roomCode, tokens[5], { ip })).ok === false, 'expired player could rejoin');
      // Drop player 3 right before the game starts; they still get a seat.
      players[2].close();
      await sleep(100);
      st2.sock.emit('start_game', { roomCode });
      const started = await waitEvent(st2.sock, 'game_started');
      assert(started.assignments.length === 5, `assignments ${started.assignments.length}`);
      await waitEvent(p1.sock, 'receive_character');
      await waitEvent(p2.sock, 'receive_character');
      const p3 = await L.rejoin(srv, roomCode, tokens[2], { ip });
      assert(p3.ok && p3.data.character, 'dropped player got no character on rejoin');
      const mine = started.assignments.find((a) => a.playerName === 'Player3');
      assert(mine.character.id === p3.data.character.id, 'rejoin character mismatch');
      // Past grace after start nobody is removed; ST can rejoin and see assignments.
      await sleep(1000);
      st2.sock.close();
      await sleep(1000);
      const st3 = await L.rejoin(srv, roomCode, stToken, { ip });
      assert(st3.ok && st3.data.assignments.length === 5, 'ST rejoin after start lost assignments');
      // Two-tab takeover.
      const dup = await L.rejoin(srv, roomCode, tokens[0], { ip });
      assert(dup.ok, 'second tab rejoin failed');
      const kicked = await waitEvent(p1.sock, 'room_closed');
      assert(/another device/.test(kicked.reason), `takeover reason: ${kicked.reason}`);
      return 'ST + 3 players rejoin by token; room survives; game starts; absent player removed; forged token fails';
    },
  },
  {
    name: 'late_join',
    async run(srv) {
      const g = await L.playGame(srv, script, 5);
      const late = await L.connect(srv);
      const m = await emitExpectError(late, 'join_room', { roomCode: g.roomCode, playerName: 'Late' });
      assert(/already started|not found/i.test(m), `late join error: ${m}`);
      await L.quiet();
      assert(!late.events.some((e) => e.event === 'join_success'), 'late join succeeded');
      return 'join after start rejected';
    },
  },
  {
    name: 'names',
    async run(srv) {
      const ip = L.uniqueIp();
      const { st, roomCode } = await L.createRoom(srv, script, { ip });
      await L.joinRoom(srv, roomCode, 'Bob', { ip });
      const tryName = async (name) => {
        const s = await L.connect(srv, { ip });
        const from = s.events.length;
        s.emit('join_room', { roomCode, playerName: name });
        const end = Date.now() + 3000;
        while (Date.now() < end) {
          for (let i = from; i < s.events.length; i++) {
            if (s.events[i].event === 'error') return { ok: false, msg: s.events[i].args[0] };
            if (s.events[i].event === 'join_success') return { ok: true };
          }
          await sleep(10);
        }
        throw new Error('no response for name ' + JSON.stringify(name));
      };
      for (const [label, name] of [['duplicate case-insensitive', 'bOB'], ['empty', ''], ['whitespace only', '   '],
        ['21 chars', 'x'.repeat(21)], ['control char', 'Bo\u0007b2'], ['newline', 'a\nb'], ['null byte', 'a\u0000b']]) {
        const r = await tryName(name);
        assert(!r.ok, `${label} name was accepted`);
      }
      const from = st.events.length;
      const r = await tryName('  ' + 'y'.repeat(20) + '  ');
      assert(r.ok, `20-char trimmed name rejected: ${r.msg}`);
      const list = await waitEvent(st, 'players_updated', { from, pred: (l) => l.some((p) => p.name === 'y'.repeat(20)) });
      assert(list.length === 2, 'list length');
      return 'dup/empty/21/control rejected; trimmed 20-char accepted';
    },
  },
  {
    name: 'invisible_names',
    async run(srv) {
      const ip = L.uniqueIp();
      const { roomCode } = await L.createRoom(srv, script, { ip });
      for (const [label, name] of [['zero-width space', 'Bo\u200bb'], ['RTL override', '\u202eevil'],
        ['line separator', 'a\u2028b'], ['BOM', 'Bo\ufeffb']]) {
        const s = await L.connect(srv, { ip });
        const m = await emitExpectError(s, 'join_room', { roomCode, playerName: name });
        assert(/invalid name/i.test(m), `${label} name not rejected: ${m}`);
      }
      return 'zero-width/bidi/format/separator names rejected';
    },
  },
];
