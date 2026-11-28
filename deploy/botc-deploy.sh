#!/usr/bin/env bash
# botc-deploy: pull-based, CI-gated continuous deployment for botc_app.
# Meant to run from cron every couple of minutes. See deploy/README.md.
#
# Usage: botc-deploy [--dry-run] [--force] [--status]
set -euo pipefail

# cron has a minimal PATH; set it explicitly (no nvm needed). EXTRA_PATH is for tests.
PATH="${EXTRA_PATH:+$EXTRA_PATH:}$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
export PATH
export GIT_TERMINAL_PROMPT=0

REPO_URL="${REPO_URL:-https://github.com/jtang0819/botc_app.git}"
BRANCH="${BRANCH:-main}"
DEPLOY_DIR="${DEPLOY_DIR-$HOME/deploy/botc_app}" # empty is refused by the guard
STATE_DIR="${STATE_DIR:-$HOME/.local/state/botc-deploy}"
DEV_REPO="${DEV_REPO:-$HOME/REPOs/botc_app}"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-botc_app}"
CONTAINER="${CONTAINER:-botc-app}"
IMAGE="${IMAGE:-${COMPOSE_PROJECT}-botc}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3001/}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-3}"
REQUIRED_CHECKS="${REQUIRED_CHECKS:-Client (lint, test, build)|Server (tests, coverage, evals, audit)|Docker build and smoke test}"
LOG_MAX_BYTES="${LOG_MAX_BYTES:-1048576}"

DRY_RUN=0
FORCE=0
STATUS=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --force) FORCE=1 ;;
    --status) STATUS=1 ;;
    -h | --help)
      echo "Usage: botc-deploy [--dry-run] [--force] [--status]"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

LOG_FILE="$STATE_DIR/deploy.log"

log() {
  local line
  line="$(date '+%Y-%m-%d %H:%M:%S') $*"
  echo "$line"
  if [ "$DRY_RUN" -eq 0 ] && [ "$STATUS" -eq 0 ] && [ -d "$STATE_DIR" ]; then
    echo "$line" >>"$LOG_FILE"
  fi
}

rotate_log() {
  [ -f "$LOG_FILE" ] || return 0
  local size
  size="$(stat -c %s "$LOG_FILE" 2>/dev/null || echo 0)"
  [ "$size" -gt "$LOG_MAX_BYTES" ] || return 0
  rm -f "$LOG_FILE.3"
  [ -f "$LOG_FILE.2" ] && mv "$LOG_FILE.2" "$LOG_FILE.3"
  [ -f "$LOG_FILE.1" ] && mv "$LOG_FILE.1" "$LOG_FILE.2"
  mv "$LOG_FILE" "$LOG_FILE.1"
}

canon() { realpath -m -- "$1"; }

# Refuse to run git clean/checkout in anything that could be a real working tree.
guard_deploy_dir() {
  local d home dev
  if [ -z "$DEPLOY_DIR" ]; then
    echo "refusing: DEPLOY_DIR is empty" >&2
    return 1
  fi
  d="$(canon "$DEPLOY_DIR")"
  home="$(canon "$HOME")"
  dev="$(canon "$DEV_REPO")"
  case "$d" in
    / | /home | /root | /usr | /etc | /var | /srv | /tmp | "$home" | "$dev")
      echo "refusing: DEPLOY_DIR '$d' is a dangerous path" >&2
      return 1
      ;;
  esac
  # must not be an ancestor of HOME or of the dev checkout, nor inside the dev checkout
  case "$home/" in "$d"/*)
    echo "refusing: DEPLOY_DIR '$d' contains HOME" >&2
    return 1
    ;;
  esac
  case "$dev/" in "$d"/*)
    echo "refusing: DEPLOY_DIR '$d' contains the dev repo" >&2
    return 1
    ;;
  esac
  case "$d/" in "$dev"/*)
    echo "refusing: DEPLOY_DIR '$d' is inside the dev repo" >&2
    return 1
    ;;
  esac
  return 0
}

slug_from_url() {
  local u="${REPO_URL%.git}"
  u="${u%/}"
  local repo="${u##*/}"
  local rest="${u%/*}"
  local owner="${rest##*[/:]}"
  echo "$owner/$repo"
}

