#!/usr/bin/env node
'use strict';
// Black-box eval runner: spawns the real `node server.js` per scenario on a random port.
const fs = require('fs');
const path = require('path');
const L = require('./lib');

const scenarios = [
  ...require('./scenarios/gameplay'),
  ...require('./scenarios/abuse'),
  ...require('./scenarios/http'),
];
const order = ['happy_path_7_players', 'full_range', 'crash_resistance', 'oversized_message', 'room_code_bruteforce',
  'room_flood', 'spoofed_xff', 'impersonation', 'lobby_cleanup', 'phone_lock_rejoin', 'late_join', 'http_headers', 'room_stats', 'names', 'invisible_names'];
scenarios.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));

const TIMEOUT_MS = 90000;
const only = process.argv.slice(2);

async function runOne(sc) {
  const t0 = Date.now();
  let srv;
  let status = 'PASS';
  let reason = '';
  try {
    srv = await L.startServer();
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('scenario timeout')), TIMEOUT_MS); });
    try {
      reason = (await Promise.race([sc.run(srv), timeout])) || '';
    } finally { clearTimeout(timer); }
    if (srv.exited) throw new Error(`server process exited unexpectedly (${srv.exitInfo})`);
  } catch (e) {
    status = 'FAIL';
    reason = e && e.message ? e.message : String(e);
  } finally {
    if (srv) await srv.stop();
  }
  return { name: sc.name, status, reason, ms: Date.now() - t0 };
}

(async () => {
  const start = Date.now();
  const results = [];
  for (const sc of scenarios) {
    if (only.length && !only.includes(sc.name)) continue;
    const r = await runOne(sc);
    results.push(r);
    console.log(`${r.status}  ${r.name.padEnd(22)} ${String(r.ms).padStart(6)}ms  ${r.reason}`);
  }
  const failed = results.filter((r) => r.status === 'FAIL');
  console.log('\n' + 'scenario'.padEnd(24) + 'result  time');
  for (const r of results) console.log(r.name.padEnd(24) + r.status.padEnd(8) + r.ms + 'ms');
  console.log(`\n${results.length - failed.length}/${results.length} passed in ${((Date.now() - start) / 1000).toFixed(1)}s`);
  fs.writeFileSync(path.join(__dirname, 'last-report.json'), JSON.stringify({
    date: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length,
    durationMs: Date.now() - start, results,
  }, null, 2));
  process.exit(failed.length ? 1 : 0);
})();
