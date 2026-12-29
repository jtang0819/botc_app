// .factory/verbs with fake docker and curl on PATH: never touches real docker or the live app.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const VERBS = path.join(__dirname, '../../.factory/verbs');
let dir;

const DOCKER = `#!/usr/bin/env bash
echo "docker $*" >>"$FAKE/calls"
case "$1" in
  inspect) echo "$FAKE_HEALTH" ;;
  port) echo 127.0.0.1:45678 ;;
esac
`;
const CURL = `#!/usr/bin/env bash
echo "curl $*" >>"$FAKE/calls"
[ -z "$FAKE_CURL_FAIL" ] || exit 22
while [ $# -gt 0 ]; do
  case "$1" in
    -D) echo "$FAKE_HEADER" >"$2"; shift ;;
    -o) case "$2" in *handshake) printf '0{"sid":"x"}' >"$2" ;; *) echo '<div id="root"></div>' >"$2" ;; esac; shift ;;
    -w) printf 200; shift ;;
  esac
  shift
done
`;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-verbs-'));
  fs.writeFileSync(path.join(dir, 'docker'), DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'curl'), CURL, { mode: 0o755 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(args, env = {}) {
  const r = spawnSync(VERBS, args, {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE: dir,
      FAKE_HEALTH: 'healthy', FAKE_HEADER: 'Content-Security-Policy: x', FAKE_CURL_FAIL: '', ...env,
    },
  });
  const log = path.join(dir, 'calls');
  return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('an unknown, missing or extra verb exits 2 and does nothing', () => {
  for (const args of [[], ['deploy'], ['lint', 'extra'], ['parallel']]) {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  }
});

test('health asks the local port and passes on curl\'s failure', () => {
  const r = run(['health']);
  expect(r.status).toBe(0);
  expect(r.calls).toEqual(['curl -fsS http://127.0.0.1:3001/']);
  expect(run(['health'], { FAKE_CURL_FAIL: '1' }).status).not.toBe(0);
});

test('smoke passes on a healthy image, stays off the live app and cleans up', () => {
  const r = run(['smoke']);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  const docker = r.calls.filter((c) => c.startsWith('docker'));
  for (const c of docker) {
    expect(c).toContain('botc_factory_smoke');
    expect(c).not.toMatch(/compose|botc_app|botc-app/);
  }
  const started = docker.find((c) => c.startsWith('docker run'));
  expect(started).toContain('-p 127.0.0.1::3001');
  for (const flag of ['--read-only', '--cap-drop ALL', '--memory 256m', 'no-new-privileges:true']) {
    expect(started).toContain(flag);
  }
  const curls = r.calls.filter((c) => c.startsWith('curl'));
  expect(curls).toHaveLength(2);
  for (const c of curls) expect(c).toContain('http://127.0.0.1:45678/');
  expect(docker.slice(-2)).toEqual(['docker rm -f botc_factory_smoke', 'docker image rm botc_factory_smoke']);
});

test.each([
  ['the container is unhealthy', { FAKE_HEALTH: 'unhealthy' }],
  ['the CSP header is missing', { FAKE_HEADER: 'X-Other: x' }],
  ['the page does not load', { FAKE_CURL_FAIL: '1' }],
])('smoke fails and cleans up when %s', (_, env) => {
  const r = run(['smoke'], env);
  expect(r.status).not.toBe(0);
  expect(r.calls).toContain('docker image rm botc_factory_smoke');
});