read_state() { [ -f "$STATE_DIR/$1" ] && cat "$STATE_DIR/$1" || true; }

container_health() {
  local h
  h="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}-nohealthcheck{{end}}' "$CONTAINER" 2>/dev/null)" || h="missing"
  echo "${h:-missing}"
}

remote_sha() {
  if [ -d "$DEPLOY_DIR/.git" ]; then
    git -C "$DEPLOY_DIR" ls-remote origin "refs/heads/$BRANCH" 2>/dev/null | awk '{print $1; exit}'
  else
    git ls-remote "$REPO_URL" "refs/heads/$BRANCH" 2>/dev/null | awk '{print $1; exit}'
  fi
}

if [ "$STATUS" -eq 1 ]; then
  echo "deployed_sha: $(read_state deployed_sha)"
  echo "failed_sha:   $(read_state failed_sha)"
  echo "origin_sha:   $(remote_sha || true)"
  echo "container:    $CONTAINER $(container_health)"
  exit 0
fi

guard_deploy_dir || exit 3

if [ "$DRY_RUN" -eq 0 ]; then
  mkdir -p "$STATE_DIR"
  rotate_log
  exec 9>"$STATE_DIR/lock"
  if ! flock -n 9; then
    exit 0
  fi
fi

# ---- fetch -----------------------------------------------------------------
if [ "$DRY_RUN" -eq 1 ] && [ ! -d "$DEPLOY_DIR/.git" ]; then
  TARGET="$(git ls-remote "$REPO_URL" "refs/heads/$BRANCH" | awk '{print $1; exit}')"
else
  if [ ! -d "$DEPLOY_DIR/.git" ]; then
    log "cloning $REPO_URL into $DEPLOY_DIR"
    mkdir -p "$(dirname "$DEPLOY_DIR")"
    git clone --quiet "$REPO_URL" "$DEPLOY_DIR"
  fi
  if ! git -C "$DEPLOY_DIR" fetch --quiet origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"; then
    log "git fetch failed; will retry next run"
    exit 0
  fi
  TARGET="$(git -C "$DEPLOY_DIR" rev-parse "refs/remotes/origin/$BRANCH")"
fi
if [ -z "${TARGET:-}" ]; then
  log "could not determine origin/$BRANCH sha"
  exit 0
fi

DEPLOYED="$(read_state deployed_sha)"
FAILED="$(read_state failed_sha)"

if [ "$FORCE" -eq 0 ]; then
  [ "$TARGET" = "$DEPLOYED" ] && exit 0
  [ "$TARGET" = "$FAILED" ] && exit 0
fi

SHORT="${TARGET:0:7}"

# ---- CI gate ---------------------------------------------------------------
SLUG="$(slug_from_url)"
if ! RUNS="$(gh api --paginate "repos/$SLUG/commits/$TARGET/check-runs?per_page=100" \
  --jq '.check_runs[] | [.id, .name, .status, (.conclusion // "")] | @tsv' 2>&1)"; then
  # gh's token lives in the desktop keyring, which cron may not reach. The repo is
  # public, so fall back to the unauthenticated API (60 req/h is plenty here).
  GH_ERR="$(echo "$RUNS" | head -c 200)"
  if ! RUNS="$(curl -fsS --max-time 15 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$SLUG/commits/$TARGET/check-runs?per_page=100" |
    jq -r '.check_runs[] | [.id, .name, .status, (.conclusion // "")] | @tsv')"; then
    log "CI status lookup failed for $SHORT (will retry): gh: $GH_ERR"
    exit 0
  fi
