/**
 * Encore 🎤 — Spotle-style mystery artist game.
 * The answer lives server-side (encore_games row); the client only ever gets
 * per-guess feedback, so the attribute list can't be mined for the answer.
 */
import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { authRequired } from '../auth.js';

const DATA = JSON.parse(readFileSync(new URL('./artists.json', import.meta.url), 'utf8'));
let ARTISTS = DATA.artists;
let BY_KEY = new Map(ARTISTS.map((a) => [normalize(a.name), a]));
const MAX_GUESSES = 10;

function setPool(artists) {
  ARTISTS = artists;
  BY_KEY = new Map(ARTISTS.map((a) => [normalize(a.name), a]));
}

/** JSONB arrives parsed from Postgres but as a string from pg-mem (tests). */
function parseGuesses(value) {
  let list = value;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  return Array.isArray(list) ? list : [];
}

/** Older stored guesses predate artist images — patch them in on the way out. */
function withImages(guesses) {
  return parseGuesses(guesses).map((g) => {
    if (g.imageUrl) return g;
    const a = BY_KEY.get(normalize(g.name));
    return a && a.imageUrl ? { ...g, imageUrl: a.imageUrl } : g;
  });
}

const GENRE_FAMILIES = [
  ['Rock', 'Alternative', 'Indie', 'Metal', 'Punk'],
  ['Hip-Hop', 'R&B', 'Soul'],
  ['Pop', 'K-Pop', 'Latin'],
  ['Country', 'Folk', 'Reggae'],
  ['Electronic'],
  ['Jazz'],
];
function genreFamily(genre) {
  return GENRE_FAMILIES.findIndex((f) => f.includes(genre));
}

// ISO-3166 alpha-2 -> continent (NA covers the Caribbean + Central America)
const CONTINENT = (() => {
  const m = {};
  const add = (cont, codes) => { for (const c of codes.split(' ')) m[c] = cont; };
  add('NA', 'US CA MX PR JM TT BB CU DO HT BS BZ CR SV GT HN NI PA GD LC VC AG DM KN GP MQ KY BM AW CW');
  add('SA', 'CO BR AR CL PE VE EC UY PY BO GY SR GF');
  add('EU', 'GB IE FR DE ES PT IT NL BE LU CH AT SE NO DK FI IS PL CZ SK HU RO BG GR HR SI RS BA MK AL ME XK UA BY RU MD LT LV EE MT CY TR AM GE AZ MC AD SM LI FO GI JE GG IM');
  add('AS', 'KR JP CN TW HK MO IN PK BD LK NP TH VN PH ID MY SG KH LA MM MN KZ UZ KG TJ TM AF IR IQ IL PS JO LB SY SA AE QA KW BH OM YE');
  add('AF', 'ZA NG GH SN CI CM CD CG KE TZ UG ET EG MA DZ TN LY SD ML BF NE TD GN GM SL LR TG BJ RW BI ZM ZW MW MZ AO NA BW LS SZ MG MU SC CV GQ GA SO DJ ER');
  add('OC', 'AU NZ FJ PG WS TO VU SB NC PF GU');
  return m;
})();
function continentOf(code) {
  return CONTINENT[String(code || '').toUpperCase()] || null;
}

function normalize(name) {
  return String(name || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9&+]/g, '');
}

/** Compare a guessed artist to the target. Mirrors Spotle's chip semantics. */
export function compareArtists(guess, target) {
  const num = (g, t, closeWithin) => ({
    value: g,
    state: g === t ? 'match' : (Math.abs(g - t) <= closeWithin ? 'close' : 'miss'),
    dir: g === t ? null : (t > g ? 'up' : 'down'),
  });
  return {
    name: guess.name,
    debut: num(guess.debut, target.debut, 5),
    members: num(guess.members, target.members, 1),
    popularity: num(guess.popularity, target.popularity, 15),
    gender: { value: guess.gender, state: guess.gender === target.gender ? 'match' : 'miss' },
    genre: {
      value: guess.genre,
      state: guess.genre === target.genre ? 'match'
        : (genreFamily(guess.genre) === genreFamily(target.genre) ? 'close' : 'miss'),
    },
    country: {
      value: guess.country,
      state: guess.country === target.country ? 'match'
        : (continentOf(guess.country) && continentOf(guess.country) === continentOf(target.country) ? 'close' : 'miss'),
    },
    correct: normalize(guess.name) === normalize(target.name),
  };
}

