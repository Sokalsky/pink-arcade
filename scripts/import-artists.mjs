/**
 * Encore artist importer.
 * Discovers popular artists via Spotify (genres × search), derives debut year
 * from each artist's earliest album, fills type/gender/members/country from
 * MusicBrainz, maps Spotify micro-genres onto the game's genre list, ranks the
 * pool by Spotify popularity, and upserts into the encore_artists table.
 *
 * Setup: .env at the repo root with SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET,
 * DATABASE_URL. Then:  node scripts/import-artists.mjs [--min-popularity 50]
 *
 * MusicBrainz allows ~1 request/second — a 1000-artist run takes 25–40 min.
 * The curated seed file always wins on conflicts (its facts are hand-checked).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';

// ---------- env ----------
const env = {};
try {
  for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
} catch { /* fall back to process.env */ }
const CLIENT_ID = env.SPOTIFY_CLIENT_ID || process.env.SPOTIFY_CLIENT_ID;
const CLIENT_SECRET = env.SPOTIFY_CLIENT_SECRET || process.env.SPOTIFY_CLIENT_SECRET;
const DATABASE_URL = env.DATABASE_URL || process.env.DATABASE_URL;
const MIN_POP = Number((process.argv.find((a) => a.startsWith('--min-popularity')) || '').split(/[= ]/)[1] || 50);
if (!CLIENT_ID || !CLIENT_SECRET || !DATABASE_URL) {
  console.error('Missing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET / DATABASE_URL (.env at repo root).');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- spotify ----------
let spotifyToken = null;
async function getToken() {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64'),
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error('Spotify auth failed: ' + res.status + ' ' + (await res.text()));
  spotifyToken = (await res.json()).access_token;
}
async function sp(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch('https://api.spotify.com/v1' + path, {
      headers: { Authorization: 'Bearer ' + spotifyToken },
    });
    if (res.status === 401) { await getToken(); continue; }
    if (res.status === 429) {
      const wait = (Number(res.headers.get('retry-after')) || 2) * 1000;
      console.log('  (spotify rate limit, waiting ' + wait + 'ms)');
      await sleep(wait); continue;
    }
    if (!res.ok) throw new Error('Spotify ' + path + ' -> ' + res.status);
    return res.json();
  }
  throw new Error('Spotify retries exhausted for ' + path);
}

// ---------- musicbrainz ----------
const MB_UA = 'IzzysGameEncore/1.0 (game importer)';
async function mb(path) {
  await sleep(1100); // MusicBrainz rate limit: ~1 req/s
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch('https://musicbrainz.org/ws/2' + path, {
      headers: { 'User-Agent': MB_UA, Accept: 'application/json' },
    });
    if (res.status === 503) { await sleep(3000); continue; }
    if (!res.ok) return null;
    return res.json();
  }
  return null;
}

// ---------- genre mapping (exported for tests) ----------
export function mapGenre(spotifyGenres) {
  const g = (spotifyGenres || []).join(' ').toLowerCase();
  if (!g) return null;
  if (/k-?pop/.test(g)) return 'K-Pop';
  if (/reggaeton|latin|corrido|banda|cumbia|bachata|mariachi/.test(g)) return 'Latin';
  if (/hip hop|rap|drill|grime/.test(g)) return 'Hip-Hop';
  if (/\br&b\b|neo soul|new jack swing/.test(g)) return 'R&B';
  if (/\bsoul\b|motown|funk/.test(g)) return 'Soul';
  if (/country|bluegrass|red dirt/.test(g)) return 'Country';
  if (/metal|deathcore|metalcore/.test(g)) return 'Metal';
  if (/punk|emo|hardcore/.test(g)) return 'Punk';
  if (/reggae|dancehall|ska/.test(g)) return 'Reggae';
  if (/jazz|swing|bossa/.test(g)) return 'Jazz';
  if (/folk|americana|singer-songwriter/.test(g)) return 'Folk';
  if (/edm|house|techno|electro|dubstep|trance|dance pop|big room|future bass|drum and bass/.test(g)) return 'Electronic';
  if (/indie/.test(g)) return 'Indie';
  if (/alternative|alt rock|garage rock|art rock|shoegaze/.test(g)) return 'Alternative';
  if (/rock|grunge|britpop|new wave|psychedelic/.test(g)) return 'Rock';
  if (/pop/.test(g)) return 'Pop';
  return null;
}

