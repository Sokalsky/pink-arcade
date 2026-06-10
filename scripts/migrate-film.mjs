/**
 * One-time copy of Movie Grid data from the old FilmGame database into the
 * arcade database. Reads connection URLs from ~/Desktop/migrate-urls.txt
 * (line 1 = old FilmGame Postgres, line 2 = arcade Postgres) so credentials
 * stay off the command line and out of chat logs.
 *
 * Usage: node scripts/migrate-film.mjs
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createStore } from "../server/film/store.js";

const { Client } = pg;
const TABLES = ["movies", "movie_clues", "puzzles", "puzzle_plays", "puzzle_solves"];

const lines = (await readFile(join(homedir(), "Desktop", "migrate-urls.txt"), "utf8"))
  .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
if (lines.length < 2) {
  console.error("migrate-urls.txt needs 2 lines: old FilmGame URL, then arcade URL");
  process.exit(1);
}
const [oldUrl, newUrl] = lines;

const src = new Client({ connectionString: oldUrl, ssl: { rejectUnauthorized: false } });
const dst = new Client({ connectionString: newUrl, ssl: { rejectUnauthorized: false } });
await src.connect();
await dst.connect();
console.log("Connected to both databases.");

// Ensure film schema exists in the arcade DB (store creates it lazily).
const dstPool = { query: (...a) => dst.query(...a) };
const store = createStore({ pool: dstPool });
await store.getPuzzles(); // triggers schema creation
console.log("Arcade film schema ready.");

for (const table of TABLES) {
  const exists = await src.query(
    "SELECT to_regclass($1) AS t", ["public." + table]
  );
  if (!exists.rows[0].t) { console.log(`- ${table}: not in source, skipped`); continue; }

  const already = await dst.query(`SELECT COUNT(*)::int AS n FROM ${table}`);
  if (already.rows[0].n > 0) {
    console.log(`- ${table}: target already has ${already.rows[0].n} rows, skipped (won't overwrite)`);
    continue;
  }

  const { rows } = await src.query(`SELECT * FROM ${table}`);
  if (!rows.length) { console.log(`- ${table}: 0 rows`); continue; }

  const cols = Object.keys(rows[0]);
  const colList = cols.map((c) => `"${c}"`).join(", ");
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    const values = [];
    const params = [];
    let p = 1;
    for (const row of batch) {
      values.push("(" + cols.map(() => "$" + p++).join(",") + ")");
      for (const c of cols) {
        const v = row[c];
        params.push(v !== null && typeof v === "object" ? JSON.stringify(v) : v);
      }
    }
    await dst.query(`INSERT INTO ${table} (${colList}) VALUES ${values.join(",")}`, params);
  }
  if (cols.includes("id")) {
    await dst.query(
      `SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT MAX(id) FROM ${table}))`
    );
  }
  console.log(`- ${table}: copied ${rows.length} rows`);
}

console.log("\nVerification (arcade database):");
for (const table of TABLES) {
  const r = await dst.query(`SELECT COUNT(*)::int AS n FROM ${table}`).catch(() => null);
  console.log(`  ${table}: ${r ? r.rows[0].n : "?"} rows`);
}
await src.end();
await dst.end();
console.log("\nDone. Delete migrate-urls.txt now.");