export function mountEncore({ hostApp, store, presence }) {
  const app = Router();

  // Prefer the imported pool (scripts/import-artists.mjs) over the seed file.
  async function loadPool() {
    try {
      const rows = await store.listEncoreArtists();
      if (rows && rows.length >= 50) {
        setPool(rows.map((r) => ({
          name: r.name, debut: Number(r.debut), members: Number(r.members),
          gender: r.gender, genre: r.genre, country: r.country,
          popularity: Number(r.popularity), imageUrl: r.image_url || '',
        })));
        console.log('[encore] loaded ' + rows.length + ' artists from the database');
        return;
      }
    } catch (e) {
      console.warn('[encore] artist table unavailable, using seed file:', e.message);
    }
    console.log('[encore] using seed artist pool (' + ARTISTS.length + ')');
  }
  loadPool();

  // Re-read the pool after running the importer (no redeploy needed).
  app.post('/api/encore/reload-pool', authRequired, async (req, res) => {
    await loadPool();
    res.json({ ok: true, artists: ARTISTS.length });
  });

  // The guessable pool (names only — no attributes).
  app.get('/api/encore/artists', (req, res) => {
    res.json({ artists: ARTISTS.map((a) => a.name), maxGuesses: MAX_GUESSES });
  });

  app.post('/api/encore/new', authRequired, async (req, res) => {
    try {
      const target = ARTISTS[Math.floor(Math.random() * ARTISTS.length)];
      const game = await store.createEncoreGame(req.auth.uid, target.name);
      res.json({ gameId: game.id, maxGuesses: MAX_GUESSES, totalArtists: ARTISTS.length });
    } catch (e) {
      console.error('[encore] new failed', e);
      res.status(500).json({ error: 'Could not start a game' });
    }
  });

  app.post('/api/encore/guess', authRequired, async (req, res) => {
    try {
      const { gameId, name } = req.body || {};
      const game = await store.getEncoreGame(Number(gameId), req.auth.uid);
      if (!game) return res.status(404).json({ error: 'No such game.' });
      if (game.status !== 'playing') return res.status(409).json({ error: 'Game is over.' });
      const guess = BY_KEY.get(normalize(name));
      if (!guess) return res.status(400).json({ error: 'Pick an artist from the list.' });
      const target = BY_KEY.get(normalize(game.artist_key));
      const guesses = parseGuesses(game.guesses);
      if (guesses.some((g) => normalize(g.name) === normalize(guess.name))) {
        return res.status(409).json({ error: 'Already guessed that one.' });
      }
      const feedback = compareArtists(guess, target);
      feedback.imageUrl = guess.imageUrl || '';
      guesses.push(feedback);
      const won = feedback.correct;
      const lost = !won && guesses.length >= MAX_GUESSES;
      await store.updateEncoreGame(game.id, {
        guesses,
        status: won || lost ? 'finished' : 'playing',
        won,
      });
      if ((won || lost) && game.challenge_from != null && presence) {
        presence.notify(game.challenge_from, 'encore:result', {
          player: req.auth.username, artist: target.name, won, guesses: guesses.length,
        });
      }
      res.json({
        feedback,
        guessNumber: guesses.length,
        maxGuesses: MAX_GUESSES,
        gameOver: won || lost,
        won,
        target: won || lost ? {
          name: target.name, debut: target.debut, members: target.members,
          gender: target.gender, genre: target.genre, country: target.country,
          popularity: target.popularity, imageUrl: target.imageUrl || '',
        } : undefined,
      });
    } catch (e) {
      console.error('[encore] guess failed', e);
      res.status(500).json({ error: 'Guess failed' });
    }
  });

  // ---------- friend challenges: you pick the answer, they play it ----------
  app.post('/api/encore/challenge', authRequired, async (req, res) => {
    try {
      const { toUserId, artistName } = req.body || {};
      const target = BY_KEY.get(normalize(artistName));
      if (!target) return res.status(400).json({ error: 'Pick an artist from the list.' });
      const friends = await store.listFriends(req.auth.uid);
      if (!friends.some((f) => f.id === Number(toUserId))) {
        return res.status(403).json({ error: 'You can only challenge friends.' });
      }
      const game = await store.createEncoreGame(Number(toUserId), target.name, req.auth.uid);
      if (presence) {
        presence.notify(Number(toUserId), 'encore:challenge', {
          from: req.auth.username, gameId: game.id,
        });
      }
      res.json({ ok: true, gameId: game.id, online: presence ? presence.isOnline(Number(toUserId)) : false });
    } catch (e) {
      console.error('[encore] challenge failed', e);
      res.status(500).json({ error: 'Could not send challenge' });
    }
  });

  app.get('/api/encore/challenges', authRequired, async (req, res) => {
    const rows = await store.listEncoreChallenges(req.auth.uid);
    res.json({
      challenges: rows.map((r) => ({
        gameId: r.id,
        from: r.from_username,
        guessCount: Array.isArray(r.guesses) ? r.guesses.length : 0,
      })),
    });
  });

  app.get('/api/encore/game/:id', authRequired, async (req, res) => {
    const game = await store.getEncoreGame(Number(req.params.id), req.auth.uid);
    if (!game) return res.status(404).json({ error: 'No such game.' });
    res.json({
      game: {
        gameId: game.id,
        status: game.status,
        guesses: withImages(game.guesses),
        maxGuesses: MAX_GUESSES,
        challenge: game.challenge_from != null,
      },
    });
  });

  app.get('/api/encore/current', authRequired, async (req, res) => {
    const game = await store.getCurrentEncoreGame(req.auth.uid);
    if (!game) return res.json({ game: null });
    res.json({
      game: {
        gameId: game.id,
        guesses: withImages(game.guesses),
        maxGuesses: MAX_GUESSES,
      },
    });
  });

  app.get('/api/encore/stats', authRequired, async (req, res) => {
    res.json(await store.encoreStats(req.auth.uid));
  });

  hostApp.use(app);
}