fi

CI_STATE="ok"
CI_DETAIL=""
IFS='|' read -r -a REQ <<<"$REQUIRED_CHECKS"
for name in "${REQ[@]}"; do
  # latest run (highest id) for this exact check name
  line="$(printf '%s\n' "$RUNS" | awk -F'\t' -v n="$name" '$2 == n && $1+0 >= best { best = $1+0; l = $0 } END { print l }')"
  if [ -z "$line" ]; then
    [ "$CI_STATE" = "failed" ] || CI_STATE="pending"
    CI_DETAIL="$CI_DETAIL [$name: missing]"
    continue
  fi
  status="$(printf '%s' "$line" | cut -f3)"
  conclusion="$(printf '%s' "$line" | cut -f4)"
  if [ "$status" != "completed" ]; then
    [ "$CI_STATE" = "failed" ] || CI_STATE="pending"
    CI_DETAIL="$CI_DETAIL [$name: $status]"
  elif [ "$conclusion" != "success" ]; then
    CI_STATE="failed"
    CI_DETAIL="$CI_DETAIL [$name: $conclusion]"
  fi
done

if [ "$CI_STATE" = "failed" ]; then
  log "CI failed for $SHORT:$CI_DETAIL"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "dry-run: would mark $SHORT as failed and not deploy"
  else
    echo "$TARGET" >"$STATE_DIR/failed_sha"
  fi
  exit 0
fi
if [ "$CI_STATE" = "pending" ]; then
  log "waiting for CI on $SHORT:$CI_DETAIL"
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  log "dry-run: CI green for $SHORT; would deploy (currently deployed: ${DEPLOYED:-none})"
  exit 0
fi

# ---- deploy ----------------------------------------------------------------
log "deploying $SHORT (previous: ${DEPLOYED:0:7})"

if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker image tag "$IMAGE" "$IMAGE:rollback"
  HAVE_ROLLBACK=1
else
  HAVE_ROLLBACK=0
  log "no existing image $IMAGE; rollback unavailable"
fi

compose() { docker compose -p "$COMPOSE_PROJECT" -f "$DEPLOY_DIR/docker-compose.yml" "$@"; }

wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) h
  while :; do
    h="$(container_health)"
    case "$h" in
      healthy | running-nohealthcheck)
        if curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" 2>/dev/null; then
          return 0
        fi
        ;;
    esac
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep "$HEALTH_INTERVAL"
  done
}

deploy_ok=1
{
  git -C "$DEPLOY_DIR" checkout --force --detach "$TARGET" &&
    git -C "$DEPLOY_DIR" clean -fdxq &&
    compose up -d --build --remove-orphans &&
    wait_healthy
} >>"$LOG_FILE" 2>&1 || deploy_ok=0

if [ "$deploy_ok" -eq 1 ]; then
  echo "$TARGET" >"$STATE_DIR/deployed_sha"
  log "deploy of $SHORT succeeded"
  exit 0
fi

log "deploy of $SHORT FAILED (see $LOG_FILE); marking bad"
echo "$TARGET" >"$STATE_DIR/failed_sha"

if [ "$HAVE_ROLLBACK" -eq 1 ]; then
  log "rolling back to previous image"
  rb=1
  {
    docker image tag "$IMAGE:rollback" "$IMAGE"
    if [ -n "$DEPLOYED" ]; then
      git -C "$DEPLOY_DIR" checkout --force --detach "$DEPLOYED" || true
    fi
    compose up -d --no-build --force-recreate
    wait_healthy
  } >>"$LOG_FILE" 2>&1 || rb=0
  if [ "$rb" -eq 1 ]; then
    log "rollback succeeded; previous version is serving"
  else
    log "ROLLBACK FAILED; $CONTAINER needs manual attention"
  fi
else
  log "no rollback image; $CONTAINER needs manual attention"
fi
exit 1
