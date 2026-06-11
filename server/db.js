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
CREATE TABLE IF NOT EXISTS euchre_game_state (
  room_code TEXT PRIMARY KEY,
  game_id INT,
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS friendships (
  id SERIAL PRIMARY KEY,
  requester_id INT NOT NULL REFERENCES users(id),
  addressee_id INT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ,
  UNIQUE (requester_id, addressee_id)
);
CREATE TABLE IF NOT EXISTS encore_games (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  artist_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'playing',
  won BOOLEAN NOT NULL DEFAULT FALSE,
  guesses JSONB NOT NULL DEFAULT '[]',
  challenge_from INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
ALTER TABLE encore_games ADD COLUMN IF NOT EXISTS challenge_from INT;
CREATE TABLE IF NOT EXISTS euchre_bid_stats (
  bucket TEXT PRIMARY KEY,
  trials INT NOT NULL DEFAULT 0,
  made INT NOT NULL DEFAULT 0,
  marches INT NOT NULL DEFAULT 0,
  euchres INT NOT NULL DEFAULT 0,
  points INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS euchre_play_stats (
  bucket TEXT PRIMARY KEY,
  trials INT NOT NULL DEFAULT 0,
  trick_wins INT NOT NULL DEFAULT 0,
  points INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS euchre_discard_stats (
  bucket TEXT PRIMARY KEY,
  trials INT NOT NULL DEFAULT 0,
  points INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS encore_artists (
  id SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  debut INT NOT NULL,
  members INT NOT NULL,
  gender TEXT NOT NULL,
  genre TEXT NOT NULL,
  country TEXT NOT NULL,
  spotify_popularity INT NOT NULL DEFAULT 0,
  popularity_rank INT NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS game_invites (
  id SERIAL PRIMARY KEY,
  from_user_id INT NOT NULL REFERENCES users(id),
  to_user_id INT NOT NULL REFERENCES users(id),
  game TEXT NOT NULL,
  room_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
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
        if (!s) continue;
        try {
          await q(s);
        } catch (e) {
          // pg-mem (tests) throws on CREATE TABLE IF NOT EXISTS for tables that
          // already exist; real Postgres does not. Re-throw anything else.
          if (!/already exists|Not supported/i.test(e.message)) throw e;
        }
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

    // ---------- euchre bid learning ----------
    async loadEuchreBidStats() {
      const r = await q('SELECT bucket, trials, made, marches, euchres, points FROM euchre_bid_stats');
      return r.rows;
    },
    async saveEuchreBidStat(bucket, s) {
      await q(
        `INSERT INTO euchre_bid_stats (bucket, trials, made, marches, euchres, points, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6, now())
         ON CONFLICT (bucket) DO UPDATE SET trials=$2, made=$3, marches=$4, euchres=$5, points=$6, updated_at=now()`,
        [bucket, s.trials, s.made, s.marches, s.euchres, s.points]
      );
    },

    async loadEuchrePlayStats() {
      const r = await q('SELECT bucket, trials, trick_wins, points FROM euchre_play_stats');
      return r.rows;
    },
    async saveEuchrePlayStat(bucket, s) {
      await q(
        `INSERT INTO euchre_play_stats (bucket, trials, trick_wins, points, updated_at)
         VALUES ($1,$2,$3,$4, now())
         ON CONFLICT (bucket) DO UPDATE SET trials=$2, trick_wins=$3, points=$4, updated_at=now()`,
        [bucket, s.trials, s.trickWins, s.points]
      );
    },
    async loadEuchreDiscardStats() {
      const r = await q('SELECT bucket, trials, points FROM euchre_discard_stats');
      return r.rows;
    },
    async saveEuchreDiscardStat(bucket, s) {
      await q(
        `INSERT INTO euchre_discard_stats (bucket, trials, points, updated_at)
         VALUES ($1,$2,$3, now())
         ON CONFLICT (bucket) DO UPDATE SET trials=$2, points=$3, updated_at=now()`,
        [bucket, s.trials, s.points]
      );
    },

    // ---------- encore (mystery artist) ----------
    async listEncoreArtists() {
      const r = await q('SELECT name, debut, members, gender, genre, country, popularity_rank AS popularity, image_url FROM encore_artists ORDER BY popularity_rank');
      return r.rows;
    },
    async createEncoreGame(userId, artistKey, challengeFrom = null) {
      const r = await q(
        'INSERT INTO encore_games (user_id, artist_key, challenge_from) VALUES ($1, $2, $3) RETURNING id',
        [userId, artistKey, challengeFrom]
      );
      return { id: r.rows[0].id };
    },
    async listEncoreChallenges(userId) {
      const r = await q(
        `SELECT g.id, g.guesses, g.created_at, u.username AS from_username
         FROM encore_games g JOIN users u ON u.id = g.challenge_from
         WHERE g.user_id = $1 AND g.status = 'playing' AND g.challenge_from IS NOT NULL
         ORDER BY g.id DESC`,
        [userId]
      );
      return r.rows;
    },
    async getEncoreGame(id, userId) {
      const r = await q('SELECT * FROM encore_games WHERE id = $1 AND user_id = $2', [id, userId]);
      return r.rows[0] || null;
    },
    async getCurrentEncoreGame(userId) {
      const r = await q(
        "SELECT * FROM encore_games WHERE user_id = $1 AND status = 'playing' AND challenge_from IS NULL ORDER BY id DESC LIMIT 1",
        [userId]
      );
      return r.rows[0] || null;
    },
    async updateEncoreGame(id, { guesses, status, won }) {
      await q(
        `UPDATE encore_games SET guesses = $2, status = $3, won = $4,
         finished_at = CASE WHEN $3 = 'finished' THEN now() ELSE finished_at END
         WHERE id = $1`,
        [id, JSON.stringify(guesses), status, won]
      );
    },
    async encoreStats(userId) {
      const r = await q(
        `SELECT COUNT(*) FILTER (WHERE status = 'finished') AS games,
                COUNT(*) FILTER (WHERE won) AS wins
         FROM encore_games WHERE user_id = $1`, [userId]
      ).catch(() => null);
      if (r && r.rows[0]) {
        return { games: Number(r.rows[0].games), wins: Number(r.rows[0].wins) };
      }
      // pg-mem lacks FILTER — fall back to plain counting
      const all = await q("SELECT status, won FROM encore_games WHERE user_id = $1", [userId]);
      const fin = all.rows.filter((x) => x.status === 'finished');
      return { games: fin.length, wins: fin.filter((x) => x.won).length };
    },

    // ---------- euchre game-state persistence (pause/resume, restarts) ----------
    async saveEuchreState(roomCode, gameId, state) {
      await q(
        `INSERT INTO euchre_game_state (room_code, game_id, state, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (room_code) DO UPDATE SET game_id = $2, state = $3, updated_at = now()`,
        [roomCode, gameId, JSON.stringify(state)]
      );
    },
    async deleteEuchreState(roomCode) {
      await q('DELETE FROM euchre_game_state WHERE room_code = $1', [roomCode]);
    },
    async loadEuchreStates() {
      const r = await q('SELECT room_code, game_id, state, updated_at FROM euchre_game_state');
      const dayAgo = Date.now() - 24 * 3600 * 1000;
      return r.rows.filter((row) => new Date(row.updated_at).getTime() > dayAgo);
    },

    // ---------- friendships ----------
    async getFriendship(a, b) {
      const r = await q(
        `SELECT * FROM friendships
         WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)`,
        [a, b]
      );
      return r.rows[0] || null;
    },
    async createFriendRequest(requesterId, addresseeId) {
      const r = await q(
        'INSERT INTO friendships (requester_id, addressee_id) VALUES ($1, $2) RETURNING *',
        [requesterId, addresseeId]
      );
      return r.rows[0];
    },
    async acceptFriendRequest(id) {
      await q("UPDATE friendships SET status = 'accepted', responded_at = now() WHERE id = $1", [id]);
    },
    async deleteFriendship(id) {
      await q('DELETE FROM friendships WHERE id = $1', [id]);
    },
    async listFriends(uid) {
      const r = await q(
        `SELECT f.id AS friendship_id, f.requester_id, f.addressee_id, u.id, u.username
         FROM friendships f
         JOIN users u ON u.id = (CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END)
         WHERE (f.requester_id = $1 OR f.addressee_id = $1) AND f.status = 'accepted'
         ORDER BY u.username`,
        [uid]
      );
      return r.rows;
    },
    async listFriendRequests(uid) {
      const incoming = await q(
        `SELECT f.id, u.id AS user_id, u.username, f.created_at FROM friendships f
         JOIN users u ON u.id = f.requester_id
         WHERE f.addressee_id = $1 AND f.status = 'pending' ORDER BY f.created_at`,
        [uid]
      );
      const outgoing = await q(
        `SELECT f.id, u.id AS user_id, u.username, f.created_at FROM friendships f
         JOIN users u ON u.id = f.addressee_id
         WHERE f.requester_id = $1 AND f.status = 'pending' ORDER BY f.created_at`,
        [uid]
      );
      return { incoming: incoming.rows, outgoing: outgoing.rows };
    },

    // ---------- game invites ----------
    async createInvite(fromUserId, toUserId, game, roomCode) {
      const existing = await q(
        `SELECT id FROM game_invites
         WHERE from_user_id = $1 AND to_user_id = $2 AND game = $3 AND room_code = $4 AND status = 'pending'`,
        [fromUserId, toUserId, game, roomCode]
      );
      if (existing.rows[0]) return existing.rows[0];
      const r = await q(
        'INSERT INTO game_invites (from_user_id, to_user_id, game, room_code) VALUES ($1,$2,$3,$4) RETURNING *',
        [fromUserId, toUserId, game, roomCode]
      );
      return r.rows[0];
    },
    async listPendingInvites(uid) {
      const r = await q(
        `SELECT i.id, i.game, i.room_code, i.created_at, u.username AS from_username
         FROM game_invites i JOIN users u ON u.id = i.from_user_id
         WHERE i.to_user_id = $1 AND i.status = 'pending'
         ORDER BY i.created_at DESC`,
        [uid]
      );
      // Invites older than 2 hours are stale (filtered in JS: pg-mem lacks interval math).
      const cutoff = Date.now() - 2 * 3600 * 1000;
      return r.rows.filter((row) => new Date(row.created_at).getTime() > cutoff);
    },
    async dismissInvite(id, uid) {
      await q("UPDATE game_invites SET status = 'dismissed' WHERE id = $1 AND to_user_id = $2", [id, uid]);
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
  const friendships = [];
  const invites = [];
  const euchreStates = new Map();
  const encoreGames = [];
  const bidStats = new Map();
  const playStats = new Map();
  const discardStats = new Map();
  let userId = 0, gameId = 0, friendshipId = 0, inviteId = 0, encoreId = 0;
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

    async loadEuchreBidStats() { return Array.from(bidStats.entries()).map(([bucket, s]) => ({ bucket, ...s })); },
    async saveEuchreBidStat(bucket, s) { bidStats.set(bucket, { ...s }); },
    async loadEuchrePlayStats() { return Array.from(playStats.entries()).map(([bucket, s]) => ({ bucket, trials: s.trials, trick_wins: s.trickWins, points: s.points })); },
    async saveEuchrePlayStat(bucket, s) { playStats.set(bucket, { ...s }); },
    async loadEuchreDiscardStats() { return Array.from(discardStats.entries()).map(([bucket, s]) => ({ bucket, ...s })); },
    async saveEuchreDiscardStat(bucket, s) { discardStats.set(bucket, { ...s }); },
    async listEncoreArtists() { return []; },
    async createEncoreGame(userId, artistKey, challengeFrom = null) {
      const g = { id: ++encoreId, user_id: userId, artist_key: artistKey, status: 'playing', won: false, guesses: [], challenge_from: challengeFrom, created_at: new Date(), finished_at: null };
      encoreGames.push(g);
      return { id: g.id };
    },
    async listEncoreChallenges(userId) {
      return encoreGames.filter((g) => g.user_id === userId && g.status === 'playing' && g.challenge_from != null)
        .map((g) => {
          const u = users.find((x) => x.id === g.challenge_from);
          return { id: g.id, guesses: g.guesses, created_at: g.created_at, from_username: u ? u.username : '?' };
        }).reverse();
    },
    async getEncoreGame(id, userId) { return encoreGames.find((g) => g.id === id && g.user_id === userId) || null; },
    async getCurrentEncoreGame(userId) {
      return encoreGames.filter((g) => g.user_id === userId && g.status === 'playing' && g.challenge_from == null).pop() || null;
    },
    async updateEncoreGame(id, { guesses, status, won }) {
      const g = encoreGames.find((x) => x.id === id);
      if (g) { g.guesses = guesses; g.status = status; g.won = won; if (status === 'finished') g.finished_at = new Date(); }
    },
    async encoreStats(userId) {
      const fin = encoreGames.filter((g) => g.user_id === userId && g.status === 'finished');
      return { games: fin.length, wins: fin.filter((g) => g.won).length };
    },

    async saveEuchreState(roomCode, gid, state) { euchreStates.set(roomCode, { room_code: roomCode, game_id: gid, state, updated_at: new Date() }); },
    async deleteEuchreState(roomCode) { euchreStates.delete(roomCode); },
    async loadEuchreStates() { return Array.from(euchreStates.values()); },

    async getFriendship(a, b) {
      return friendships.find((f) =>
        (f.requester_id === a && f.addressee_id === b) || (f.requester_id === b && f.addressee_id === a)) || null;
    },
    async createFriendRequest(requesterId, addresseeId) {
      const f = { id: ++friendshipId, requester_id: requesterId, addressee_id: addresseeId, status: 'pending', created_at: new Date(), responded_at: null };
      friendships.push(f);
      return f;
    },
    async acceptFriendRequest(id) {
      const f = friendships.find((x) => x.id === id);
      if (f) { f.status = 'accepted'; f.responded_at = new Date(); }
    },
    async deleteFriendship(id) {
      const i = friendships.findIndex((x) => x.id === id);
      if (i !== -1) friendships.splice(i, 1);
    },
    async listFriends(uid) {
      return friendships.filter((f) => f.status === 'accepted' && (f.requester_id === uid || f.addressee_id === uid))
        .map((f) => {
          const otherId = f.requester_id === uid ? f.addressee_id : f.requester_id;
          const u = users.find((x) => x.id === otherId);
          return { friendship_id: f.id, requester_id: f.requester_id, addressee_id: f.addressee_id, id: otherId, username: u ? u.username : '?' };
        });
    },
    async listFriendRequests(uid) {
      const mk = (f, otherId) => {
        const u = users.find((x) => x.id === otherId);
        return { id: f.id, user_id: otherId, username: u ? u.username : '?', created_at: f.created_at };
      };
      return {
        incoming: friendships.filter((f) => f.status === 'pending' && f.addressee_id === uid).map((f) => mk(f, f.requester_id)),
        outgoing: friendships.filter((f) => f.status === 'pending' && f.requester_id === uid).map((f) => mk(f, f.addressee_id)),
      };
    },
    async createInvite(fromUserId, toUserId, game, roomCode) {
      const ex = invites.find((i) => i.from_user_id === fromUserId && i.to_user_id === toUserId && i.game === game && i.room_code === roomCode && i.status === 'pending');
      if (ex) return ex;
      const inv = { id: ++inviteId, from_user_id: fromUserId, to_user_id: toUserId, game, room_code: roomCode, status: 'pending', created_at: new Date() };
      invites.push(inv);
      return inv;
    },
    async listPendingInvites(uid) {
      const cutoff = Date.now() - 2 * 3600 * 1000;
      return invites.filter((i) => i.to_user_id === uid && i.status === 'pending' && i.created_at.getTime() > cutoff)
        .map((i) => {
          const u = users.find((x) => x.id === i.from_user_id);
          return { id: i.id, game: i.game, room_code: i.room_code, created_at: i.created_at, from_username: u ? u.username : '?' };
        });
    },
    async dismissInvite(id, uid) {
      const i = invites.find((x) => x.id === id && x.to_user_id === uid);
      if (i) i.status = 'dismissed';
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
