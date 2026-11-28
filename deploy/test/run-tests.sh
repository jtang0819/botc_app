#!/usr/bin/env bash
# Self-contained tests for botc-deploy.sh and install.sh using PATH shims.
# Never touches real docker, gh, git remotes, crontab, or $HOME.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_SH="$HERE/../botc-deploy.sh"
INSTALL_SH="$HERE/../install.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/botc-deploy-tests.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT

PASS=0
FAIL=0
SHA_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
SHA_B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

ok() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; }
check() { # check "desc" command...
  local d="$1"
  shift
  if "$@"; then ok "$d"; else bad "$d"; fi
}
calls_has() { grep -qF -- "$1" "$FAKE/calls" 2>/dev/null; }
calls_lacks() { ! calls_has "$1"; }
file_is() { [ -f "$1" ] && [ "$(cat "$1")" = "$2" ]; }
no_file() { [ ! -e "$1" ]; }

make_shims() {
  local s="$1"
  mkdir -p "$s"
  cat >"$s/docker" <<'SH'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE/calls"
case "$1" in
  inspect) cat "$FAKE/health" 2>/dev/null || echo missing ;;
  image)
    case "$2" in
      inspect) [ -e "$FAKE/image" ] ;;
      tag) : ;;
    esac ;;
  compose)
    if [[ " $* " == *" --no-build "* ]] && [ -e "$FAKE/health_after_rollback" ]; then
      cp "$FAKE/health_after_rollback" "$FAKE/health"
    fi
    [ ! -e "$FAKE/compose_fail" ] ;;
esac
SH
  cat >"$s/gh" <<'SH'
#!/usr/bin/env bash
echo "gh $*" >>"$FAKE/calls"
[ ! -e "$FAKE/gh_fail" ] || { echo "boom" >&2; exit 1; }
cat "$FAKE/ci"
SH
  cat >"$s/curl" <<'SH'
#!/usr/bin/env bash
echo "curl $*" >>"$FAKE/calls"
[ -e "$FAKE/curl_ok" ]
SH
  cat >"$s/git" <<'SH'
#!/usr/bin/env bash
args=("$@")
if [ "${args[0]}" = "-C" ]; then args=("${args[@]:2}"); fi
echo "git $*" >>"$FAKE/calls"
case "${args[0]}" in
  clone)
    dest="${args[${#args[@]}-1]}"
    mkdir -p "$dest/.git"
    echo "services:" >"$dest/docker-compose.yml" ;;
  fetch) [ ! -e "$FAKE/fetch_fail" ] ;;
  rev-parse) cat "$FAKE/origin_sha" ;;
  ls-remote) printf '%s\trefs/heads/main\n' "$(cat "$FAKE/origin_sha")" ;;
  checkout | clean) : ;;
esac
SH
  cat >"$s/crontab" <<'SH'
#!/usr/bin/env bash
if [ "$1" = "-l" ]; then
  [ -f "$FAKE/crontab" ] || { echo "no crontab for user" >&2; exit 1; }
  cat "$FAKE/crontab"
else
  cat >"$FAKE/crontab"
