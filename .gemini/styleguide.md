# Review guide for botc_app

A small, phone-first companion for in-person Blood on the Clocktower games.
One Storyteller creates a room; players join on their phones and see only their own character.
It is deployed publicly on a home server behind Caddy, so treat every client as untrusted.

## Highest priority

1. **Secret leakage.** A player must never receive another player's character, team, or the
   full assignment list. Only the Storyteller socket may receive `game_started.assignments`.
   Flag any broadcast (`io.to(room)`, `socket.broadcast`) that carries role data.
2. **Authorization.** Storyteller-only events (`start_game`, etc.) must check that the caller
   is that room's Storyteller socket, not just that they know the room code.
3. **Input validation.** Every socket payload must go through the validators in
   `server/app.js` (`validateScript`, `validateName`, `ROOM_CODE_RE`). Watch for missing
   type checks, unbounded strings/arrays, and prototype-pollution keys.
4. **Resource limits.** Keep the caps (rooms, players ≤ 20, characters ≤ 100, payload size,
   rate limits, TTL sweep). Any new per-room or per-socket state needs cleanup on disconnect.
5. **Rate limiting keys on the LAST `X-Forwarded-For` hop** (Caddy appends it). Never the first.
   Limits must stay loose enough for ~20 phones sharing one Wi-Fi IP.

## Scope (community-content rules of the game's publisher)

- No implying the app is official, no monetisation, no app-store packaging.
- Do not grow into a full online-play client, grimoire/script editor, or rules engine;
  flag features that duplicate the official app or Script Tool.
- Do not bundle official artwork or almanac text.

## Testing expectations

- Server changes need Jest tests in `server/tests/` and, for behaviour visible over the
  socket, an eval scenario in `server/evals/scenarios/`.
- Client changes need Vitest tests next to the component.
- Integration tests must use the real `createServer()` factory, never a copy of server logic.

## Style

- CommonJS on the server, ES modules + React function components on the client.
- Keep it simple; prefer small focused changes over new dependencies.
- Don't comment on formatting nits that ESLint already covers.
