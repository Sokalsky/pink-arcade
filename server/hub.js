/**
 * Hub REST: the games directory and cross-game profile/leaderboards.
 * Euchre history endpoints live here too (moved under /api/euchre/*).
 */
import { authRequired } from './auth.js';
import { query as bbQuery } from './bugger/db.js';

export const GAMES = [
  {
    id: 'euchre',
    name: 'Pink Euchre',
    emoji: '🃏',
    path: '/euchre/',
    players: '2–4 players + bots',
    blurb: 'Classic trick-taking. Bowers, going alone, stick the dealer. First team to 10.',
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

export function registerHubRoutes(app, store) {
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
