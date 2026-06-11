/**
 * Encore artist importer — Deezer + MusicBrainz edition.
 *
 * Spotify's 2026 development-mode API no longer returns artist popularity or
 * genres, so this uses Deezer's keyless public API instead:
 *   - discovery: genre charts + overall chart + related-artist expansion
 *   - popularity: nb_fan (pool ranked by fans)
 *   - debut + genre: each artist's earliest album / album genre
 * MusicBrainz (keyless, ~1 req/s) fills members / gender / country.
 * The curated seed file (server/encore/artists.json) always wins on conflicts.
 *
 * Usage: node scripts/import-artists.mjs [--min-fans 150000] [--max 1200]
 * Needs DATABASE_URL in .env (or env). Takes ~20-40 min, mostly MusicBrainz.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';

const env = {};
try {
  for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
} catch { /* fall back to process.env */ }
const DATABASE_URL = env.DATABASE_URL || process.env.DATABASE_URL;
const arg = (name, dflt) => Number((process.argv.find((a) => a.startsWith(name)) || '').split(/[= ]/)[1] || dflt);
const MIN_FANS = arg('--min-fans', 150000);
const MAX_POOL = arg('--max', 1200);
if (!DATABASE_URL) { console.error('DATABASE_URL missing (.env at repo root).'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- deezer (keyless; ~50 req / 5 s) ----------
async function dz(path) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(160);
    try {
      const res = await fetch('https://api.deezer.com' + path);
      const data = await res.json();
      if (data && data.error && data.error.code === 4) { await sleep(3000); continue; } // quota
      return data;
    } catch { await sleep(1500); }
  }
  return null;
}

/** Deezer genre name -> game genre (null = not used for the game). */
export function mapDeezerGenre(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'pop') return 'Pop';
  if (n.includes('rap') || n.includes('hip hop')) return 'Hip-Hop';
  if (n.includes('reggaeton') || n.includes('latin')) return 'Latin';
  if (n === 'rock') return 'Rock';
  if (n.includes('dance') || n.includes('electro') || n.includes('techno') || n.includes('house')) return 'Electronic';
  if (n.includes('r&b')) return 'R&B';
  if (n.includes('alternative')) return 'Alternative';
  if (n.includes('folk')) return 'Folk';
  if (n.includes('reggae')) return 'Reggae';
  if (n.includes('jazz')) return 'Jazz';
  if (n.includes('country')) return 'Country';
  if (n.includes('metal')) return 'Metal';
  if (n.includes('soul') || n.includes('funk')) return 'Soul';
  if (n.includes('blues')) return 'Soul';
  if (n.includes('asian')) return 'K-Pop';
  if (n.includes('indie')) return 'Indie';
  if (n.includes('punk')) return 'Punk';
  return null;
}