const SEARCH_GENRES = [
  'pop', 'rock', 'hip hop', 'rap', 'r&b', 'country', 'edm', 'house', 'indie',
  'metal', 'punk', 'latin', 'reggaeton', 'k-pop', 'jazz', 'soul', 'folk',
  'reggae', 'alternative rock', 'classic rock', 'dance pop', 'soft rock',
  'new wave', 'grunge', 'britpop', 'singer-songwriter', 'trap', 'drill',
  'afrobeats',
];
const PLAYLIST_TERMS = [
  'top hits', 'all time hits', 'billboard hot 100', '80s hits', '90s hits',
  '2000s hits', '2010s hits', 'classic rock hits', 'country hits', 'rap hits',
  'rnb classics', 'edm hits', 'latin hits', 'kpop hits', 'one hit wonders',
  'greatest songs of all time', 'oldies', 'throwback hits',
];

// An artist counts as "usable" if their own Spotify genre list maps onto one
// of the game's genres — this filters the garbage the loose search matching
// lets through, and guarantees a genre chip for every artist.
function usable(a) {
  return a && a.popularity >= MIN_POP && mapGenre(a.genres) !== null;
}

async function discover() {
  const byId = new Map();
  const add = (a) => { if (usable(a) && !byId.has(a.id)) byId.set(a.id, a); };

  // Channel 1: genre-filtered artist search (unquoted — quoted form 400s now).
  for (const genre of SEARCH_GENRES) {
    for (const offset of [0, 50]) {
      try {
        const data = await sp('/search?type=artist&limit=50&offset=' + offset +
          '&q=' + encodeURIComponent('genre:' + genre));
        for (const a of data.artists.items) add(a);
      } catch (e) { console.warn('  genre search failed:', genre, e.message); }
      await sleep(250);
    }
    console.log('after genre "' + genre + '": ' + byId.size);
  }

  // Channel 2: mine community playlists for artist names, then resolve each
  // unseen name through artist search (full objects incl. popularity/genres).
  const names = new Map(); // lower name -> display name
  for (const term of PLAYLIST_TERMS) {
    try {
      const found = await sp('/search?type=playlist&limit=5&q=' + encodeURIComponent(term));
      for (const pl of (found.playlists.items || []).filter(Boolean)) {
        try {
          const tracks = await sp('/playlists/' + pl.id + '/tracks?limit=100&fields=items(track(artists(name)))');
          for (const item of tracks.items || []) {
            for (const art of item.track?.artists || []) {
              if (art.name) names.set(art.name.toLowerCase(), art.name);
            }
          }
        } catch { /* editorial playlists 404 for new apps — skip */ }
        await sleep(250);
      }
    } catch (e) { console.warn('  playlist search failed:', term, e.message); }
    console.log('after playlists "' + term + '": ' + names.size + ' names, ' + byId.size + ' artists');
  }

  const known = new Set([...byId.values()].map((a) => a.name.toLowerCase()));
  const missing = [...names.entries()].filter(([k]) => !known.has(k));
  console.log('resolving ' + missing.length + ' playlist-only names…');
  let resolved = 0;
  for (const [, display] of missing) {
    try {
      const data = await sp('/search?type=artist&limit=3&q=' + encodeURIComponent(display));
      const exact = data.artists.items.find((a) => a.name.toLowerCase() === display.toLowerCase());
      if (exact) { add(exact); resolved += 1; }
    } catch { /* skip */ }
    await sleep(200);
  }
  console.log('resolved ' + resolved + ' extra artists from playlists. total: ' + byId.size);
  return [...byId.values()].sort((a, b) => b.popularity - a.popularity);
}

