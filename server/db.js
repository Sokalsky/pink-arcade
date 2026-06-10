/**
 * Shared data layer for the arcade.
 *  - One pg Pool for the whole site (hub + euchre + bugger bridge).
 *  - The `users` table is shared by all games (one login everywhere).
 *  - Euchre tables are prefixed euchre_*.
 *  - Bugger Bridge keeps its ORIGINAL table names (players, games, rounds,
 *    card_plays, ...) so an existing BB database — and all its accumulated
 *    AI learning data — keeps working untouched.
 *  - Falls back to an in-memory store for local dev without a database.
 */
import pg from 'pg';
import { setPool as setBuggerPool } from './bugger/db.js';

const { Pool } = pg;

const EUCHRE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS euchre_games (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'playing',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  winning_team INT,
  team0_score INT NOT NULL DEFAULT 0,
  team1_score INT NOT NULL DEFAULT 0,
  hands_played INT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS euchre_game_players (
  game_id INT NOT NULL REFERENCES euchre_games(id),
  seat INT NOT NULL,
  team INT NOT NULL,
  user_id INT REFERENCES users(id),
  display_name TEXT NOT NULL,
  is_bot BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (game_id, seat)
);
CREATE TABLE IF NOT EXISTS euchre_game_events (
  id SERIAL PRIMARY KEY,
  game_id INT NOT NULL REFERENCES euchre_games(id),
  hand_number INT,
  seq INT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export function makeSharedPool() {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const ssl = /sslmode=require/.test(url) || /proxy\.rlwy\.net/.test(url) || process.env.PGSSL === '1'
    ? { rejectUnauthorized: false } : undefined;
  const pool = new Pool({ connectionString: url, ssl, max: 10 });
  pool.on('error', (e) => console.error('[db] pool error', e.message));
  return pool;
}

export function createPgStore(pool) {
  const q = (text, params) => pool.query(text, params);
  return {
    kind: 'postgres',
    async init() {
      for (const stmt of EUCHRE_SCHEMA.split(';')) {
        const s = stmt.trim();
        if (s) await q(s);
      }
    },
    async createUser(username, passwordHash) {
      const r = await q(
        'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username, created_at',
        [username, passwordHash]
      );
      return r.rows[0];
    },
    async getUserByUsername(username) {
      const r = await q('SELECT * FROM users WHERE username = $1', [username]);
      return r.rows[0] || null;
    },
    async getUserById(id) {
      const r = await q('SELECT id, username, created_at FROM users WHERE id = $1', [id]);
      return r.rows[0] || null;
    },
    async touchLogin(id) {
      await q('UPDATE users SET last_login_at = now() WHERE id = $1', [id]);
    },
    async createGame(code) {
      const r = await q('INSERT INTO euchre_games (code) VALUES ($1) RETURNING id', [code]);
      return r.rows[0].id;
    },
    async addGamePlayers(gameId, players) {
      for (const p of players) {
        await q(
          'INSERT INTO euchre_game_players (game_id, seat, team, user_id, display_name, is_bot) VALUES ($1,$2,$3,$4,$5,$6)',
          [gameId, p.seat, p.team, p.userId || null, p.name, !!p.isBot]
        );
      }
    },
    async recordEvents(gameId, rows) {
      for (const e of rows) {
        await q(
          'INSERT INTO euchre_game_events (game_id, hand_number, seq, event_type, payload) VALUES ($1,$2,$3,$4,$5)',
          [gameId, e.handNumber, e.seq, e.type, JSON.stringify(e.payload)]
        );
      }
    },
    async finishGame(gameId, winningTeam, s0, s1, hands) {
      await q(
        "UPDATE euchre_games SET status='finished', finished_at=now(), winning_team=$2, team0_score=$3, team1_score=$4, hands_played=$5 WHERE id=$1",
        [gameId, winningTeam, s0, s1, hands]
      );
    },
    async abandonGame(gameId, s0, s1, hands) {
      await q(
        "UPDATE euchre_games SET status='abandoned', finished_at=now(), team0_score=$2, team1_score=$3, hands_played=$4 WHERE id=$1",
        [gameId, s0, s1, hands]
      );
    },
    async recentGames(limit) {
      const r = await q('SELECT * FROM euchre_games ORDER BY started_at DESC, id DESC LIMIT $1', [limit]);
      return attachPlayers(q, r.rows);
    },
    async userGames(userId, limit) {
      const r = await q(
        `SELECT g.* FROM euchre_games g
         JOIN euchre_game_players gp ON gp.game_id = g.id
         WHERE gp.user_id = $1
         ORDER BY g.started_at DESC, g.id DESC LIMIT $2`,
        [userId, limit]
      );
      return attachPlayers(q, r.rows);
    },
    async leaderboard() {
      const r = await q(
        `SELECT u.id, u.username,
                SUM(CASE WHEN g.status = 'finished' THEN 1 ELSE 0 END) AS games,
                SUM(CASE WHEN g.status = 'finished' AND g.winning_team = gp.team THEN 1 ELSE 0 END) AS wins
         FROM users u
         JOIN euchre_game_players gp ON gp.user_id = u.id
         JOIN euchre_games g ON g.id = gp.game_id
         GROUP BY u.id, u.username
         ORDER BY wins DESC, games ASC`
      );
      return r.rows.map((row) => ({
        id: row.id, username: row.username,
        games: Number(row.games), wins: Number(row.wins),
      })).filter((row) => row.games > 0);
    },
    async listUsers() {
      const r = await q('SELECT id, username, created_at, last_login_at FROM users ORDER BY id');
      return r.rows;
    },
    async getGameDetail(id) {
      const g = await q('SELECT * FROM euchre_games WHERE id = $1', [id]);
      if (!g.rows[0]) return null;
      const games = await attachPlayers(q, g.rows);
      const ev = await q(
        'SELECT hand_number, seq, event_type, payload, created_at FROM euchre_game_events WHERE game_id = $1 ORDER BY seq',
        [id]
      );
      return Object.assign({}, games[0], { events: ev.rows });
    },
  };
}

async function attachPlayers(q, games) {
  const out = [];
  for (const g of games) {
    const p = await q(
      'SELECT seat, team, user_id, display_name, is_bot FROM euchre_game_players WHERE game_id = $1 ORDER BY seat',
      [g.id]
    );
    out.push(Object.assign({}, g, { players: p.rows }));
  }
  return out;
}

// ---------- in-memory fallback (local dev without Postgres) ----------
export function createMemStore() {
  const users = [];
  const games = [];
  const gamePlayers = [];
  const gameEvents = [];
  let userId = 0, gameId = 0;
  return {
    kind: 'memory',
    async init() {},
    async createUser(username, passwordHash) {
      if (users.some((u) => u.username === username)) {
        const err = new Error('duplicate'); err.code = '23505'; throw err;
      }
      const u = { id: ++userId, username, password_hash: passwordHash, created_at: new Date(), last_login_at: null };
      users.push(u);
      return { id: u.id, username: u.username, created_at: u.created_at };
    },
    async getUserByUsername(username) { return users.find((u) => u.username === username) || null; },
    async getUserById(id) {
      const u = users.find((x) => x.id === id);
      return u ? { id: u.id, username: u.username, created_at: u.created_at } : null;
    },
    async touchLogin(id) { const u = users.find((x) => x.id === id); if (u) u.last_login_at = new Date(); },
    async createGame(code) {
      const g = {
        id: ++gameId, code, status: 'playing', started_at: new Date(), finished_at: null,
        winning_team: null, team0_score: 0, team1_score: 0, hands_played: 0,
      };
      games.push(g);
      return g.id;
    },
    async addGamePlayers(gid, players) {
      for (const p of players) {
        gamePlayers.push({ game_id: gid, seat: p.seat, team: p.team, user_id: p.userId || null, display_name: p.name, is_bot: !!p.isBot });
      }
    },
    async recordEvents(gid, rows) {
      for (const e of rows) {
        gameEvents.push({ game_id: gid, hand_number: e.handNumber, seq: e.seq, event_type: e.type, payload: e.payload, created_at: new Date() });
      }
    },
    async finishGame(gid, winningTeam, s0, s1, hands) {
      const g = games.find((x) => x.id === gid);
      Object.assign(g, { status: 'finished', finished_at: new Date(), winning_team: winningTeam, team0_score: s0, team1_score: s1, hands_played: hands });
    },
    async abandonGame(gid, s0, s1, hands) {
      const g = games.find((x) => x.id === gid);
      Object.assign(g, { status: 'abandoned', finished_at: new Date(), team0_score: s0, team1_score: s1, hands_played: hands });
    },
    async recentGames(limit) {
      return games.slice().reverse().slice(0, limit)
        .map((g) => Object.assign({}, g, { players: gamePlayers.filter((p) => p.game_id === g.id) }));
    },
    async userGames(uid, limit) {
      return games.filter((g) => gamePlayers.some((p) => p.game_id === g.id && p.user_id === uid))
        .reverse().slice(0, limit)
        .map((g) => Object.assign({}, g, { players: gamePlayers.filter((p) => p.game_id === g.id) }));
    },
    async leaderboard() {
      return users.map((u) => {
        const mine = gamePlayers.filter((p) => p.user_id === u.id);
        const finished = mine.filter((p) => {
          const g = games.find((x) => x.id === p.game_id);
          return g && g.status === 'finished';
        });
        const wins = finished.filter((p) => {
          const g = games.find((x) => x.id === p.game_id);
          return g.winning_team === p.team;
        });
        return { id: u.id, username: u.username, games: finished.length, wins: wins.length };
      }).filter((r) => r.games > 0).sort((a, b) => b.wins - a.wins);
    },
    async listUsers() {
      return users.map((u) => ({ id: u.id, username: u.username, created_at: u.created_at, last_login_at: u.last_login_at }));
    },
    async getGameDetail(id) {
      const g = games.find((x) => x.id === id);
      if (!g) return null;
      return Object.assign({}, g, {
        players: gamePlayers.filter((p) => p.game_id === id),
        events: gameEvents.filter((e) => e.game_id === id).sort((a, b) => a.seq - b.seq),
      });
    },
  };
}

/**
 * Create the site-wide store. With DATABASE_URL: one shared pool, injected
 * into Bugger Bridge's module too. Without: in-memory store (BB runs with its
 * learning features disabled — it already handles a missing DB gracefully).
 */
export async function createStore(injectedPool) {
  const pool = injectedPool || makeSharedPool();
  if (pool) {
    setBuggerPool(pool);
    const store = createPgStore(pool);
    await store.init();
    console.log('[db] connected to Postgres (shared pool)');
    return { store, pool };
  }
  console.warn('[db] DATABASE_URL not set — in-memory store; BB learning disabled. Fine for local dev.');
  const store = createMemStore();
  await store.init();
  return { store, pool: null };
}
