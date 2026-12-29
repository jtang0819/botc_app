# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Blood on the Clocktower** is a web-based implementation of the social deduction board game. One player acts as the Storyteller (host), while others play as townsfolk or demons, trying to deduce who is good and who is evil. Real-time game state is synchronized across players via Socket.io.

## Architecture

The project follows a **monorepo structure** with two main applications:

### Frontend (React + Vite)
- **Location:** `client/`
- **Technology:** React 19, Vite build tool
- **Key feature:** Compiles to `client/dist/` for production
- **Components:**
  - `App.jsx` - Main entry point; handles home screen and routing
  - `StorytellerView.jsx` - Storyteller/host interface
  - `PlayerView.jsx` - Player game interface
  - `roles.json` - Static role definitions
  - `scriptParser.js` - Turns an uploaded script JSON into `{ scriptName, characters }`
  - `session.js` - Keeps the role, room code and rejoin token in `sessionStorage`
- **Styling:** Components use Tailwind class names and `index.css` has `@tailwind` directives, but `tailwindcss` is not a dependency and no build step runs it, so those classes currently have no effect
- **Server communication:** Socket.io client for real-time updates

### Backend (Express.js + Socket.io)
- **Location:** `server/`
- **Technology:** Express.js, Socket.io for WebSocket communication
- **Entry point:** `server.js` - Listens on `PORT` (default 3001)
- **Key modules:**
  - `app.js` - `createServer()` factory: HTTP, Socket.io handlers, validation, rate limits
  - `gameLogic.js` - Team composition and character assignments
- **Behavior:**
  - Manages game rooms via 5-character room codes (`A-Z` and `2-9`, without `I` and `O`)
  - Handles Storyteller and player Socket.io events
  - Serves the built React client from `server/public/` (git-ignored; copy `client/dist/` there)
  - Falls back to `index.html` for SPA routing

### Docker Setup
- **Multi-stage build:** Client is built first, then served alongside the server
- **Node version:** Node 22 (`node:22.23.5-alpine`)
- **Single container:** Both server and client run in one container
- **Port:** 3001 (both client and server), published on `127.0.0.1` only
- **Requires:** Docker with the Compose plugin (`docker compose`)

## Common Commands

### Development

**Prerequisites:** Node 22 (22.13 or newer; CI and Docker use 22) with its bundled npm. `npm run dev` in `server/` also needs `nodemon` on the PATH: it is not in `package.json`, so install it with `npm install -g nodemon` or use `node --watch server.js` instead.

**Run the whole app locally (client and server on one origin):**
```bash
cd client && npm ci && npm run build && rm -rf ../server/public && cp -r dist ../server/public
cd ../server && npm ci && npm start
```
Open `http://localhost:3001`. Rebuild and copy again after client changes.

**Start server with auto-reload:**
```bash
cd server && npm run dev             # needs nodemon
cd server && node --watch server.js  # no extra install
```
Server runs on `http://localhost:3001`.

**Start client dev server:**
```bash
cd client && npm run dev
```
Client runs on `http://localhost:5173` with Vite HMR. This is UI-only: the client calls `io()` with no URL, so it connects to the page's own origin, and `vite.config.js` has no `/socket.io` proxy to port 3001. Creating and joining rooms doesn't work from this port.

### Testing & Linting

**Run server tests:**
```bash
cd server && npm test
```
Tests are in `server/tests/*.test.js`. Jest is configured with 15-second timeout. Integration tests use the real `createServer()` factory from `server/app.js`.

**Run end-to-end evals:**
```bash
cd server && npm run eval            # all scenarios
cd server && npm run eval -- names   # one scenario
```
Evals live in `server/evals/`. Each scenario spawns the real `node server.js` on a random port (never 3001) and drives it with socket.io clients: happy path, abuse/crash resistance, rate limits, spoofed X-Forwarded-For, lobby cleanup, HTTP headers, live-game count. Every phase of work must add tests and evals and keep both green.

**Run client tests:**
```bash
cd client && npm test
```
Vitest with jsdom; tests are in `client/src/*.test.{js,jsx}`.

**Run deploy script tests:**
```bash
bash deploy/test/run-tests.sh
```

**Lint client code:**
```bash
cd client && npm run lint
```
ESLint config in `client/eslint.config.js` includes React hooks and refresh plugins.

### Building

**Build client for production:**
```bash
cd client && npm run build
```
Output goes to `client/dist/`.

**Build Docker image and run:**
```bash
docker compose up --build
```
Uses `docker-compose.yml` to orchestrate the container.

### Factory contract

`.factory/verbs setup|test|lint|build|health|smoke` wraps the commands above (`health` checks port 3001, `smoke` needs docker and never touches the live compose project). `.factory/intake.js` decides which GitHub issues become factory tasks. Both are tested by `server/tests/factory_*.test.js`.

### Dependencies

**Install/update dependencies:**
```bash
# Server
cd server && npm install

# Client
cd client && npm install
```

Use `npm ci` in CI/CD pipelines for deterministic installs (locks to `package-lock.json`).

## Key Code Patterns

### Socket.io Events

All handlers are in `server/app.js`. This table lists every application event; update it when the protocol changes.

Client → server:

