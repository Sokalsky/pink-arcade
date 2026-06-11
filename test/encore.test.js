/**
 * Encore: feedback semantics (unit) + full win and loss flows over HTTP
 * with games logged to the shared DB.
 */
import test from 'node:test';
import assert from 'node:assert';
import { newDb } from 'pg-mem';
import { compareArtists } from '../server/encore/encore.js';
import { main } from '../server/index.js';

test('compareArtists chip semantics', () => {
  const target = { name: 'Coldplay', debut: 2000, members: 4, popularity: 16, gender: 'male', genre: 'Alternative', country: 'GB' };
  const guess = { name: 'Radiohead', debut: 1993, members: 5, popularity: 81, gender: 'male', genre: 'Alternative', country: 'GB' };
  const fb = compareArtists(guess, target);
  assert.strictEqual(fb.correct, false);
  assert.strictEqual(fb.debut.state, 'miss');       // 7 years off
  assert.strictEqual(fb.debut.dir, 'up');           // target debuted later
  assert.strictEqual(fb.members.state, 'close');    // off by one
  assert.strictEqual(fb.members.dir, 'down');       // target has fewer
  assert.strictEqual(fb.popularity.state, 'miss');
  assert.strictEqual(fb.popularity.dir, 'down');    // target ranks better (lower number)
  assert.strictEqual(fb.gender.state, 'match');
  assert.strictEqual(fb.genre.state, 'match');
  assert.strictEqual(fb.country.state, 'match');

  // same continent -> yellow; different continent -> miss
  const drake = { name: 'Drake', debut: 2009, members: 1, popularity: 16, gender: 'male', genre: 'Hip-Hop', country: 'CA' };
  const usTarget = { ...target, country: 'US', genre: 'Hip-Hop' };
  assert.strictEqual(compareArtists(drake, usTarget).country.state, 'close', 'CA vs US shares North America');
  const seTarget = { ...target, country: 'SE' };
  assert.strictEqual(compareArtists(drake, seTarget).country.state, 'miss', 'CA vs SE is cross-continent');
  const krGuess = { ...drake, country: 'KR' };
  assert.strictEqual(compareArtists(krGuess, { ...target, country: 'JP' }).country.state, 'close', 'KR vs JP shares Asia');

  const cross = compareArtists(
    { name: 'Metallica', debut: 1983, members: 4, popularity: 70, gender: 'male', genre: 'Metal', country: 'US' },
    target
  );
  assert.strictEqual(cross.genre.state, 'close', 'Metal and Alternative share the rock family');
  assert.strictEqual(cross.members.state, 'match');
  assert.strictEqual(cross.country.state, 'miss');

  const self = compareArtists(target, target);
  assert.strictEqual(self.correct, true);
  for (const k of ['debut', 'members', 'popularity', 'gender', 'genre', 'country']) {
    assert.strictEqual(self[k].state, 'match', k);
  }
});

