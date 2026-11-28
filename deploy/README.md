# botc-deploy: pull-based continuous deployment

A small cron job on the home server that deploys `main` of `jtang0819/botc_app`
only after CI has passed on that exact commit.

## How it works

Every 2 minutes `~/.local/bin/botc-deploy` runs:

1. Takes a non-blocking `flock` on `~/.local/state/botc-deploy/lock` (exits if another run is active).
2. Fetches `origin/main` into a dedicated clone, `~/deploy/botc_app` (never the dev checkout).
3. Exits quietly if the commit equals `deployed_sha` (already live) or `failed_sha` (known bad).
4. CI gate: queries the GitHub check-runs API for the commit. All of
   `Client (lint, test, build)`, `Server (tests, coverage, evals, audit)` and
   `Docker build and smoke test` must have a completed run (latest per name) with
   conclusion `success`. Pending or missing: logs "waiting for CI", retries next tick.
   Any failure: records `failed_sha`, never retries that commit.
5. Tags the current image `botc_app-botc:rollback`, checks out the commit
   (`checkout --force --detach`, `clean -fdx`), runs
   `docker compose -p botc_app -f ~/deploy/botc_app/docker-compose.yml up -d --build --remove-orphans`.
6. Waits up to 120 s for the container healthcheck to be `healthy` and
   `curl http://127.0.0.1:3001/` to succeed.
7. Success: writes `deployed_sha`. Failure: writes `failed_sha`, re-tags the rollback
   image, recreates the container with `--no-build`, re-checks health, logs the outcome,
   exits non-zero.

## Safety model

- Pull only. The server makes outbound HTTPS calls to GitHub; it accepts no inbound
  deploy traffic, no webhook, no SSH from CI, no new open port.
- Why no self-hosted Actions runner: the repo is public, so a pull request from a fork
  could run arbitrary code on the box. Here, nothing from a PR ever executes on the server;
  only commits that reached `main` and passed required checks are built.
- CI-gated: deploys require green required checks on the exact SHA.
- Rollback: the previous image is kept as `botc_app-botc:rollback`; a failed deploy restores it.
  Game state is in-memory, so any deploy or rollback drops active rooms.
- The deploy clone is separate from `~/REPOs/botc_app`. The script refuses to run `git clean`
  or checkout if `DEPLOY_DIR` is empty, `/`, `$HOME`, an ancestor of `$HOME`, or inside/equal
  to the dev repo.
- The installed script is a copy in `~/.local/bin`, so a deploy never rewrites the running script.
  Re-run `deploy/install.sh` to update it.
- A commit that never gets all three check runs (for example a path-filtered workflow)
  waits forever. `--force` still requires green CI, so fix the workflow (or re-run it) rather than bypassing the gate.

## Install / uninstall

```bash
bash deploy/install.sh --print       # show what would happen, change nothing
bash deploy/install.sh               # create state dir, clone, copy script, add cron line
bash deploy/install.sh --uninstall   # remove the cron line only (state and clone are kept)
```

Install is idempotent: one crontab line tagged `# botc-deploy`, no duplicates.
Requires `gh` signed in (`~/.local/bin/gh`, token readable from cron: `gh auth status`), git https
credentials, and docker group membership.

First install migrates the live container: until now `botc-app` was built from
`~/REPOs/botc_app`. The deployer uses the same compose project name (`botc_app`), service
(`botc`), and `container_name` (`botc-app`), so the first deploy from `~/deploy/botc_app` replaces
that same container and image (`botc_app-botc`). After that, do not run `docker compose up`
from the dev checkout against production; use a different project name (`-p`) or the dev servers.

## Commands

```bash
botc-deploy --status     # deployed sha, failed sha, origin sha, container health
botc-deploy --dry-run    # fetch + CI gate, print the decision, change nothing
botc-deploy              # run once now (same as cron)
botc-deploy --force      # ignore deployed_sha / failed_sha (still requires green CI)
```

To retry a failed commit: `rm ~/.local/state/botc-deploy/failed_sha` or use `--force`.

Config via environment (defaults in the script): `REPO_URL`, `BRANCH`, `DEPLOY_DIR`, `STATE_DIR`,
`COMPOSE_PROJECT`, `CONTAINER`, `HEALTH_URL`, `HEALTH_TIMEOUT`, `REQUIRED_CHECKS` (`|`-separated).

## Logs and state

`~/.local/state/botc-deploy/`: `deploy.log` (rotated at 1 MB, 3 kept), `deployed_sha`,
`failed_sha`, `lock`. Cron output is discarded; the log file is the record.

## Tests

`bash deploy/test/run-tests.sh` uses fake `docker`, `gh`, `git`, `curl`, `crontab` on PATH and a
temporary HOME. It never touches the real container, crontab or network.
