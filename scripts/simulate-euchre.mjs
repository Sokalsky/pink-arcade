/**
 * Big Euchre self-play batch against the production database.
 * Usage: node scripts/simulate-euchre.mjs [--games 20000]
 * Needs DATABASE_URL in .env. ~20k games runs in a couple of minutes and the
 * live "hard" bots pick the table up on next deploy/restart (or keep playing —
 * real games update the same table).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createPgStore } from '../server/db.js';
import { createLearning } from '../server/euchre/learning.js';
import { simulateGames } from '../server/euchre/simulate.js';

const env = {};
for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
const games = Number((process.argv.find((a) => a.startsWith('--games')) || '').split(/[= ]/)[1] || 20000);

const { Pool } = pg;
const pool = new Pool({ connectionString: env.DATABASE_URL || process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const store = createPgStore(pool);
await store.init();
const learning = createLearning(store);
await learning.load();

console.log('Simulating ' + games + ' self-play games…');
const t0 = Date.now();
const batches = 10;
for (let b = 0; b < batches; b++) {
  const r = await simulateGames(Math.ceil(games / batches), learning);
  console.log('batch ' + (b + 1) + '/' + batches + ': hands=' + r.hands +
    ' euchres=' + r.euchres + ' marches=' + r.marches + ' buckets=' + r.buckets);
}
let trials = 0, points = 0, euchres = 0;
for (const s of learning.cache.values()) { trials += s.trials; points += s.points; euchres += s.euchres; }
console.log('Done in ' + Math.round((Date.now() - t0) / 1000) + 's. Total observed hands: ' + trials +
  ' | avg maker points: ' + (points / trials).toFixed(3) +
  ' | euchre rate: ' + (100 * euchres / trials).toFixed(1) + '%' +
  ' | buckets: ' + learning.cache.size);
console.log('DONE_SIM');
await pool.end();
