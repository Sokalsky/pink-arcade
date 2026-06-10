/**
 * Re-rank the Encore artist pool by Last.fm global listener counts.
 * Reads LASTFM_API_KEY and DATABASE_URL from .env. ~3 minutes for 659 artists.
 * Artists Last.fm can't find keep a sinking-but-stable order (logged).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';

const env = {};
for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
const KEY = env.LASTFM_API_KEY;
const DATABASE_URL = env.DATABASE_URL;
if (!KEY || !DATABASE_URL) { console.error('LASTFM_API_KEY / DATABASE_URL missing in .env'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function listeners(name) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch('https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&autocorrect=1&format=json' +
        '&api_key=' + KEY + '&artist=' + encodeURIComponent(name));
      const data = await res.json();
      if (data.error === 29) { await sleep(2000); continue; } // rate limited
      const n = Number(data.artist?.stats?.listeners);
      return Number.isFinite(n) ? n : null;
    } catch { await sleep(1000); }
  }
  return null;
}

const { Pool } = pg;
const pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
const { rows } = await pool.query('SELECT id, name, popularity_rank FROM encore_artists ORDER BY popularity_rank');
console.log('Re-ranking ' + rows.length + ' artists by Last.fm listeners…');

const misses = [];
let done = 0;
for (const r of rows) {
  const n = await listeners(r.name);
  if (n === null || n === 0) { misses.push(r.name); r.listeners = -r.popularity_rank; } // keep old relative order at the bottom
  else r.listeners = n;
  done += 1;
  if (done % 50 === 0) console.log('  ' + done + '/' + rows.length);
  await sleep(220);
}
if (misses.length > rows.length * 0.2) {
  console.error('Too many Last.fm misses (' + misses.length + ') — aborting without changes.');
  process.exit(1);
}

rows.sort((a, b) => b.listeners - a.listeners || a.name.localeCompare(b.name));
for (let i = 0; i < rows.length; i++) {
  await pool.query('UPDATE encore_artists SET popularity_rank = $2, spotify_popularity = $3 WHERE id = $1',
    [rows[i].id, i + 1, Math.max(0, Math.min(2000000000, rows[i].listeners))]);
}
console.log('Misses (' + misses.length + '): ' + misses.slice(0, 15).join(', ') + (misses.length > 15 ? '…' : ''));
const top = await pool.query('SELECT name, popularity_rank FROM encore_artists ORDER BY popularity_rank LIMIT 10');
console.log('New top 10: ' + top.rows.map((x) => x.popularity_rank + '. ' + x.name).join(' | '));
console.log('DONE_RERANK');
await pool.end();
