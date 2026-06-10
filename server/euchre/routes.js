/** Euchre REST endpoints, mounted under /api/euchre/*. */
import { authRequired } from '../auth.js';

export function registerEuchreRoutes(app, store) {
  app.get('/api/euchre/leaderboard', async (req, res) => {
    res.json({ leaderboard: await store.leaderboard() });
  });
  app.get('/api/euchre/games/recent', async (req, res) => {
    res.json({ games: await store.recentGames(50) });
  });
  app.get('/api/euchre/games/mine', authRequired, async (req, res) => {
    res.json({ games: await store.userGames(req.auth.uid, 50) });
  });
  app.get('/api/euchre/games/:id', authRequired, async (req, res) => {
    const game = await store.getGameDetail(Number(req.params.id));
    if (!game) return res.status(404).json({ error: 'Game not found' });
    res.json({ game });
  });
  app.get('/api/euchre/users', authRequired, async (req, res) => {
    res.json({ users: await store.listUsers() });
  });
}
