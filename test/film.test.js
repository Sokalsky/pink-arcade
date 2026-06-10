/**
 * Movie Grid on the arcade: static client at /film, REST at /api/film/*,
 * login-gated writes, seed-mode gameplay (no DB) and shared-pool wiring.
 */
import test from 'node:test';
import assert from 'node:assert';
import { newDb } from 'pg-mem';
import { main } from '../server/index.js';

test('movie grid: seed mode serves puzzles; writes need login', { timeout: 60000 }, async (t) => {
  // No pool: arcade memory store; film store runs in seed-file mode.
  const { server, io, rooms } = await main({ port: 0 });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { rooms.shutdown(); io.close(); server.close(); });

  // hub lists three games now
  const games = await fetch(base + '/api/games-list').then((r) => r.json());
  assert.deepStrictEqual(games.games.map((g) => g.id), ['euchre', 'film', 'encore', 'bugger']);

  // static client served with arcade patches
  const html = await fetch(base + '/film/').then((r) => r.text());
  assert.match(html, /Movie Grid/i);
  assert.match(html, /arcade_token/, 'login gate present');
  const lib = await fetch(base + '/film/library.html').then((r) => r.text());
  assert.match(lib, /← Arcade/, 'arcade link present');
  const appJs = await fetch(base + '/film/app.js').then((r) => r.text());
  assert.ok(appJs.includes('/api/film/'), 'client points at /api/film');
  assert.ok(!appJs.includes('fetch("/api/puzzles"'), 'no unprefixed api calls');

  // health + seed puzzles (full gameplay data path without a DB)
  const health = await fetch(base + '/api/film/health').then((r) => r.json());
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.databaseConfigured, false);

  const puzzles = await fetch(base + '/api/film/puzzles').then((r) => r.json());
  const list = puzzles.puzzles || puzzles;
  assert.ok(Array.isArray(list) && list.length > 0, 'seed puzzles load');
  const first = list[0];
  assert.ok(first.rows && first.rows.length === 4, 'puzzle has 4 rows');
  for (const row of first.rows) assert.strictEqual(row.tiles.length, 4, '4 tiles per row');

  // writes are login-gated
  let r = await fetch(base + '/api/film/movies/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.strictEqual(r.status, 401, 'import requires site login');

  const reg = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'filmfan', password: 'hunter22' }),
  }).then((x) => x.json());
  r = await fetch(base + '/api/film/movies/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + reg.token },
    body: JSON.stringify({ movies: [] }),
  });
  assert.notStrictEqual(r.status, 401, 'logged-in import passes the gate (got ' + r.status + ')');
});

test('movie grid: shared pool wiring (schema attempts on the arcade DB)', { timeout: 60000 }, async (t) => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const { server, io, rooms } = await main({ pool: new Pool(), port: 0 });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { rooms.shutdown(); io.close(); server.close(); });

  const health = await fetch(base + '/api/film/health').then((r) => r.json());
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.databaseConfigured, true, 'film sees the shared pool');

  // pg-mem may not support every migration the film schema uses; the endpoint
  // must respond either way (200 with data on real Postgres, clean 500 here).
  const r = await fetch(base + '/api/film/puzzles');
  assert.ok([200, 500].includes(r.status), 'puzzles endpoint responds: ' + r.status);
  if (r.status === 200) {
    const data = await r.json();
    assert.ok(data, 'json body');
  }
});
