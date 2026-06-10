/**
 * Hub REST: the games directory and cross-game profile/leaderboards.
 * Euchre history endpoints live here too (moved under /api/euchre/*).
 */
import { authRequired } from './auth.js';
import { query as bbQuery } from './bugger/db.js';
import { getBuggerRooms } from './bugger/bugger.js';

export const GAMES = [
  {
    id: 'euchre',
    name: 'Euchre',
    emoji: '🃏',
    path: '/euchre/',
    players: '2–4 players + bots',
    blurb: 'Classic trick-taking. Bowers, going alone, stick the dealer. First team to 10.',
  },
  {
    id: 'film',
    name: "Ms. Wheeler's Movie Grid",
    emoji: '🎬',
    path: '/film/',
    players: 'Solo puzzle',
    blurb: 'Sort 16 scattered clues into rows to unlock four movies — then crack the fifth one linking them all.',
  },
  {
    id: 'encore',
    name: 'Encore',
    emoji: '🎤',
    path: '/artist/',
    players: 'Solo guesser',
    blurb: 'Guess the mystery music artist in 10 tries — every guess reveals how close you are on debut, members, genre, and more.',
  },
  {
    id: 'bugger',
    name: 'Bugger Bridge',
    emoji: '🌉',
    path: '/bugger/',
    players: '3–4 players + learning AI',
    blurb: 'Bid exactly how many tricks you\'ll win — but the dealer can never make the bids add up. Someone always gets buggered.',
  },
];