// ---------- musicbrainz ----------
const MB_UA = 'IzzysGameEncore/1.0 (family game importer)';
async function mb(path) {
  await sleep(1100);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch('https://musicbrainz.org/ws/2' + path, {
      headers: { 'User-Agent': MB_UA, Accept: 'application/json' },
    }).catch(() => null);
    if (!res) { await sleep(2000); continue; }
    if (res.status === 503) { await sleep(3000); continue; }
    if (!res.ok) return null;
    return res.json();
  }
  return null;
}
async function musicbrainzFacts(name) {
  const search = await mb('/artist?limit=3&query=' + encodeURIComponent('artist:"' + name.replace(/"/g, '') + '"'));
  const hit = search && search.artists && search.artists.find((a) => a.score >= 90);
  if (!hit) return {};
  const facts = {
    type: hit.type || null,
    gender: hit.gender ? hit.gender.toLowerCase() : null,
    country: hit.country || (hit.area && hit.area['iso-3166-1-codes'] && hit.area['iso-3166-1-codes'][0]) || null,
    begin: hit['life-span'] && Number(String(hit['life-span'].begin || '').slice(0, 4)) || null,
  };
  if (facts.type === 'Group') {
    const detail = await mb('/artist/' + hit.id + '?inc=artist-rels');
    if (detail && detail.relations) {
      const members = detail.relations.filter((r) => r.type === 'member of band' && !r.ended);
      if (members.length >= 2) facts.members = members.length;
    }
  }
  return facts;
}

// ---------- discovery ----------
// Deezer's per-genre charts all return the same global list, so discovery is
// a breadth-first crawl: seed with the global chart + the curated names
// (resolved via search), then expand through related-artists, keeping anyone
// above the fan threshold. Genre comes from each artist's albums later.
async function discover(seedNames) {
  const byId = new Map();
  const queue = [];
  const visit = (a) => {
    if (!a || !a.id || !a.name || byId.has(a.id)) return;
    const fans = a.nb_fan || 0;
    if (fans && fans < MIN_FANS) return;
    byId.set(a.id, { id: a.id, name: a.name, fans, picture: a.picture_medium || '', genre: null });
    queue.push(a.id);
  };

  const chart = await dz('/chart/0/artists?limit=100');
  for (const a of chart.data || []) visit(a);
  console.log('seeded from global chart: ' + byId.size);

  for (const name of seedNames) {
    const s = await dz('/search/artist?q=' + encodeURIComponent(name) + '&limit=3');
    const exact = (s.data || []).find((a) => a.name.toLowerCase() === name.toLowerCase());
    if (exact) visit(exact);
  }
  console.log('after curated seeds: ' + byId.size);

  let hops = 0;
  while (queue.length && byId.size < Math.round(MAX_POOL * 1.4)) {
    const id = queue.shift();
    const rel = await dz('/artist/' + id + '/related?limit=25');
    for (const a of rel.data || []) visit(a);
    hops += 1;
    if (hops % 50 === 0) console.log('  crawled ' + hops + ' artists, pool: ' + byId.size);
  }
  console.log('discovery complete: ' + byId.size + ' artists (' + hops + ' related lookups)');
  return [...byId.values()];
}

// genre-id -> game genre cache (one /genre/{id} lookup per unknown id)
const genreCache = new Map();
async function gameGenreForId(gid) {
  if (!gid || gid <= 0) return null;
  if (genreCache.has(gid)) return genreCache.get(gid);
  const gd = await dz('/genre/' + gid);
  const mapped = mapDeezerGenre(gd && gd.name);
  genreCache.set(gid, mapped);
  return mapped;
}

// ---------- main ----------
const { Pool } = pg;
const pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
const seed = JSON.parse(readFileSync(new URL('../server/encore/artists.json', import.meta.url), 'utf8')).artists;
const seedByName = new Map(seed.map((a) => [a.name.toLowerCase(), a]));

console.log('Discovering artists on Deezer (min fans ' + MIN_FANS + ')…');
let found = await discover(seed.map((s) => s.name));

// chart entries sometimes omit nb_fan — backfill those few
for (const a of found) {
  if (!a.fans) {
    const detail = await dz('/artist/' + a.id);
    a.fans = (detail && detail.nb_fan) || 0;
    if (detail && !a.picture) a.picture = detail.picture_medium || '';
  }
}
found = found.filter((a) => a.fans >= MIN_FANS).sort((x, y) => y.fans - x.fans).slice(0, MAX_POOL);
console.log('Pool after fan filter/cap: ' + found.length + '. Enriching (Deezer albums + MusicBrainz ~1/s)…');

const finals = [];
let i = 0;
for (const a of found) {
  i += 1;
  const curated = seedByName.get(a.name.toLowerCase());
  let debut = curated?.debut || null;
  let genre = curated?.genre || a.genre || null;
  let members = curated?.members || null;
  let gender = curated?.gender || null;
  let country = curated?.country || null;

  if (!debut || !genre) {
    const albums = await dz('/artist/' + a.id + '/albums?limit=50');
    const items = (albums && albums.data) || [];
    const years = items.map((x) => Number(String(x.release_date || '').slice(0, 4))).filter((y) => y > 1900);
    if (!debut && years.length) debut = Math.min(...years);
    if (!genre) {
      for (const item of items.slice(0, 3)) {
        genre = await gameGenreForId(item.genre_id);
        if (genre) break;
      }
    }
  }
  if (!genre) continue;

  if (!members || !gender || !country || !debut) {
    const facts = await musicbrainzFacts(a.name);
    if (!country) country = facts.country || null;
    if (!debut) debut = facts.begin || null;
    if (!gender) gender = facts.type === 'Group' ? 'mixed' : (facts.gender || null);
    if (!members) members = facts.type === 'Group' ? (facts.members || 4) : 1;
  }
  if (!debut || !gender || !country) continue;

  finals.push({
    name: a.name, debut, members: members || 1, gender, genre, country,
    fans: a.fans, imageUrl: a.picture || '',
  });
  if (i % 25 === 0) console.log('  enriched ' + i + '/' + found.length + ' (kept ' + finals.length + ')');
}

for (const s of seed) {
  if (!finals.some((f) => f.name.toLowerCase() === s.name.toLowerCase())) {
    finals.push({ ...s, fans: Math.max(1, 300 - s.popularity) * 10000, imageUrl: '' });
  }
}

// Dedupe alias spellings (Jay-Z/JAY Z, 2Pac/Tupac, accent variants).
const normName = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
const ALIAS = { '2pac': 'tupac' };
const seenKeys = new Map();
const deduped = [];
finals.sort((x, y) => y.fans - x.fans || x.name.localeCompare(y.name));
for (const f of finals) {
  const k = ALIAS[normName(f.name)] || normName(f.name);
  const kept = seenKeys.get(k);
  if (kept) { if (!kept.imageUrl && f.imageUrl) kept.imageUrl = f.imageUrl; continue; }
  seenKeys.set(k, f);
  deduped.push(f);
}
finals.length = 0;
finals.push(...deduped);
console.log('Writing ' + finals.length + ' artists to the database…');
await pool.query(`CREATE TABLE IF NOT EXISTS encore_artists (
  id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL, debut INT NOT NULL,
  members INT NOT NULL, gender TEXT NOT NULL, genre TEXT NOT NULL,
  country TEXT NOT NULL, spotify_popularity INT NOT NULL DEFAULT 0,
  popularity_rank INT NOT NULL, image_url TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await pool.query('TRUNCATE encore_artists RESTART IDENTITY');
for (let rank = 0; rank < finals.length; rank++) {
  const f = finals[rank];
  await pool.query(
    `INSERT INTO encore_artists (name, debut, members, gender, genre, country, spotify_popularity, popularity_rank, image_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (name) DO NOTHING`,
    [f.name, f.debut, f.members, f.gender, f.genre, f.country, Math.min(100, Math.round(f.fans / 200000)), rank + 1, f.imageUrl]
  );
}
const count = await pool.query('SELECT COUNT(*)::int AS n FROM encore_artists');
console.log('Done: ' + count.rows[0].n + ' artists in the pool.');
console.log('Redeploy or POST /api/encore/reload-pool (logged in) to load them.');
await pool.end();
