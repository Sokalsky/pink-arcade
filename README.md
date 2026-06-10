# 🌸 Pink Arcade

One site for all the games. A single Node service hosts the main menu, every
game, shared accounts, and one Postgres database.

| Route | What |
|---|---|
| `/` | Hub: login/register, game picker, cross-game profile, leaderboards |
| `/euchre/` | **Euchre** — trick-taking for 2–4 humans + bots (socket namespace `/euchre`) |
| `/bugger/` | **Bugger Bridge** — Oh-Hell variant with the learning AI (socket namespace `/bugger`) |
| `/film/` | **Ms. Wheeler's Movie Grid** — solo movie puzzle (REST only, tables `movies`, `puzzles`, `puzzle_*`, `movie_clues`) |

## How it fits together

- **One login everywhere.** Accounts live in the shared `users` table (bcrypt + JWT).
  Both game clients read the same `arcade_token`; Bugger Bridge no longer asks for
  a name — you play as your account, and the server enforces a stable
  `user-<id>` identity so BB stats accumulate on one player row.
- **One database.** Euchre tables are prefixed `euchre_*`. Bugger Bridge keeps its
  ORIGINAL table names (`players`, `games`, `rounds`, `card_plays`, …) so an
  existing BB database — including all accumulated AI learning data — keeps
  working untouched. Schemas auto-create/migrate on boot.
- **Pink + dark everywhere.** Pink is the default; every screen has a toggle.
  The choice is shared site-wide via `arcade_theme` in localStorage.
- **BB client** is React/Vite, built to `public/bugger/` (committed, so deploys
  don't require a client build). Rebuild after editing: `npm run build:bb`.
- **Friends & invites.** Request/accept friendships, see who's online, and invite
  friends from any game lobby — online friends get a live popup with a Join
  button; offline friends see the invite on the hub when they log in.
- **Pause & resume.** Any seated player can pause a Euchre game — bots freeze and
  the table locks until someone resumes. Euchre games are saved to the database
  after every move, so they survive server restarts (they come back paused;
  resume from the hub's "Your active games"). Bugger Bridge has always saved
  continuously — its games are resumable for 24h by rejoining the room.

## Deploy on Railway (important: reuse the BB database!)

The whole point of the shared DB is keeping Bugger Bridge's learning data. Do
this inside your **existing Bugger Bridge Railway project**:

1. Push this repo to GitHub.
2. Open the existing BB project in Railway (the one that owns the BB Postgres).
3. **+ Create → GitHub Repo** → pick this repo. This adds the arcade as a new
   service next to the existing Postgres.
4. On the new service → **Variables**:
   - `DATABASE_URL` = reference → the existing **Postgres → DATABASE_URL**
   - `JWT_SECRET` = a long random string (`openssl rand -hex 32`)
5. **Settings → Networking → Generate Domain.**
6. Verify: the deploy logs should show `[db] connected to Postgres (shared pool)`
   and `[bugger] database ready`. Open `/` → log in → both games playable, and
   the BB leaderboard shows your existing players.
7. Once happy, **delete the old BB server + BB client services** (NOT the
   Postgres!) and the separate pink-euchre project/database.

> Heads-up: euchre history starts fresh (new `euchre_*` tables) and everyone
> re-registers once — accounts are new. BB's learning data and player stats carry over.

## Run locally

```bash
npm install
npm start            # http://localhost:3000 — in-memory store, BB learning disabled
# with a real database:
DATABASE_URL=postgres://... JWT_SECRET=dev npm start
```

## Tests — `EUCHRE_FAST=1 npm test` (21 tests)

- `test/engine.test.js` — 17 Euchre rules tests + 300-game bot simulation
- `test/integration.test.js` — full Euchre game over websockets vs in-process
  Postgres (pg-mem, production SQL); disconnect/auto-play/reconnect
- `test/bugger.test.js` — BB smoke test: account identity, lobby, AI seats,
  bidding, first trick, REST API, and BB + euchre tables coexisting in one DB
- `test/client.test.js` — real Euchre UI in jsdom plays a complete game

(jsdom is fetched on demand: `npm install --no-save jsdom` before testing.)

## Layout

```
server/
  index.js        boots express + socket.io, mounts everything
  db.js           shared pool, users + euchre_* schema, memory fallback
  auth.js         register/login/JWT + socket middleware
  hub.js          /api/games-list, /api/profile, /api/leaderboards
  euchre/         engine, bot, rooms, REST routes
  bugger/         BB server as a mountable module (game logic, learning AI,
                  data collector, game-state persistence, simulations)
public/
  index.html ...  hub UI
  euchre/         euchre client (vanilla, no build)
  bugger/         built BB client (committed)
client-bb/        BB React source — npm run build:bb to rebuild public/bugger
test/
```

## Movie Grid notes

- Gameplay works with or without the database: with no rows it falls back to the
  seed file `public/film/data/puzzles.json`; with a clue bank it generates fresh
  puzzles and tracks play history/solves.
- The Library admin page (`/film/library.html`) and all import/enrich endpoints
  require a site login (plus `x-import-token` if `IMPORT_TOKEN` is set).
- Actor headshot / metadata enrichment uses `TMDB_API_KEY` or
  `TMDB_READ_ACCESS_TOKEN` env vars if you set them on the Railway service.
- **If your old FilmGame deployment has an imported clue bank**, its data lives
  in that project's Postgres. Either re-import via the Library page, or pg_dump
  the `movies`, `puzzles`, `puzzle_plays`, `puzzle_solves`, `movie_clues` tables
  into the arcade database before deleting the old project.

## Adding the next game

1. `server/<game>/` — engine + a `mount<Game>({ hostApp, namespace })`
2. `io.of('/<game>')` + `socketAuth()` in `server/index.js`
3. Prefix its tables `<game>_*` in the shared DB
4. Client under `public/<game>/` reading `arcade_token` / `arcade_theme`
5. Add an entry to `GAMES` in `server/hub.js` — it appears on the menu

## Environment variables

| var | required | purpose |
|---|---|---|
| `DATABASE_URL` | production | the shared Postgres (BB's existing one) |
| `JWT_SECRET` | production | signs login tokens |
| `PORT` | auto | injected by Railway |
| `PGSSL` | optional | `1` forces SSL to Postgres |
| `EUCHRE_FAST` | tests only | collapses euchre pacing delays |