export function registerHubRoutes(app, { store, presence, euchreRooms }) {
  // ---------- friends ----------
  app.get('/api/friends', authRequired, async (req, res) => {
    try {
      const uid = req.auth.uid;
      const friends = (await store.listFriends(uid)).map((f) => ({
        id: f.id, username: f.username, friendshipId: f.friendship_id,
        online: presence.isOnline(f.id),
      }));
      const requests = await store.listFriendRequests(uid);
      res.json({ friends, incoming: requests.incoming, outgoing: requests.outgoing });
    } catch (e) {
      console.error('[hub] friends failed', e);
      res.status(500).json({ error: 'Could not load friends' });
    }
  });

  app.post('/api/friends/request', authRequired, async (req, res) => {
    try {
      const uid = req.auth.uid;
      const username = String((req.body || {}).username || '').trim();
      const target = await store.getUserByUsername(username);
      if (!target) return res.status(404).json({ error: 'No player with that username.' });
      if (target.id === uid) return res.status(400).json({ error: "That's you." });
      const existing = await store.getFriendship(uid, target.id);
      if (existing) {
        if (existing.status === 'accepted') return res.status(409).json({ error: 'Already friends.' });
        if (existing.requester_id === uid) return res.status(409).json({ error: 'Request already sent.' });
        // They already asked US -> accept it.
        await store.acceptFriendRequest(existing.id);
        presence.notify(target.id, 'friend:accepted', { username: req.auth.username });
        return res.json({ accepted: true });
      }
      await store.createFriendRequest(uid, target.id);
      presence.notify(target.id, 'friend:request', { username: req.auth.username });
      res.json({ requested: true });
    } catch (e) {
      console.error('[hub] friend request failed', e);
      res.status(500).json({ error: 'Could not send request' });
    }
  });

  app.post('/api/friends/respond', authRequired, async (req, res) => {
    try {
      const uid = req.auth.uid;
      const { requestId, accept } = req.body || {};
      const requests = await store.listFriendRequests(uid);
      const reqRow = requests.incoming.find((r) => r.id === Number(requestId));
      if (!reqRow) return res.status(404).json({ error: 'No such request.' });
      if (accept) {
        await store.acceptFriendRequest(reqRow.id);
        presence.notify(reqRow.user_id, 'friend:accepted', { username: req.auth.username });
      } else {
        await store.deleteFriendship(reqRow.id);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error('[hub] friend respond failed', e);
      res.status(500).json({ error: 'Could not respond' });
    }
  });

  app.delete('/api/friends/:friendshipId', authRequired, async (req, res) => {
    try {
      const uid = req.auth.uid;
      const mine = await store.listFriends(uid);
      const f = mine.find((x) => x.friendship_id === Number(req.params.friendshipId));
      if (!f) return res.status(404).json({ error: 'Not your friendship.' });
      await store.deleteFriendship(f.friendship_id);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: 'Could not unfriend' });
    }
  });

  // ---------- game invites ----------
  app.post('/api/invites', authRequired, async (req, res) => {
    try {
      const uid = req.auth.uid;
      const { toUserId, game, roomCode } = req.body || {};
      if (!GAMES.some((g) => g.id === game)) return res.status(400).json({ error: 'Unknown game.' });
      const code = String(roomCode || '').toUpperCase().trim();
      const friends = await store.listFriends(uid);
      if (!friends.some((f) => f.id === Number(toUserId))) {
        return res.status(403).json({ error: 'You can only invite friends.' });
      }
      const roomExists = game === 'euchre'
        ? euchreRooms.rooms.has(code)
        : Boolean(getBuggerRooms()[code]);
      if (!roomExists) return res.status(404).json({ error: 'That room is not active.' });
      await store.createInvite(uid, Number(toUserId), game, code);
      presence.notify(Number(toUserId), 'invite:new', {
        from: req.auth.username, game, roomCode: code,
      });
      res.json({ ok: true, online: presence.isOnline(Number(toUserId)) });
    } catch (e) {
      console.error('[hub] invite failed', e);
      res.status(500).json({ error: 'Could not send invite' });
    }
  });

  app.get('/api/invites', authRequired, async (req, res) => {
    res.json({ invites: await store.listPendingInvites(req.auth.uid) });
  });

  app.post('/api/invites/:id/dismiss', authRequired, async (req, res) => {
    await store.dismissInvite(Number(req.params.id), req.auth.uid);
    res.json({ ok: true });
  });

  // ---------- my active / resumable games ----------
  app.get('/api/active-games', authRequired, async (req, res) => {
    try {
      const uid = req.auth.uid;
      const active = [];
      for (const room of euchreRooms.rooms.values()) {
        if (room.humanSeat(uid) !== -1 && room.status !== 'finished') {
          active.push({
            game: 'euchre', code: room.code,
            status: room.status === 'waiting' ? 'lobby' : (room.paused ? 'paused' : 'playing'),
          });
        }
      }
      // BB: in-memory rooms (live) ...
      const myBBId = 'user-' + uid;
      const bbRooms = getBuggerRooms();
      const seenBB = new Set();
      for (const [code, room] of Object.entries(bbRooms)) {
        if (room.players && room.players.some((p) => p.id === myBBId)) {
          active.push({ game: 'bugger', code, status: 'playing' });
          seenBB.add(code);
        }
      }
      // ... plus DB-persisted resumable games (survive restarts; 24h window).
      const r = await bbQuery('SELECT room_code, state, updated_at FROM game_state');
      if (r) {
        const dayAgo = Date.now() - 24 * 3600 * 1000;
        for (const row of r.rows) {
          if (seenBB.has(row.room_code)) continue;
          if (new Date(row.updated_at).getTime() < dayAgo) continue;
          const st = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
          if (st && st.players && st.players.some((p) => p.id === myBBId)) {
            active.push({ game: 'bugger', code: row.room_code, status: 'resumable' });
          }
        }
      }
      res.json({ active });
    } catch (e) {
      console.error('[hub] active-games failed', e);
      res.status(500).json({ error: 'Could not load active games' });
    }
  });

  app.get('/api/games-list', (req, res) => res.json({ games: GAMES }));

  // Cross-game profile for the logged-in user.
  app.get('/api/profile', authRequired, async (req, res) => {
    try {
      const user = await store.getUserById(req.auth.uid);
      if (!user) return res.status(401).json({ error: 'Unknown user' });

      // Euchre record
      const eu = await store.userGames(req.auth.uid, 500);
      const finished = eu.filter((g) => g.status === 'finished');
      const euWins = finished.filter((g) => {
        const mine = g.players.find((p) => p.user_id === req.auth.uid);
        return mine && g.winning_team === mine.team;
      }).length;

      // Bugger Bridge record (BB keys players by display name)
      let bb = null;
      const r = await bbQuery(
        `SELECT COALESCE(SUM(games_played),0) AS games, COALESCE(SUM(games_won),0) AS wins,
                COALESCE(SUM(total_bids_made),0) AS bids_made, COALESCE(SUM(total_bids_met),0) AS bids_met
         FROM players WHERE name = $1 AND is_ai = false`, [user.username]
      );
      if (r && r.rows[0] && Number(r.rows[0].games) > 0) {
        const row = r.rows[0];
        bb = {
          games: Number(row.games), wins: Number(row.wins),
          bidsMade: Number(row.bids_made), bidsMet: Number(row.bids_met),
        };
      }
      res.json({
        user: { id: user.id, username: user.username, created_at: user.created_at },
        euchre: { games: finished.length, wins: euWins },
        bugger: bb,
      });
    } catch (e) {
      console.error('[hub] profile failed', e);
      res.status(500).json({ error: 'Could not load profile' });
    }
  });

  // Site-wide leaderboards
  app.get('/api/leaderboards', async (req, res) => {
    try {
      const euchre = await store.leaderboard();
      let bugger = [];
      const r = await bbQuery(
        `SELECT name, SUM(games_played) AS games, SUM(games_won) AS wins FROM players
         WHERE is_ai = false GROUP BY name HAVING SUM(games_played) > 0
         ORDER BY SUM(games_won) DESC, SUM(games_played) ASC LIMIT 50`
      );
      if (r) {
        bugger = r.rows.map((row) => ({
          username: row.name, games: Number(row.games), wins: Number(row.wins),
        }));
      }
      res.json({ euchre, bugger });
    } catch (e) {
      console.error('[hub] leaderboards failed', e);
      res.status(500).json({ error: 'Could not load leaderboards' });
    }
  });
}
