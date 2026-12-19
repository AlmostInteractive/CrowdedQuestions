# CrowdedQuestions
NodeJS + Express API and game server for CrowdedQuestions.com


## Multiplayer design

All game state lives on the server (`game-master/room.js`). Browsers are display-only.

- **Identity survives disconnects.** Each browser tab keeps a random token (sessionStorage) and sends it, with the room id, when connecting. A dropped connection holds the player's place for a grace period (`CQ_GRACE_SECONDS`, default 90). Reconnecting with the same token resumes the same player and screen.
- **Server-driven views.** After every change the server sends each connected player a `view` (HTML, only when their screen changes) and an `update` (full snapshot of players, readiness, guesses, timer). Both are idempotent, so a reconnect only needs them sent again.
- **Rooms are isolated.** Every socket event runs inside a try/catch scoped to its room, and the process logs rather than dies on uncaught errors.
- **Self-cleaning.** Rooms with nobody connected for `CQ_ROOM_IDLE_MINUTES` (default 10) are closed.
- **Questions** come from MySQL when `mysql_user`/`mysql_database` are set, otherwise (or if the DB is down) from a built-in list.

Other settings: `CQ_RESULTS_SECONDS` (default 15), `PORT`. Run the tests with `npm test`.