fi
SH
  chmod +x "$s"/*
}

# Fresh sandbox for one test. Sets FAKE, FHOME and state paths.
new_env() {
  local n="$1"
  FAKE="$ROOT/$n/fake"
  FHOME="$ROOT/$n/home"
  mkdir -p "$FAKE" "$FHOME/REPOs/botc_app"
  make_shims "$ROOT/$n/shims"
  STATE="$FHOME/.local/state/botc-deploy"
  DDIR="$FHOME/deploy/botc_app"
  echo "$SHA_A" >"$FAKE/origin_sha"
  : >"$FAKE/curl_ok"
  : >"$FAKE/image"
  echo healthy >"$FAKE/health"
  ci_all success
  SHIMS="$ROOT/$n/shims"
  export FAKE
}

ci_all() { # ci_all <conclusion> : all three checks completed with that conclusion
  printf '1\tClient (lint, test, build)\tcompleted\t%s\n2\tServer (tests, coverage, evals, audit)\tcompleted\t%s\n3\tDocker build and smoke test\tcompleted\t%s\n' "$1" "$1" "$1" >"$FAKE/ci"
}

run_deploy() { # run_deploy [args]; sets RC and OUT
  OUT="$(HOME="$FHOME" EXTRA_PATH="$SHIMS" FAKE="$FAKE" DEPLOY_DIR="${DEPLOY_DIR_OVERRIDE-$DDIR}" \
    HEALTH_TIMEOUT=2 HEALTH_INTERVAL=0.2 bash "$DEPLOY_SH" "$@" 2>&1)"
  RC=$?
}

seed_state() { # seed_state deployed [failed]
  mkdir -p "$STATE"
  [ -n "${1:-}" ] && echo "$1" >"$STATE/deployed_sha"
  [ -n "${2:-}" ] && echo "$2" >"$STATE/failed_sha"
  return 0
}

echo "== up to date"
new_env t1
seed_state "$SHA_A"
run_deploy
check "exit 0" test "$RC" -eq 0
check "no gh call" calls_lacks "gh api"
check "no compose" calls_lacks "docker compose"

echo "== CI pending"
new_env t2
printf '1\tClient (lint, test, build)\tcompleted\tsuccess\n2\tServer (tests, coverage, evals, audit)\tin_progress\t\n' >"$FAKE/ci"
run_deploy
check "exit 0" test "$RC" -eq 0
check "logs waiting" grep -q "waiting for CI" <<<"$OUT"
check "no compose" calls_lacks "docker compose"
check "no failed_sha" no_file "$STATE/failed_sha"
check "no deployed_sha" no_file "$STATE/deployed_sha"

echo "== CI failed, not retried"
new_env t3
ci_all success
printf '9\tServer (tests, coverage, evals, audit)\tcompleted\tfailure\n' >>"$FAKE/ci"
run_deploy
check "exit 0" test "$RC" -eq 0
check "failed_sha written" file_is "$STATE/failed_sha" "$SHA_A"
check "no compose" calls_lacks "docker compose"
: >"$FAKE/calls"
run_deploy
check "second run exits 0" test "$RC" -eq 0
check "second run does not query CI" calls_lacks "gh api"

echo "== latest run per check name wins"
new_env t3b
ci_all failure
printf '10\tClient (lint, test, build)\tcompleted\tsuccess\n11\tServer (tests, coverage, evals, audit)\tcompleted\tsuccess\n12\tDocker build and smoke test\tcompleted\tsuccess\n' >>"$FAKE/ci"
run_deploy
check "deployed after rerun succeeded" file_is "$STATE/deployed_sha" "$SHA_A"

echo "== CI green deploys"
new_env t4
seed_state "$SHA_B"
run_deploy
check "exit 0" test "$RC" -eq 0
check "compose up with args" calls_has "docker compose -p botc_app -f $DDIR/docker-compose.yml up -d --build --remove-orphans"
check "checked out target" calls_has "git -C $DDIR checkout --force --detach $SHA_A"
check "rollback tag made" calls_has "docker image tag botc_app-botc botc_app-botc:rollback"
check "gh queried with per_page" calls_has "per_page=100"
check "deployed_sha written" file_is "$STATE/deployed_sha" "$SHA_A"
check "log written" test -s "$STATE/deploy.log"
check "status prints" bash -c "HOME='$FHOME' EXTRA_PATH='$SHIMS' FAKE='$FAKE' DEPLOY_DIR='$DDIR' bash '$DEPLOY_SH' --status | grep -q 'deployed_sha: $SHA_A'"

echo "== first deploy clones"
new_env t4b
run_deploy
check "cloned" calls_has "git clone"
check "deployed" file_is "$STATE/deployed_sha" "$SHA_A"

echo "== unhealthy -> rollback"
new_env t5
seed_state "$SHA_B"
echo starting >"$FAKE/health"
echo healthy >"$FAKE/health_after_rollback"
run_deploy
check "non-zero exit" test "$RC" -ne 0
check "failed_sha written" file_is "$STATE/failed_sha" "$SHA_A"
check "deployed_sha unchanged" file_is "$STATE/deployed_sha" "$SHA_B"
check "retag rollback image" calls_has "docker image tag botc_app-botc:rollback botc_app-botc"
check "recreate without build" calls_has "up -d --no-build --force-recreate"
check "previous commit checked out" calls_has "checkout --force --detach $SHA_B"
check "rollback logged success" grep -q "rollback succeeded" "$STATE/deploy.log"
: >"$FAKE/calls"
run_deploy
check "bad commit not retried" calls_lacks "docker compose"

echo "== compose build failure -> rollback"
new_env t5b
seed_state "$SHA_B"
: >"$FAKE/compose_fail"
run_deploy
check "non-zero exit" test "$RC" -ne 0
check "failed_sha written" file_is "$STATE/failed_sha" "$SHA_A"
check "rollback attempted" calls_has "--no-build --force-recreate"

echo "== curl failing counts as unhealthy"
new_env t5c
seed_state "$SHA_B"
rm -f "$FAKE/curl_ok"
run_deploy
check "non-zero exit" test "$RC" -ne 0

echo "== lock held"
new_env t6
mkdir -p "$STATE"
( exec 9>"$STATE/lock"; flock 9; sleep 4 ) &
LOCKPID=$!
sleep 0.5
run_deploy
check "exit 0" test "$RC" -eq 0
check "did nothing" calls_lacks "git"
kill "$LOCKPID" 2>/dev/null
wait "$LOCKPID" 2>/dev/null

echo "== dry-run"
new_env t7
run_deploy --dry-run
check "exit 0" test "$RC" -eq 0
check "says would deploy" grep -q "would deploy" <<<"$OUT"
check "no compose" calls_lacks "docker compose"
check "no checkout/clone" calls_lacks "checkout"
check "no clone" calls_lacks "git clone"
check "no state dir" no_file "$STATE"
check "no image tag" calls_lacks "docker image tag"

echo "== force"
new_env t8
seed_state "$SHA_A" "$SHA_A"
run_deploy
check "without force: nothing" calls_lacks "docker compose"
run_deploy --force
check "force: deploys" calls_has "up -d --build"
check "force: deployed_sha" file_is "$STATE/deployed_sha" "$SHA_A"

echo "== DEPLOY_DIR guard"
new_env t9
for bad_dir in "/" "$FHOME" "$FHOME/REPOs/botc_app" "$FHOME/REPOs/botc_app/sub" "$FHOME/REPOs" "" ; do
  : >"$FAKE/calls"
  DEPLOY_DIR_OVERRIDE="$bad_dir" run_deploy
  check "refuses '${bad_dir:-<empty>}'" test "$RC" -ne 0
  check "no git/docker for '${bad_dir:-<empty>}'" bash -c "[ ! -s '$FAKE/calls' ]"
done

echo "== install.sh"
new_env t10
inst() { HOME="$FHOME" PATH="$SHIMS:$PATH" FAKE="$FAKE" bash "$INSTALL_SH" "$@" 2>&1; }
echo "0 1 * * * /usr/bin/other-job" >"$FAKE/crontab"
inst --print >/dev/null
check "--print changes nothing" bash -c "[ \"\$(cat '$FAKE/crontab')\" = '0 1 * * * /usr/bin/other-job' ] && [ ! -e '$FHOME/.local/bin/botc-deploy' ]"
inst >/dev/null
inst >/dev/null
check "exactly one marker line" test "$(grep -c '# botc-deploy' "$FAKE/crontab")" -eq 1
check "cron line format" grep -qxF "*/2 * * * * $FHOME/.local/bin/botc-deploy >/dev/null 2>&1 # botc-deploy" "$FAKE/crontab"
check "other cron line preserved" grep -qF "other-job" "$FAKE/crontab"
check "binary installed executable" test -x "$FHOME/.local/bin/botc-deploy"
check "state dir created" test -d "$STATE"
check "clone created" test -d "$DDIR/.git"
inst --uninstall >/dev/null
check "uninstall removes marker" bash -c "! grep -q 'botc-deploy' '$FAKE/crontab'"
check "uninstall keeps other line" grep -qF "other-job" "$FAKE/crontab"

echo "== log rotation"
new_env t11
mkdir -p "$STATE"
head -c 2000 /dev/zero | tr '\0' x >"$STATE/deploy.log"
seed_state "$SHA_A"
HOME="$FHOME" EXTRA_PATH="$SHIMS" FAKE="$FAKE" DEPLOY_DIR="$DDIR" LOG_MAX_BYTES=1000 bash "$DEPLOY_SH" >/dev/null 2>&1
check "log rotated" test -f "$STATE/deploy.log.1"

echo
echo "deploy tests: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
