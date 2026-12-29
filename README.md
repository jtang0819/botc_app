# Blood on the Clocktower - Web App

A web-based helper for the social deduction board game *Blood on the Clocktower*. One player is the Storyteller (host). The app runs the lobby and secretly deals each player a character. The game itself (nights, days, votes) is played in person.

## Prerequisites

- **Node.js 22** (22.13 or newer; CI and the Docker image use Node 22)
- **npm** (comes with Node.js)
- Optional: **nodemon**, only for `npm run dev` in `server/`. It is not a project dependency, so install it with `npm install -g nodemon`
- Optional: **Docker** with the Compose plugin, to run the container

## Installation

```bash
git clone <repository-url>
cd botc_app
(cd server && npm ci)
(cd client && npm ci)
```

## Starting the App

Build the client, copy it to where the server looks for it, then start the server:

```bash
(cd client && npm run build)
rm -rf server/public && cp -r client/dist server/public
cd server && npm start
```

Open `http://localhost:3001`. The server serves both the page and the socket connection.

### With Docker

```bash
docker compose up --build
```

This serves the app on `http://localhost:3001`, reachable only from the same machine.

### Development

- **Server with auto-reload:** in `server/`, run `npm run dev` (needs nodemon) or `node --watch server.js`.
- **Client dev server:** in `client/`, run `npm run dev` and open `http://localhost:5173`. This is for UI work only. It has no proxy to the game server, so creating and joining rooms doesn't work there. To test a real game, use the build steps above.

## How to Use

### As the Storyteller (Host)

1. Click **Host (Storyteller)** on the home screen
2. Upload a script JSON: the official array format, or `{ "scriptName": ..., "characters": [...] }`. `Contempt.json` in this repo is an example
3. Click **Create Room** and share the 5-character room code
4. When 5-20 players have joined, click **Start Game**. You see everyone's character

The script needs enough characters of each team for the player count. Games of 16 or more use Travellers; if the script has none, the app adds them.

### As a Player

1. Click **Join Game** on the home screen
2. Enter the room code and your name (1-20 characters, unique in the room)
3. Wait for the Storyteller to start the game
4. Your character and its ability appear. Keep them secret

If your phone locks or the Wi-Fi drops, the app rejoins your seat when it reconnects. In the lobby, a seat is held for 5 minutes by default.

## Socket Protocol

The client and server talk over Socket.io. The handlers are in `server/app.js`.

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

After a drop, the client sends `rejoin` with the `token` it got from `room_created` or `join_success`.

## Internal Endpoint

`GET /internal/rooms` returns `{ "playing": N }`, the number of started games with someone still connected. It only answers requests made directly from the server's own machine (in Docker, from inside the container). Everyone else gets a 404.

## Configuration

Server environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3001` | Port to listen on |
| `ALLOWED_ORIGINS` | `allowedOrigins` in `server/app.js` | Comma-separated web origins allowed to connect |
| `RECONNECT_GRACE_MS` | `300000` (5 min) | How long a disconnected member is kept in the lobby |

## Tests

```bash
(cd client && npm run lint && npm test)
(cd server && npm test)
(cd server && npm run eval)      # end-to-end; copy the client build first
bash deploy/test/run-tests.sh
```

## Troubleshooting

- **Can't create or join a room on port 5173:** expected, see [Development](#development). Use `http://localhost:3001`.
- **`nodemon: not found`:** install it globally, or run `node --watch server.js`.
- **Port 3001 in use:** start the server with another port, for example `PORT=3002 npm start`.
- **Dependency problems:** run `npm ci` again in `server/` or `client/`. It reinstalls from the lockfile.

## Project Structure

```
botc_app/
├── server/              # Express + Socket.io backend
│   ├── server.js        # Entry point
│   ├── app.js           # HTTP and socket handlers
│   ├── gameLogic.js     # Team table and character dealing
│   ├── tests/           # Jest tests
│   └── evals/           # End-to-end scenarios
├── client/              # React + Vite frontend
│   └── src/
│       ├── App.jsx
│       ├── StorytellerView.jsx
│       ├── PlayerView.jsx
│       ├── scriptParser.js
│       ├── session.js
│       └── roles.json
├── deploy/              # Deploy script (see deploy/README.md)
├── Dockerfile
└── docker-compose.yml
```

## Development Notes

- Game state is in memory only. A server restart clears all rooms, and rooms expire after 6 hours.