test('encore: full win and loss flows over HTTP', { timeout: 60000 }, async (t) => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const { server, io, rooms } = await main({ pool, port: 0 });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { rooms.shutdown(); io.close(); server.close(); });

  const reg = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'music_max', password: 'hunter22' }),
  }).then((r) => r.json());
  const api = (path, body) => fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + reg.token },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  // pool list requires no auth; guessing requires login
  const list = await fetch(base + '/api/encore/artists').then((r) => r.json());
  assert.ok(list.artists.length >= 200, 'artist pool loaded: ' + list.artists.length);
  let r = await fetch(base + '/api/encore/new', { method: 'POST' });
  assert.strictEqual(r.status, 401, 'new game requires login');

  // hub lists encore
  const games = await fetch(base + '/api/games-list').then((x) => x.json());
  assert.ok(games.games.some((g) => g.id === 'encore'), 'hub card present');

  // ---------- WIN flow: brute-force by elimination using feedback ----------
  let g = await api('/api/encore/new', {});
  assert.strictEqual(g.status, 200);
  let gameId = g.body.gameId;
  // resume returns the same game
  const cur = await api('/api/encore/current');
  assert.strictEqual(cur.body.game.gameId, gameId);

  // cheat-free strategy is hard in 10; for the test, walk the pool until the
  // server says game over (win or loss both exercise the flow), then assert
  // consistency of the reported state.
  let over = false, won = false, guessNum = 0, lastTarget = null;
  for (const name of list.artists) {
    const res = await api('/api/encore/guess', { gameId, name });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    guessNum = res.body.guessNumber;
    if (res.body.gameOver) { over = true; won = res.body.won; lastTarget = res.body.target; break; }
  }
  assert.ok(over, 'game reached an end state');
  assert.ok(lastTarget && lastTarget.name, 'target revealed at end');
  assert.ok(guessNum <= 10, 'never exceeds 10 guesses');
  if (won) assert.ok(guessNum >= 1);

  // game over: further guesses rejected
  r = await api('/api/encore/guess', { gameId, name: list.artists[0] });
  assert.strictEqual(r.status, 409);

  // duplicate-guess rejection on a fresh game
  g = await api('/api/encore/new', {});
  gameId = g.body.gameId;
  const first = await api('/api/encore/guess', { gameId, name: list.artists[0] });
  if (!first.body.gameOver) {
    const dup = await api('/api/encore/guess', { gameId, name: list.artists[0] });
    assert.strictEqual(dup.status, 409, 'duplicate guess rejected');
  }
  const junk = await api('/api/encore/guess', { gameId, name: 'Not A Real Artist' });
  assert.strictEqual(junk.status, 400);

  // stats reflect at least the finished game
  const stats = await api('/api/encore/stats');
  assert.ok(stats.body.games >= 1, 'finished games counted: ' + JSON.stringify(stats.body));

  // ---------- challenge flow ----------
  const friend = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'music_gigi', password: 'hunter22' }),
  }).then((r) => r.json());
  const fapi = (path, body) => fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + friend.token },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  // not friends yet -> 403
  let ch = await api('/api/encore/challenge', { toUserId: friend.user.id, artistName: list.artists[0] });
  assert.strictEqual(ch.status, 403);

  await api('/api/friends/request', { username: 'music_gigi' });
  const reqs = await fapi('/api/friends');
  await fapi('/api/friends/respond', { requestId: reqs.body.incoming[0].id, accept: true });

  // live push: gigi listens on the hub namespace
  const { io: ioClient } = await import('socket.io-client');
  const sGigi = ioClient(base + '/hub', { auth: { token: friend.token }, transports: ['websocket'] });
  const pushP = new Promise((resolve) => sGigi.once('encore:challenge', resolve));
  const sMax = ioClient(base + '/hub', { auth: { token: reg.token }, transports: ['websocket'] });
  const resultP = new Promise((resolve) => sMax.once('encore:result', resolve));
  await new Promise((res) => sGigi.on('connect', res));
  await new Promise((res) => sMax.on('connect', res));

  ch = await api('/api/encore/challenge', { toUserId: friend.user.id, artistName: 'Coldplay' });
  assert.strictEqual(ch.status, 200, JSON.stringify(ch.body));
  const push = await pushP;
  assert.strictEqual(push.from, 'music_max');

  const chList = await fapi('/api/encore/challenges');
  assert.strictEqual(chList.body.challenges.length, 1);
  assert.strictEqual(chList.body.challenges[0].from, 'music_max');
  const chGameId = chList.body.challenges[0].gameId;

  // bad artist rejected at creation
  const badCh = await api('/api/encore/challenge', { toUserId: friend.user.id, artistName: 'Fake Band 9000' });
  assert.strictEqual(badCh.status, 400);

  // gigi plays the challenge and wins in one (she "knows" the answer here)
  const winRes = await fapi('/api/encore/guess', { gameId: chGameId, name: 'Coldplay' });
  assert.strictEqual(winRes.body.won, true);
  assert.strictEqual(winRes.body.target.name, 'Coldplay');

  // challenger gets the result push
  const result = await resultP;
  assert.strictEqual(result.player, 'music_gigi');
  assert.strictEqual(result.won, true);
  assert.strictEqual(result.guesses, 1);

  // finished challenge no longer listed
  const after = await fapi('/api/encore/challenges');
  assert.strictEqual(after.body.challenges.length, 0);
  sGigi.close(); sMax.close();

  // DB row exists with guesses logged
  const rows = await pool.query('SELECT status, won, guesses FROM encore_games ORDER BY id');
  assert.ok(rows.rows.length >= 2);
  const finished = rows.rows.find((x) => x.status === 'finished');
  assert.ok(finished, 'finished game persisted');
  const guesses = typeof finished.guesses === 'string' ? JSON.parse(finished.guesses) : finished.guesses;
  assert.ok(Array.isArray(guesses) && guesses.length >= 1, 'guess feedback persisted');
  assert.ok(guesses[0].debut && guesses[0].genre, 'feedback rows have chip data');
});
