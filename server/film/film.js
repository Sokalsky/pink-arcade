/**
 * Ms. Wheeler's Movie Grid, mounted on the arcade.
 * REST lives under /api/film/*; static client under /film/.
 * Write/admin endpoints require a site login (plus IMPORT_TOKEN if configured).
 */
import { Router } from 'express';
import { authRequired } from '../auth.js';
import { createStore } from './store.js';

function importTokenOk(req) {
  const token = process.env.IMPORT_TOKEN || process.env.ADMIN_UPLOAD_TOKEN;
  if (!token) return true;
  return req.headers['x-import-token'] === token;
}

export function mountFilm({ hostApp, pool }) {
  const store = createStore({ pool, pgSslMode: process.env.PGSSLMODE });
  const app = Router();

  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({ error: statusCode === 500 ? 'Server error' : error.message });
      if (statusCode === 500) console.error('[film]', error);
    }
  };
  const writeGuard = [authRequired, (req, res, next) => {
    if (!importTokenOk(req)) return res.status(401).json({ error: 'Invalid import token.' });
    next();
  }];

  app.get('/api/film/health', wrap(async (req, res) => {
    res.json({
      ok: true,
      databaseConfigured: store.hasDatabase(),
      headshotsConfigured: Boolean(process.env.TMDB_READ_ACCESS_TOKEN || process.env.TMDB_API_KEY),
    });
  }));

  app.get('/api/film/puzzles', wrap(async (req, res) => res.json(await store.getPuzzles())));
  app.get('/api/film/movies', wrap(async (req, res) => res.json(await store.getMovies())));
  app.get('/api/film/clues', wrap(async (req, res) => res.json(await store.getMovieClues(req.query))));
  app.get('/api/film/clues/links', wrap(async (req, res) => res.json(await store.getMovieLinks(req.query))));
  app.get('/api/film/puzzle-candidates', wrap(async (req, res) => res.json(await store.getPuzzleCandidates(req.query))));
  app.get('/api/film/puzzles/history', wrap(async (req, res) => res.json(await store.getPuzzlePlayHistory(req.query))));
  app.get('/api/film/puzzles/solves', wrap(async (req, res) => res.json(await store.getPuzzleSolveHistory(req.query))));

  app.post('/api/film/puzzles/next', wrap(async (req, res) => {
    const body = req.body || {};
    res.json(await store.getNextPuzzle({
      currentMovieKeys: body.currentMovieKeys || body.current_movie_keys,
      currentPuzzleId: body.currentPuzzleId || body.current_puzzle_id,
    }));
  }));

  app.post('/api/film/puzzles/solve', wrap(async (req, res) => {
    res.json(await store.recordPuzzleSolve(req.body || {}));
  }));

  app.post('/api/film/puzzles/generate-bank', ...writeGuard, wrap(async (req, res) => {
    const body = req.body || {};
    res.json(await store.generatePuzzleBank({
      count: body.count,
      replaceExisting: body.replaceExisting ?? body.replace_existing,
    }));
  }));

  app.post('/api/film/movies/import', ...writeGuard, wrap(async (req, res) => {
    const body = req.body || {};
    res.json(await store.importMovies(body.movies || body.text || []));
  }));

  app.post('/api/film/clues/import', ...writeGuard, wrap(async (req, res) => {
    res.json(await store.importMovieClues(req.body || {}));
  }));

  app.post('/api/film/clues/enrich-actor-headshots', ...writeGuard, wrap(async (req, res) => {
    const body = req.body || {};
    res.json(await store.enrichActorHeadshots({
      dryRun: body.dryRun, imageSize: body.imageSize, limit: body.limit,
      tmdbApiKey: process.env.TMDB_API_KEY,
      tmdbReadAccessToken: process.env.TMDB_READ_ACCESS_TOKEN,
    }));
  }));

  app.post('/api/film/clues/enrich-movie-metadata', ...writeGuard, wrap(async (req, res) => {
    const body = req.body || {};
    res.json(await store.enrichMovieClues({
      dryRun: body.dryRun, imageSize: body.imageSize, limit: body.limit,
      targetClueCount: body.targetClueCount,
      tmdbApiKey: process.env.TMDB_API_KEY,
      tmdbReadAccessToken: process.env.TMDB_READ_ACCESS_TOKEN,
    }));
  }));

  app.post('/api/film/puzzles', ...writeGuard, wrap(async (req, res) => {
    const body = req.body || {};
    res.json(await store.savePuzzle(body.puzzle || body));
  }));

  hostApp.use(app);
  return store;
}
