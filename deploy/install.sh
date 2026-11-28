#!/usr/bin/env bash
# Installs botc-deploy for the current user. Idempotent.
#   install.sh             install / update
#   install.sh --print     show what would be done, change nothing
#   install.sh --uninstall remove the cron line (keeps state, clone and binary)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_URL="${REPO_URL:-https://github.com/jtang0819/botc_app.git}"
DEPLOY_DIR="${DEPLOY_DIR:-$HOME/deploy/botc_app}"
STATE_DIR="${STATE_DIR:-$HOME/.local/state/botc-deploy}"
BIN="$HOME/.local/bin/botc-deploy"
MARKER="# botc-deploy"
CRON_LINE="*/2 * * * * $BIN >/dev/null 2>&1 $MARKER"

mode=install
case "${1:-}" in
  "") ;;
  --print) mode=print ;;
  --uninstall) mode=uninstall ;;
  *)
    echo "usage: install.sh [--print|--uninstall]" >&2
    exit 2
    ;;
esac

current_cron() { crontab -l 2>/dev/null || true; }
cron_without_ours() { current_cron | grep -vF "$MARKER" || true; }

if [ "$mode" = print ]; then
  echo "would create $STATE_DIR"
  if [ -d "$DEPLOY_DIR/.git" ]; then
    echo "$DEPLOY_DIR already cloned"
  else
    echo "would clone $REPO_URL into $DEPLOY_DIR"
  fi
  echo "would copy $HERE/botc-deploy.sh to $BIN"
  echo "would ensure this crontab line (exactly once):"
  echo "  $CRON_LINE"
  exit 0
fi

if [ "$mode" = uninstall ]; then
  new_cron="$(cron_without_ours)"
  printf "%s\n" "$new_cron" | crontab -
  echo "removed botc-deploy cron line (state in $STATE_DIR and $DEPLOY_DIR left in place)"
  exit 0
fi

mkdir -p "$STATE_DIR" "$(dirname "$BIN")" "$(dirname "$DEPLOY_DIR")"
if [ ! -d "$DEPLOY_DIR/.git" ]; then
  git clone "$REPO_URL" "$DEPLOY_DIR"
fi
# Copy (not symlink) so a deploy that updates the clone never rewrites the running script.
install -m 0755 "$HERE/botc-deploy.sh" "$BIN.new"
mv -f "$BIN.new" "$BIN"
new_cron="$(cron_without_ours)"
{
  [ -n "$new_cron" ] && printf '%s\n' "$new_cron"
  echo "$CRON_LINE"
} | crontab -
echo "installed $BIN and cron entry (every 2 min). Try: botc-deploy --status ; botc-deploy --dry-run"
