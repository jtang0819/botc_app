# Owner decisions

One line per decision the factory builds on. Only the owner adds or changes these.

| Decision | Outcome | Used by |
|---|---|---|
| `botc_app-product-direction` | No new gameplay features. Scope is lobby, rejoin and deal; work is fixes, dependencies and hardening | R13 |
| `botc_app-game-content` | No more official text in `roles.json`: no new characters, no longer ability or flavour strings | R14 |
| `botc_app-issue-intake` | Only owner-opened issues, or issues labelled `factory`, become factory tasks | R15 |
| `botc_app-deploy-during-games` | A deploy waits while a game is being played with someone connected | R12 |
| `botc_app-drain-cap` | That wait lasts at most 4 hours, then the deploy goes ahead | R12 |
| `botc_app-capacity-targets` | Today's limits (rooms, players, TTL, rate limits) are the targets | Limits |