| Event | Payload | Sent by | Success reply | Failure reply |
|---|---|---|---|---|
| `create_room` | `{ scriptName?, characters: [{ id, name, team }] }` | Storyteller | `room_created` | `error` |
| `join_room` | `{ roomCode, playerName }` | Player | `join_success`; the Storyteller gets `players_updated` | `error` |
| `start_game` | `{ roomCode }` | Storyteller | `game_started`; each player gets `receive_character` | `error` |
| `rejoin` | `{ roomCode, token }` | Either | `rejoin_success`; if a player rejoined, the Storyteller gets `players_updated` | `rejoin_failed`, or `error` if rate limited |
| `leave_room` | `{}` (ignored) | Either | `left_room`; if a player left, the Storyteller gets `players_updated`; if the Storyteller left, the players get `room_closed` | `error` if rate limited |

Server → client:

| Event | Payload | Sent to |
|---|---|---|
| `room_created` | `{ roomCode, token }` | Storyteller |
| `join_success` | `{ roomCode, script, token }` | The joining player |
| `players_updated` | `[{ id, name, connected }]` | Storyteller |
| `receive_character` | `{ character: { id, name, team } }` | Each player, own character only |
| `game_started` | `{ assignments: [{ playerName, character }] }` | Storyteller |
| `rejoin_success` | Storyteller: `{ role, roomCode, players, assignments\|null }`; player: `{ role, roomCode, script, character\|null }` | The rejoining socket |
| `rejoin_failed` | `{ reason }` | The rejoining socket |
| `left_room` | `{}` | The leaving socket |
| `room_closed` | `{ reason }` | Sockets removed from a room they didn't choose to leave |
| `error` | A plain string, not an object | The socket whose request failed |

Limits per client IP (`DEFAULTS.limits` in `server/app.js`): `create_room` 5/min, `join_room` and `rejoin` 60/min combined, all events 300 per 10 s. Going over a limit sends `error`.

### Internal HTTP endpoint

`GET /internal/rooms` returns `{ "playing": N }`: started games with at least one member (Storyteller or player) connected. It is a read-only signal so a deploy can wait for live games. It answers only a direct loopback request, i.e. from inside the container. Any other peer, or any request with a proxy header (`X-Forwarded-*`, `CF-*`, ...), gets 404. The check uses `req.socket.remoteAddress`; never use `req.ip`, which follows `X-Forwarded-For`.

### Key event flows

1. **Storyteller creates a game:**
   - Client emits `create_room` with script data
   - Server responds with `room_created` containing a room code and a rejoin `token`

2. **Players join:**
   - Client emits `join_room` with room code and player name
   - Server notifies storyteller with `players_updated`

3. **Game starts:**
   - Storyteller emits `start_game`
   - Server calls `buildAssignments()` from `gameLogic.js`
   - Server sends `receive_character` to each player with their assigned role, and `game_started` with the full list to the storyteller

4. **Rejoin / grace period:** `room_created` and `join_success` include a `token`. After a drop (phone lock, Wi-Fi blip) the client emits `rejoin { roomCode, token }` from its new socket; the server replies `rejoin_success` (storyteller: `{ role, roomCode, players, assignments|null }`; player: `{ role, roomCode, script, character|null }`) or `rejoin_failed { reason }`. In a waiting room a disconnected member is kept for `reconnectGraceMs` (env `RECONNECT_GRACE_MS`, default 5 min) before removal (a storyteller timeout closes the room); in a playing room they are only marked disconnected until the TTL sweep. `players_updated` is `[{ id, name, connected }]`.
5. **Leaving / closing:** `leave_room {}` is always acked with `left_room {}` (storyteller deletes the room; waiting-room player is removed; playing-room player is kept, marked disconnected). Rooms ending (storyteller left, expired, replaced, or seat opened on another device) send `room_closed { reason }`, not `error`.

### Game Logic

- **TEAM_COMPOSITION:** Predefined team breakdowns for player counts 5–20 (travellers for 16+)
- **buildAssignments():** Randomly shuffles characters and assigns them to players based on team composition
- **shuffle():** Utility for Fisher-Yates shuffling

## File Structure Reference

```
botc_app/
├── server/                 # Express backend
│   ├── server.js          # Entry point (port, process error handlers)
│   ├── app.js             # createServer(): HTTP, Socket.io handlers
│   ├── gameLogic.js       # Team composition, assignments
│   ├── tests/             # Jest test files
│   ├── evals/             # End-to-end scenarios
│   ├── public/            # Copied client build (git-ignored)
│   ├── package.json
│   └── node_modules/
├── client/                # React frontend
│   ├── src/
│   │   ├── App.jsx        # Home screen, routing
│   │   ├── StorytellerView.jsx
│   │   ├── PlayerView.jsx
│   │   ├── scriptParser.js # Script JSON parsing
│   │   ├── session.js     # Rejoin session storage
│   │   ├── roles.json     # Role definitions
│   │   ├── main.jsx       # React entry point
│   │   └── index.css      # Global styles
│   ├── dist/              # Build output
│   ├── index.html
│   ├── vite.config.js
│   ├── eslint.config.js
│   ├── package.json
│   └── node_modules/
├── deploy/                # Pull-based deploy script and tests
├── .github/workflows/ci.yml # CI
├── Dockerfile             # Multi-stage Docker build
├── docker-compose.yml     # Container orchestration
├── README.md
└── CLAUDE.md
```

## Development Notes

- The Docker image combines the built client and server; for local development, see "Development" above
- HTTP and Socket.io CORS use an origin allowlist: `ALLOWED_ORIGINS` (comma-separated), defaulting to `allowedOrigins` in `server/app.js`. Socket.io also accepts same-origin requests
- Game state is stored in-memory; it resets on server restart
- Test files use Jest with `forceExit` flag; tests that create servers must clean up properly