async function earliestReleaseYear(artistId) {
  try {
    const data = await sp('/artists/' + artistId + '/albums?include_groups=album,single&limit=50');
    let min = null;
    for (const album of data.items) {
      const y = Number(String(album.release_date || '').slice(0, 4));
      if (Number.isInteger(y) && y > 1900 && (!min || y < min)) min = y;
    }
    return min;
  } catch { return null; }
}

async function musicbrainzFacts(name) {
  const search = await mb('/artist?limit=3&query=' + encodeURIComponent('artist:"' + name.replace(/"/g, '') + '"'));
  const hit = search && search.artists && search.artists.find((a) => a.score >= 90);
  if (!hit) return {};
  const facts = {
    type: hit.type || null,                                  // Group | Person
    gender: hit.gender ? hit.gender.toLowerCase() : null,    // persons only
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

// ---------- main ----------
const { Pool } = pg;
const pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
const seed = JSON.parse(readFileSync(new URL('../server/encore/artists.json', import.meta.url), 'utf8')).artists;
const seedByName = new Map(seed.map((a) => [a.name.toLowerCase(), a]));

await getToken();
console.log('Spotify authenticated. Discovering artists (min popularity ' + MIN_POP + ')…');
let found = await discover();
const MAX_ENRICH = Number((process.argv.find((a) => a.startsWith('--max')) || '').split(/[= ]/)[1] || 1200);
if (found.length > MAX_ENRICH) found = found.slice(0, MAX_ENRICH);
console.log('Total discovered: ' + found.length + ' (enrich cap ' + MAX_ENRICH + '). Enriching (MusicBrainz ~1/s — grab a coffee)…');

const finals = [];
let i = 0;
for (const a of found) {
  i += 1;
  const curated = seedByName.get(a.name.toLowerCase());
  const genre = curated?.genre || mapGenre(a.genres);
  if (!genre) { continue; } // no usable genre signal -> skip
  let debut = curated?.debut || null;
  let members = curated?.members || null;
  let gender = curated?.gender || null;
  let country = curated?.country || null;
  if (!debut) debut = await earliestReleaseYear(a.id);
  if (!members || !gender || !country || !debut) {
    const facts = await musicbrainzFacts(a.name);
    if (!country) country = facts.country || null;
    if (!debut) debut = facts.begin || null;
    if (!gender) gender = facts.type === 'Group' ? 'mixed' : (facts.gender || null);
    if (!members) members = facts.type === 'Group' ? (facts.members || 4) : 1;
  }
  if (!debut || !gender || !country) { continue; } // not enough verified data
  finals.push({
    name: a.name, debut, members: members || 1, gender, genre, country,
    spotifyPopularity: a.popularity,
    imageUrl: (a.images && a.images[0] && a.images[0].url) || '',
  });
  if (i % 25 === 0) console.log('  enriched ' + i + '/' + found.length + ' (kept ' + finals.length + ')');
}

// Curated seed entries always present even if discovery missed them.
for (const s of seed) {
  if (!finals.some((f) => f.name.toLowerCase() === s.name.toLowerCase())) {
    finals.push({ ...s, spotifyPopularity: Math.max(1, 101 - s.popularity), imageUrl: '' });
  }
}

finals.sort((x, y) => y.spotifyPopularity - x.spotifyPopularity || x.name.localeCompare(y.name));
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
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (name) DO NOTHING`,
    [f.name, f.debut, f.members, f.gender, f.genre, f.country, f.spotifyPopularity, rank + 1, f.imageUrl]
  );
}
const count = await pool.query('SELECT COUNT(*)::int AS n FROM encore_artists');
console.log('Done: ' + count.rows[0].n + ' artists in the pool.');
console.log('Restart/redeploy the arcade (or POST /api/encore/reload-pool while logged in) to load them.');
await pool.end();
