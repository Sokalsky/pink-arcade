import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const seedFile = new URL("../../public/film/data/puzzles.json", import.meta.url);
const GRID_CLUE_TYPE_LIMITS = {
  actor: 6,
  director: 1,
  quote: 3
};
const EXCLUDED_GRID_CLUE_TYPES = new Set(["writer", "composer"]);
const LINK_CLUE_TYPES = new Set(["actor", "director"]);
const PERSON_CLUE_TYPES = new Set(["actor", "director"]);
const FILLER_EXCLUDED_CLUE_TYPES = new Set([...PERSON_CLUE_TYPES, ...EXCLUDED_GRID_CLUE_TYPES]);
const FRANCHISE_OVERLAP_CLUE_TYPES = new Set(["actor", "director", "character", "keyword"]);
const STRONG_FRANCHISE_OVERLAP_CLUE_TYPES = new Set(["actor", "director", "character"]);
const LOW_QUALITY_KEYWORDS = new Set([
  "aftercreditsstinger",
  "admiring",
  "cliche",
  "duringcreditsstinger",
  "dubious",
  // TMDB meta-tags that say nothing about the movie itself
  "womandirector",
  "independentfilm",
  "criticallyacclaimed",
  "cultfilm",
  "cultclassic",
  "blockbuster",
  "remake",
  "sequel",
  "prequel",
  "spinoff",
  "reboot",
  "liveaction",
  "liveactionremake",
  "liveactionandanimation",
  "3d",
  "imax",
  "shortfilm",
  "bmovie",
  "directorialdebut",
  "ensemblecast",
  "femaleprotagonist",
  "maleprotagonist",
  "strongfemalelead",
  "voiceover",
  "narration",
  "nonlineartimeline",
  "titlespokenbycharacter",
  "famousscore",
  "oscarwinner",
  "blackandwhite"
]);
const ROW_FILLER_CLUE_TYPE_LIMITS = {
  character: 2,
  genre: 1,
  quote: 1
};
// Keyword-ish filler values shared by more than this many clue rows are too
// generic to anchor a tile ("violence" links to half the bank).
const MAX_FILLER_VALUE_SPREAD = 10;
const KEYWORD_DERIVED_CLUE_TYPES = new Set(["keyword", "setting", "location", "prop", "theme"]);
const MIN_FILLER_CARD_WORDS = 2;
const MAX_FILLER_CARD_WORDS = 3;
const RECENT_PUZZLE_HISTORY_LIMIT = 50;
const RECENT_MOVIE_COOLDOWN_GAME_COUNT = 12;
const CLEAN_CANDIDATE_PICK_POOL_SIZE = 50;
const DEFAULT_MOVIE_CLUE_TARGET = 18;
const DEFAULT_PUZZLE_BANK_SIZE = 150;
const PUZZLE_DIFFICULTY_PROFILES = [
  {
    key: "easy",
    label: "Easy",
    theme: "The linked answer shares a clear clue with every row.",
    targetClueDifficulty: 2,
    quota: 0.3,
    fillerTypeWeights: {
      character: 9,
      setting: 9,
      location: 9,
      prop: 8,
      genre: 6,
      theme: 5,
      quote: 5,
      keyword: 4
    }
  },
  {
    key: "medium",
    label: "Medium",
    theme: "The linked answer shares one clue with every row.",
    targetClueDifficulty: 3,
    quota: 0.45,
    fillerTypeWeights: {
      character: 8,
      setting: 8,
      location: 8,
      prop: 8,
      quote: 7,
      theme: 7,
      keyword: 5,
      genre: 4
    }
  },
  {
    key: "hard",
    label: "Hard",
    theme: "The linked answer is hidden behind tougher shared clues.",
    targetClueDifficulty: 4,
    quota: 0.25,
    fillerTypeWeights: {
      quote: 10,
      prop: 9,
      theme: 8,
      setting: 8,
      location: 7,
      keyword: 6,
      character: 4,
      genre: 2
    }
  }
];
const LEGACY_TILE_HINT_REPLACEMENTS = new Map([
  ["Cillian Murphy", ["Black-and-white hearing", "AEC testimony", "Security clearance fight"]],
  ["Joseph Gordon-Levitt", ["Silver bars", "Young Joe's payment", "Pocket-watch trade"]],
  ["Nancy Kerrigan", ["Knee attack", "Olympic scandal", "Lillehammer fallout"]],
  ["Russell Crowe", ["Brass knuckles investigator", "Jackson Healy", "Hired muscle"]],
  ["Saoirse Ronan", ["Ink-stained attic", "Jo's manuscript", "Publisher meeting"]],
  ["Tom Cruise", ["Motorbike cliff jump", "Ethan Hunt", "Runaway train roof"]],
  ["Zooey Deschanel", ["Department store singing", "Jovie", "Christmas Eve duet"]]
]);
const LEGACY_PERSON_TILE_TYPES = new Map([
  ["Florence Pugh", "actor"],
  ["Saoirse Ronan", "actor"],
  ["Timothee Chalamet", "actor"],
  ["Austin Butler", "actor"],
  ["Tom Cruise", "actor"],
  ["Rebecca Ferguson", "actor"],
  ["Baz Luhrmann", "director"],
  ["Russell Crowe", "actor"],
  ["Ryan Gosling", "actor"],
  ["Margot Robbie", "actor"],
  ["Zooey Deschanel", "actor"],
  ["Will Ferrell", "actor"],
  ["Michael Cera", "actor"],
  ["Shane Black", "director"],
  ["Laura Dern", "actor"],
  ["Adam Driver", "actor"],
  ["Alan Arkin", "actor"],
  ["Toni Collette", "actor"],
  ["Lakeith Stanfield", "actor"],
  ["Tessa Thompson", "actor"],
  ["Rian Johnson", "director"]
]);

export function createStore({ pool: injectedPool, databaseUrl, pgSslMode } = {}) {
  let pool = injectedPool || null;
  // Internal checks throughout this module branch on `databaseUrl` to decide
  // between database and seed-file mode. An injected pool implies a database,
  // so give the flag a truthy sentinel (getPool() returns the pool before the
  // URL would ever be used to connect).
  if (injectedPool && !databaseUrl) databaseUrl = "(injected pool)";
  let schemaReady;
  const personImageCache = new Map();

  function hasDatabase() {
    return Boolean(pool || databaseUrl);
  }

  async function getPool() {
    if (pool) {
      return pool;
    }

    if (!databaseUrl) {
      return null;
    }

    if (!pool) {
      const { Pool } = await import("pg");
      pool = new Pool({
        connectionString: databaseUrl,
        ssl: pgSslMode === "require" ? { rejectUnauthorized: false } : undefined
      });
    }

    return pool;
  }

  async function ensureSchema() {
    const activePool = await getPool();

    if (!activePool) {
      return false;
    }

    if (!schemaReady) {
      schemaReady = (async () => {
        await activePool.query(`
          CREATE TABLE IF NOT EXISTS movies (
            id BIGSERIAL PRIMARY KEY,
            title TEXT NOT NULL,
            year INTEGER,
            watched BOOLEAN NOT NULL DEFAULT TRUE,
            notes TEXT NOT NULL DEFAULT '',
            tags JSONB NOT NULL DEFAULT '[]'::jsonb,
            watched_by JSONB NOT NULL DEFAULT '[]'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await activePool.query(`
          ALTER TABLE movies
          ADD COLUMN IF NOT EXISTS watched_by JSONB NOT NULL DEFAULT '[]'::jsonb;
        `);

        await activePool.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS movies_title_year_unique
          ON movies (lower(title), COALESCE(year, 0));
        `);

        await activePool.query(`
          CREATE TABLE IF NOT EXISTS puzzles (
            id TEXT PRIMARY KEY,
            number INTEGER UNIQUE,
            mode TEXT NOT NULL DEFAULT 'Original',
            title TEXT NOT NULL,
            theme TEXT NOT NULL,
            difficulty TEXT NOT NULL,
            spine_column INTEGER NOT NULL CHECK (spine_column >= 0 AND spine_column <= 3),
            puzzle JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await activePool.query(`
          CREATE TABLE IF NOT EXISTS puzzle_plays (
            id BIGSERIAL PRIMARY KEY,
            puzzle_id TEXT NOT NULL,
            movie_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
            puzzle JSONB,
            source TEXT NOT NULL DEFAULT 'unknown',
            played_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await activePool.query(`
          ALTER TABLE puzzle_plays
          ADD COLUMN IF NOT EXISTS puzzle JSONB;
        `);

        await activePool.query(`
          ALTER TABLE puzzle_plays
          ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'unknown';
        `);

        await activePool.query(`
          CREATE INDEX IF NOT EXISTS puzzle_plays_played_at_idx
          ON puzzle_plays (played_at DESC);
        `);

        await activePool.query(`
          CREATE TABLE IF NOT EXISTS puzzle_solves (
            id BIGSERIAL PRIMARY KEY,
            puzzle_id TEXT NOT NULL,
            movie_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
            puzzle JSONB,
            board JSONB NOT NULL DEFAULT '[]'::jsonb,
            moves INTEGER NOT NULL DEFAULT 0,
            solved_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await activePool.query(`
          CREATE INDEX IF NOT EXISTS puzzle_solves_solved_at_idx
          ON puzzle_solves (solved_at DESC);
        `);

        await activePool.query(`
          CREATE TABLE IF NOT EXISTS movie_clues (
            id BIGSERIAL PRIMARY KEY,
            movie_id BIGINT NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
            clue_type TEXT NOT NULL,
            value TEXT NOT NULL,
            normalized_value TEXT NOT NULL,
            display_text TEXT NOT NULL DEFAULT '',
            hint_text TEXT NOT NULL DEFAULT '',
            image_url TEXT NOT NULL DEFAULT '',
            image_source TEXT NOT NULL DEFAULT '',
            external_id TEXT NOT NULL DEFAULT '',
            difficulty INTEGER NOT NULL DEFAULT 3 CHECK (difficulty >= 1 AND difficulty <= 5),
            source TEXT NOT NULL DEFAULT 'manual',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        await activePool.query(`
          ALTER TABLE movie_clues
          ADD COLUMN IF NOT EXISTS image_url TEXT NOT NULL DEFAULT '',
          ADD COLUMN IF NOT EXISTS image_source TEXT NOT NULL DEFAULT '',
          ADD COLUMN IF NOT EXISTS external_id TEXT NOT NULL DEFAULT '';
        `);

        await activePool.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS movie_clues_movie_type_value_unique
          ON movie_clues (movie_id, clue_type, normalized_value);
        `);

        await activePool.query(`
          CREATE INDEX IF NOT EXISTS movie_clues_link_lookup
          ON movie_clues (normalized_value, clue_type, movie_id);
        `);

        await activePool.query(`
          CREATE OR REPLACE FUNCTION clue_rank(clue_type TEXT)
          RETURNS INTEGER
          LANGUAGE SQL
          IMMUTABLE
          AS $$
            SELECT CASE lower(clue_type)
              WHEN 'director' THEN 10
              WHEN 'writer' THEN 9
              WHEN 'actor' THEN 8
              WHEN 'composer' THEN 7
              WHEN 'character' THEN 7
              WHEN 'quote' THEN 6
              WHEN 'setting' THEN 6
              WHEN 'location' THEN 6
              WHEN 'prop' THEN 5
              WHEN 'theme' THEN 4
              WHEN 'keyword' THEN 3
              WHEN 'genre' THEN 2
              ELSE 1
            END;
          $$;
        `);

        await seedPuzzlesIfEmpty(activePool);
        await syncSeedPuzzles(activePool);
      })();
    }

    await schemaReady;
    return true;
  }

  async function seedPuzzlesIfEmpty(activePool) {
    const count = await activePool.query("SELECT COUNT(*)::int AS count FROM puzzles");

    if (count.rows[0].count > 0) {
      return;
    }

    const seed = await readSeedPuzzles();

    for (const puzzle of seed.puzzles) {
      await upsertPuzzle(activePool, puzzle);
    }
  }

  async function syncSeedPuzzles(activePool) {
    const seed = await readSeedPuzzles();

    for (const puzzle of seed.puzzles) {
      await upsertPuzzle(activePool, puzzle);
    }
  }

  async function getPuzzles() {
    if (!databaseUrl) {
      const seed = await readSeedPuzzles();
      return {
        source: "seed",
        puzzles: await addPuzzleTileImages(seed.puzzles, {
          activePool: null,
          personImageCache
        })
      };
    }

    try {
      await ensureSchema();
      const activePool = await getPool();
      const result = await activePool.query(`
        SELECT puzzle
        FROM puzzles
        ORDER BY number ASC, created_at ASC
      `);

      return {
        source: "database",
        puzzles: await addPuzzleTileImages(result.rows.map((row) => row.puzzle), {
          activePool,
          personImageCache
        })
      };
    } catch (error) {
      console.error("Database puzzle read failed; falling back to seed JSON.", error);
      const seed = await readSeedPuzzles();
      return {
        source: "seed",
        puzzles: await addPuzzleTileImages(seed.puzzles, {
          activePool: null,
          personImageCache
        })
      };
    }
  }

  async function getNextPuzzle(options = {}) {
    if (!databaseUrl) {
      const seed = await readSeedPuzzles();
      const puzzles = await addPuzzleTileImages(seed.puzzles, {
        activePool: null,
        personImageCache
      });
      const currentEntry = getCurrentSelectionEntry(options);
      const selectedIndex = selectWeightedPuzzleIndex(puzzles, {
        currentPuzzleId: options.currentPuzzleId,
        history: currentEntry ? [currentEntry] : []
      });

      return {
        source: "seed",
        puzzle: puzzles[selectedIndex],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const history = await getSelectionHistory(activePool, options);
    const savedPuzzleResult = await activePool.query(`
      SELECT puzzle
      FROM puzzles
      ORDER BY number ASC, created_at ASC
    `);
    const savedPuzzles = savedPuzzleResult.rows.map((row) => row.puzzle);
    const savedIndex = selectFreshPuzzleIndex(savedPuzzles, {
      currentPuzzleId: options.currentPuzzleId,
      history
    });

    if (savedIndex !== null) {
      const selectedPuzzle = savedPuzzles[savedIndex];
      await recordPuzzlePlay(activePool, selectedPuzzle, { source: "saved" });

      const [puzzle] = await addPuzzleTileImages([selectedPuzzle], {
        activePool,
        personImageCache
      });

      return {
        source: "database",
        puzzle,
        databaseConfigured: true
      };
    }

    const generatedPuzzle = await getNextGeneratedPuzzle(activePool, {
      history,
      number: await getNextPlayNumber(activePool)
    });

    if (generatedPuzzle) {
      await recordPuzzlePlay(activePool, generatedPuzzle, { source: "generated" });
      const [puzzle] = await addPuzzleTileImages([generatedPuzzle], {
        activePool,
        personImageCache
      });

      return {
        source: "database",
        generated: true,
        puzzle,
        databaseConfigured: true
      };
    }

    if (!savedPuzzles.length) {
      const error = new Error("No puzzles are available yet.");
      error.statusCode = 404;
      throw error;
    }

    const error = new Error("No unused puzzles are available. Generate a puzzle bank in the Library.");
    error.statusCode = 409;
    throw error;
  }

  async function getSelectionHistory(activePool, options = {}) {
    const historyResult = await activePool.query(
      `
        SELECT
          puzzle_id AS "puzzleId",
          movie_keys AS "movieKeys"
        FROM puzzle_plays
        ORDER BY played_at DESC
        LIMIT $1
      `,
      [RECENT_PUZZLE_HISTORY_LIMIT]
    );
    const currentEntry = getCurrentSelectionEntry(options);

    if (!currentEntry) {
      return historyResult.rows;
    }

    return [currentEntry, ...historyResult.rows];
  }

  async function getNextPlayNumber(activePool) {
    const result = await activePool.query("SELECT COUNT(*)::int AS count FROM puzzle_plays");
    return result.rows[0].count + 1;
  }

  async function getNextGeneratedPuzzle(activePool, { history, number }) {
    const rows = await getPuzzleCandidateRows(activePool);
    const candidates = buildPuzzleCandidatesFromClues(rows, undefined, {
      difficultyProfiles: PUZZLE_DIFFICULTY_PROFILES
    });

    if (!candidates.length) {
      return null;
    }

    const selectedIndex = selectWeightedCandidateIndex(candidates, { history });
    return buildPuzzleFromCandidate(candidates[selectedIndex], { number });
  }

  async function generatePuzzleBank(options = {}) {
    if (!databaseUrl) {
      const error = new Error("DATABASE_URL is not configured.");
      error.statusCode = 503;
      throw error;
    }

    await ensureSchema();
    const activePool = await getPool();
    const count = clampInteger(options.count, 1, 300, DEFAULT_PUZZLE_BANK_SIZE);
    const replaceExisting = options.replaceExisting !== false && options.replace_existing !== false;

    if (replaceExisting) {
      await activePool.query("DELETE FROM puzzles WHERE id LIKE 'bank-%'");
    }

    const existingPuzzleResult = await activePool.query(`
      SELECT puzzle
      FROM puzzles
      ORDER BY number ASC, created_at ASC
    `);
    const existingPuzzles = existingPuzzleResult.rows.map((row) => row.puzzle);
    const usedMovieKeys = new Set(existingPuzzles.flatMap(getPuzzleMovieKeys));
    const usedLinkedMovieKeys = new Set(existingPuzzles.map((puzzle) => normalizeClueValue(puzzle.spine?.answer)).filter(Boolean));
    const rows = await getPuzzleCandidateRows(activePool);
    const candidates = buildPuzzleCandidatesFromClues(rows, undefined, {
      difficultyProfiles: PUZZLE_DIFFICULTY_PROFILES
    });
    const selectedCandidates = selectPuzzleBankCandidates(candidates, {
      count,
      usedLinkedMovieKeys,
      usedMovieKeys
    });
    let nextNumber = await getNextPuzzleNumber(activePool);
    const puzzles = [];

    for (const candidate of selectedCandidates) {
      const puzzle = buildPuzzleFromCandidate(candidate, {
        idPrefix: "bank",
        number: nextNumber
      });

      await upsertPuzzle(activePool, puzzle);
      puzzles.push(puzzle);
      nextNumber += 1;
    }

    return {
      source: "database",
      requestedCount: count,
      generatedCount: puzzles.length,
      candidateCount: candidates.length,
      replacedExisting: replaceExisting,
      puzzles,
      databaseConfigured: true
    };
  }

  async function getNextPuzzleNumber(activePool) {
    const result = await activePool.query("SELECT COALESCE(MAX(number), 0)::int AS max_number FROM puzzles");
    return result.rows[0].max_number + 1;
  }

  async function recordPuzzlePlay(activePool, puzzle, options = {}) {
    await activePool.query(
      `
        INSERT INTO puzzle_plays (puzzle_id, movie_keys, puzzle, source)
        VALUES ($1, $2::jsonb, $3::jsonb, $4)
      `,
      [
        puzzle.id,
        JSON.stringify(getPuzzleMovieKeys(puzzle)),
        JSON.stringify(puzzle),
        options.source || "unknown"
      ]
    );
  }

  async function getPuzzleCandidateRows(activePool) {
    const result = await activePool.query(`
      SELECT
        c.id,
        c.movie_id AS "movieId",
        c.clue_type AS "clueType",
        c.value,
        c.normalized_value AS "normalizedValue",
        c.display_text AS "displayText",
        c.hint_text AS "hintText",
        c.image_url AS "imageUrl",
        c.image_source AS "imageSource",
        c.external_id AS "externalId",
        c.difficulty,
        c.source,
        m.title AS "movieTitle",
        m.year AS "movieYear"
      FROM movie_clues c
      JOIN movies m ON m.id = c.movie_id
      ORDER BY c.movie_id, clue_rank(c.clue_type) DESC, c.difficulty DESC, lower(c.value)
    `);

    return result.rows;
  }

  async function getPuzzlePlayHistory(options = {}) {
    if (!databaseUrl) {
      return {
        source: "none",
        plays: [],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const limit = clampInteger(options.limit, 1, 100, 20);
    const result = await activePool.query(
      `
        SELECT
          id,
          puzzle_id AS "puzzleId",
          movie_keys AS "movieKeys",
          puzzle,
          source,
          played_at AS "playedAt"
        FROM puzzle_plays
        ORDER BY played_at DESC
        LIMIT $1
      `,
      [limit]
    );

    return {
      source: "database",
      plays: result.rows,
      databaseConfigured: true
    };
  }

  async function recordPuzzleSolve(input = {}) {
    if (!databaseUrl) {
      return {
        source: "none",
        databaseConfigured: false
      };
    }

    const puzzle = input.puzzle && typeof input.puzzle === "object" ? input.puzzle : null;
    const puzzleId = normalizeOptionalString(input.puzzleId || input.puzzle_id || puzzle?.id);

    if (!puzzleId) {
      const error = new Error("puzzleId is required.");
      error.statusCode = 400;
      throw error;
    }

    await ensureSchema();
    const activePool = await getPool();
    const movieKeys = normalizeStringArray(input.movieKeys || input.movie_keys).length
      ? normalizeStringArray(input.movieKeys || input.movie_keys).map(normalizeClueValue).filter(Boolean)
      : (puzzle ? getPuzzleMovieKeys(puzzle) : []);
    const board = Array.isArray(input.board) ? input.board.map(String) : [];
    const moves = clampInteger(input.moves, 0, 999, 0);
    const result = await activePool.query(
      `
        INSERT INTO puzzle_solves (puzzle_id, movie_keys, puzzle, board, moves)
        VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5)
        RETURNING
          id,
          puzzle_id AS "puzzleId",
          movie_keys AS "movieKeys",
          moves,
          solved_at AS "solvedAt"
      `,
      [
        puzzleId,
        JSON.stringify(movieKeys),
        puzzle ? JSON.stringify(puzzle) : null,
        JSON.stringify(board),
        moves
      ]
    );

    return {
      source: "database",
      solve: result.rows[0],
      databaseConfigured: true
    };
  }

  async function getPuzzleSolveHistory(options = {}) {
    if (!databaseUrl) {
      return {
        source: "none",
        solves: [],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const limit = clampInteger(options.limit, 1, 100, 20);
    const result = await activePool.query(
      `
        SELECT
          id,
          puzzle_id AS "puzzleId",
          movie_keys AS "movieKeys",
          puzzle,
          board,
          moves,
          solved_at AS "solvedAt"
        FROM puzzle_solves
        ORDER BY solved_at DESC
        LIMIT $1
      `,
      [limit]
    );

    return {
      source: "database",
      solves: result.rows,
      databaseConfigured: true
    };
  }

  async function getMovies() {
    if (!databaseUrl) {
      return {
        source: "none",
        movies: [],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const result = await activePool.query(`
      SELECT
        id,
        title,
        year,
        watched,
        notes,
        tags,
        watched_by AS "watchedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM movies
      ORDER BY lower(title), year NULLS LAST
    `);

    return {
      source: "database",
      movies: result.rows,
      databaseConfigured: true
    };
  }

  async function importMovies(input) {
    if (!databaseUrl) {
      const error = new Error("DATABASE_URL is not configured.");
      error.statusCode = 503;
      throw error;
    }

    await ensureSchema();
    const activePool = await getPool();
    const movies = normalizeMovieInput(input);
    const imported = [];

    for (const movie of movies) {
      const result = await activePool.query(
        `
          INSERT INTO movies (title, year, watched, notes, tags, watched_by, updated_at)
          VALUES ($1, $2, TRUE, $3, $4::jsonb, $5::jsonb, now())
          ON CONFLICT (lower(title), COALESCE(year, 0))
          DO UPDATE SET
            watched = TRUE,
            notes = CASE
              WHEN movies.notes = '' THEN EXCLUDED.notes
              WHEN EXCLUDED.notes = '' OR movies.notes = EXCLUDED.notes THEN movies.notes
              ELSE movies.notes || E'\n' || EXCLUDED.notes
            END,
            tags = (
              SELECT COALESCE(jsonb_agg(DISTINCT tag.value), '[]'::jsonb)
              FROM jsonb_array_elements_text(movies.tags || EXCLUDED.tags) AS tag(value)
            ),
            watched_by = (
              SELECT COALESCE(jsonb_agg(DISTINCT viewer.value), '[]'::jsonb)
              FROM jsonb_array_elements_text(movies.watched_by || EXCLUDED.watched_by) AS viewer(value)
            ),
            updated_at = now()
          RETURNING
            id,
            title,
            year,
            watched,
            notes,
            tags,
            watched_by AS "watchedBy",
            created_at AS "createdAt",
            updated_at AS "updatedAt"
        `,
        [movie.title, movie.year, movie.notes, JSON.stringify(movie.tags), JSON.stringify(movie.watchedBy)]
      );

      imported.push(result.rows[0]);
    }

    return {
      importedCount: imported.length,
      movies: imported
    };
  }

  async function savePuzzle(puzzle) {
    if (!databaseUrl) {
      const error = new Error("DATABASE_URL is not configured.");
      error.statusCode = 503;
      throw error;
    }

    validatePuzzleShape(puzzle);
    await ensureSchema();
    const activePool = await getPool();
    await upsertPuzzle(activePool, puzzle);

    return {
      puzzle
    };
  }

  async function importMovieClues(input) {
    if (!databaseUrl) {
      const error = new Error("DATABASE_URL is not configured.");
      error.statusCode = 503;
      throw error;
    }

    await ensureSchema();
    const activePool = await getPool();
    const clues = normalizeClueInput(input);
    const imported = [];

    for (const clue of clues) {
      const movie = await resolveMovieForClue(activePool, clue);

      imported.push({
        ...await upsertMovieClue(activePool, movie, clue),
        movie
      });
    }

    return {
      importedCount: imported.length,
      clues: imported
    };
  }

  async function enrichMovieClues(options = {}) {
    if (!databaseUrl) {
      const error = new Error("DATABASE_URL is not configured.");
      error.statusCode = 503;
      throw error;
    }

    const tmdbReadAccessToken = normalizeOptionalString(
      options.tmdbReadAccessToken || options.tmdbToken || process.env.TMDB_READ_ACCESS_TOKEN
    );
    const tmdbApiKey = normalizeOptionalString(options.tmdbApiKey || process.env.TMDB_API_KEY);

    if (!tmdbReadAccessToken && !tmdbApiKey) {
      const error = new Error("TMDB_READ_ACCESS_TOKEN or TMDB_API_KEY is not configured.");
      error.statusCode = 503;
      throw error;
    }

    await ensureSchema();
    const activePool = await getPool();
    const limit = clampInteger(options.limit, 1, 200, 40);
    const targetClueCount = clampInteger(options.targetClueCount || options.target_clue_count, 6, 40, DEFAULT_MOVIE_CLUE_TARGET);
    const dryRun = options.dryRun === true || options.dryRun === "true";
    const imageSize = normalizeTmdbImageSize(options.imageSize || process.env.TMDB_PROFILE_IMAGE_SIZE || "w185");
    const movieResult = await activePool.query(
      `
        SELECT
          m.id,
          m.title,
          m.year,
          COUNT(c.id)::int AS "clueCount"
        FROM movies m
        LEFT JOIN movie_clues c ON c.movie_id = m.id
        WHERE m.watched = TRUE
        GROUP BY m.id, m.title, m.year
        HAVING COUNT(c.id)::int < $1
        ORDER BY COUNT(c.id)::int ASC, lower(m.title), m.year NULLS LAST
        LIMIT $2
      `,
      [targetClueCount, limit]
    );
    const enriched = [];
    const skipped = [];
    const errors = [];
    let importedCount = 0;

    for (const movie of movieResult.rows) {
      try {
        const match = await findTmdbMovie(movie, {
          tmdbApiKey,
          tmdbReadAccessToken
        });

        if (!match) {
          skipped.push({
            movie: formatMovieTitle(movie),
            reason: "No TMDb movie match found."
          });
          continue;
        }

        const details = await getTmdbMovieDetails(match.id, {
          tmdbApiKey,
          tmdbReadAccessToken
        });
        const clues = buildTmdbMovieClues(movie, details, { imageSize });
        const importedClues = [];

        if (!dryRun) {
          for (const clue of clues) {
            const normalized = normalizeClue({
              ...clue,
              movieId: movie.id,
              movieTitle: movie.title,
              year: movie.year
            });

            if (!normalized) {
              continue;
            }

            importedClues.push(await upsertMovieClue(activePool, movie, normalized));
          }
        }

        importedCount += dryRun ? clues.length : importedClues.length;
        enriched.push({
          movie: formatMovieTitle(movie),
          tmdbId: match.id,
          tmdbTitle: match.title,
          clueCountBefore: movie.clueCount,
          clueCountAdded: dryRun ? clues.length : importedClues.length
        });
      } catch (error) {
        errors.push({
          movie: formatMovieTitle(movie),
          error: error.message
        });
      }
    }

    return {
      source: "database",
      dryRun,
      searchedCount: movieResult.rows.length,
      enrichedMovieCount: enriched.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      importedCount,
      enriched,
      skipped,
      errors,
      databaseConfigured: true
    };
  }

  async function getMovieClues(filters = {}) {
    if (!databaseUrl) {
      return {
        source: "none",
        clues: [],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const { where, params } = buildMovieFilter(filters, "m");
    const limit = clampInteger(filters.limit, 1, 1000, 250);
    const result = await activePool.query(
      `
        SELECT
          c.id,
          c.movie_id AS "movieId",
          c.clue_type AS "clueType",
          c.value,
          c.normalized_value AS "normalizedValue",
          c.display_text AS "displayText",
          c.hint_text AS "hintText",
          c.image_url AS "imageUrl",
          c.image_source AS "imageSource",
          c.external_id AS "externalId",
          c.difficulty,
          c.source,
          c.created_at AS "createdAt",
          c.updated_at AS "updatedAt",
          m.title AS "movieTitle",
          m.year AS "movieYear"
        FROM movie_clues c
        JOIN movies m ON m.id = c.movie_id
        ${where}
        ORDER BY lower(m.title), m.year NULLS LAST, c.clue_type, lower(c.value)
        LIMIT ${limit}
      `,
      params
    );

    return {
      source: "database",
      clues: result.rows,
      databaseConfigured: true
    };
  }

  async function getMovieLinks(filters = {}) {
    if (!databaseUrl) {
      return {
        source: "none",
        links: [],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const movie = await resolveMovieReference(activePool, filters);
    const limit = clampInteger(filters.limit, 1, 500, 100);
    const result = await activePool.query(
      `
        SELECT
          other_movie.id AS "linkedMovieId",
          other_movie.title AS "linkedMovieTitle",
          other_movie.year AS "linkedMovieYear",
          own.id AS "ownClueId",
          own.clue_type AS "ownClueType",
          own.value AS "ownValue",
          own.display_text AS "ownDisplayText",
          own.hint_text AS "ownHintText",
          own.image_url AS "ownImageUrl",
          own.image_source AS "ownImageSource",
          own.external_id AS "ownExternalId",
          other.id AS "linkedClueId",
          other.clue_type AS "linkedClueType",
          other.value AS "linkedValue",
          other.display_text AS "linkedDisplayText",
          other.hint_text AS "linkedHintText",
          other.image_url AS "linkedImageUrl",
          other.image_source AS "linkedImageSource",
          other.external_id AS "linkedExternalId",
          other.difficulty AS "linkedDifficulty",
          other.source AS "linkedSource"
        FROM movie_clues own
        JOIN movie_clues other
          ON other.normalized_value = own.normalized_value
          AND other.movie_id <> own.movie_id
        JOIN movies other_movie ON other_movie.id = other.movie_id
        WHERE own.movie_id = $1
        ORDER BY
          clue_rank(own.clue_type) DESC,
          other.difficulty DESC,
          lower(other_movie.title)
        LIMIT ${limit}
      `,
      [movie.id]
    );

    return {
      source: "database",
      movie,
      links: result.rows,
      databaseConfigured: true
    };
  }

  async function getPuzzleCandidates(options = {}) {
    if (!databaseUrl) {
      return {
        source: "none",
        candidates: [],
        databaseConfigured: false
      };
    }

    await ensureSchema();
    const activePool = await getPool();
    const limit = clampInteger(options.limit, 1, 50, 12);
    const candidates = buildPuzzleCandidatesFromClues(await getPuzzleCandidateRows(activePool), limit);

    return {
      source: "database",
      candidates,
      databaseConfigured: true
    };
  }

  async function enrichActorHeadshots(options = {}) {
    if (!databaseUrl) {
      const error = new Error("DATABASE_URL is not configured.");
      error.statusCode = 503;
      throw error;
    }

    const tmdbReadAccessToken = normalizeOptionalString(
      options.tmdbReadAccessToken || options.tmdbToken || process.env.TMDB_READ_ACCESS_TOKEN
    );
    const tmdbApiKey = normalizeOptionalString(options.tmdbApiKey || process.env.TMDB_API_KEY);

    if (!tmdbReadAccessToken && !tmdbApiKey) {
      const error = new Error("TMDB_READ_ACCESS_TOKEN or TMDB_API_KEY is not configured.");
      error.statusCode = 503;
      throw error;
    }

    await ensureSchema();
    const activePool = await getPool();
    const limit = clampInteger(options.limit, 1, 250, 50);
    const dryRun = options.dryRun === true || options.dryRun === "true";
    const imageSize = normalizeTmdbImageSize(options.imageSize || process.env.TMDB_PROFILE_IMAGE_SIZE || "w185");
    const missing = await activePool.query(
      `
        SELECT
          normalized_value AS "normalizedValue",
          MIN(value) AS value,
          COUNT(*)::int AS "clueCount"
        FROM movie_clues
        WHERE clue_type = 'actor'
          AND COALESCE(image_url, '') = ''
        GROUP BY normalized_value
        ORDER BY lower(MIN(value))
        LIMIT $1
      `,
      [limit]
    );
    const enriched = [];
    const skipped = [];
    const errors = [];

    for (const actor of missing.rows) {
      try {
        const match = await findTmdbPerson(actor.value, {
          tmdbApiKey,
          tmdbReadAccessToken
        });

        if (!match?.profilePath) {
          skipped.push({
            actor: actor.value,
            reason: "No TMDb profile image found."
          });
          continue;
        }

        const imageUrl = buildTmdbImageUrl(match.profilePath, imageSize);
        let updatedCount = actor.clueCount;

        if (!dryRun) {
          const update = await activePool.query(
            `
              UPDATE movie_clues
              SET
                image_url = $1,
                image_source = 'tmdb',
                external_id = $2,
                updated_at = now()
              WHERE clue_type = 'actor'
                AND normalized_value = $3
                AND COALESCE(image_url, '') = ''
            `,
            [imageUrl, String(match.id), actor.normalizedValue]
          );
          updatedCount = update.rowCount;
        }

        enriched.push({
          actor: actor.value,
          tmdbId: match.id,
          imageUrl,
          updatedCount
        });
      } catch (error) {
        errors.push({
          actor: actor.value,
          error: error.message
        });
      }
    }

    return {
      source: "database",
      dryRun,
      searchedCount: missing.rows.length,
      enrichedCount: enriched.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      enriched,
      skipped,
      errors,
      databaseConfigured: true
    };
  }

  return {
    enrichActorHeadshots,
    enrichMovieClues,
    generatePuzzleBank,
    getMovieClues,
    getMovieLinks,
    getMovies,
    getNextPuzzle,
    getPuzzleSolveHistory,
    getPuzzlePlayHistory,
    getPuzzles,
    getPuzzleCandidates,
    hasDatabase,
    importMovieClues,
    importMovies,
    recordPuzzleSolve,
    savePuzzle
  };
}

async function readSeedPuzzles() {
  return JSON.parse(await readFile(seedFile, "utf8"));
}

async function addPuzzleTileImages(puzzles, { activePool, personImageCache }) {
  const decorated = structuredClone(puzzles);
  const normalizedHints = collectPuzzleHintValues(decorated);
  const databaseImages = activePool
    ? await getDatabasePersonImages(activePool, [...normalizedHints])
    : new Map();
  const tmdbReadAccessToken = normalizeOptionalString(process.env.TMDB_READ_ACCESS_TOKEN);
  const tmdbApiKey = normalizeOptionalString(process.env.TMDB_API_KEY);
  const canSearchTmdb = Boolean(tmdbReadAccessToken || tmdbApiKey);
  const imageSize = normalizeTmdbImageSize(process.env.TMDB_PROFILE_IMAGE_SIZE || "w185");

  for (const puzzle of decorated) {
    normalizePuzzleDisplayCopy(puzzle);

    for (const row of puzzle.rows || []) {
      for (const tile of row.tiles || []) {
        if (tile.imageUrl || tile.image_url) {
          continue;
        }

        const clueType = getTileClueType(tile);

        if (!isHeadshotEligibleType(clueType)) {
          continue;
        }

        const hints = getTileHints(tile);
        const databaseImage = hints
          .map((hint) => databaseImages.get(getPersonImageKey(clueType, hint)))
          .find(Boolean);

        if (databaseImage) {
          tile.imageUrl = databaseImage.imageUrl;
          tile.imageSource = databaseImage.imageSource;
          tile.externalId = databaseImage.externalId;
          continue;
        }

        const personName = canSearchTmdb ? hints.find(looksLikePersonName) : "";

        if (!personName) {
          continue;
        }

        const tmdbImage = await getCachedTmdbPersonImage(personName, {
          imageSize,
          personImageCache,
          tmdbApiKey,
          tmdbReadAccessToken
        }).catch((error) => {
          console.warn(`TMDb headshot lookup failed for ${personName}: ${error.message}`);
          return null;
        });

        if (tmdbImage) {
          tile.imageUrl = tmdbImage.imageUrl;
          tile.imageSource = "tmdb";
          tile.externalId = String(tmdbImage.tmdbId);
        }
      }
    }
  }

  return decorated;
}

function normalizePuzzleDisplayCopy(puzzle) {
  if (typeof puzzle.title === "string" && puzzle.title.startsWith("Cast Spine #")) {
    puzzle.title = puzzle.title.replace("Cast Spine", "Movie Grid");
  }

  if (typeof puzzle.theme === "string") {
    puzzle.theme = puzzle.theme
      .replace(/\bvertical movie\b/gi, "linked movie")
      .replace(/\bvertical answer\b/gi, "linked answer");
  }

  for (const row of puzzle.rows || []) {
    for (const tile of row.tiles || []) {
      normalizeLegacyTile(tile);
    }
  }

  enforcePuzzleClueTypeLimits(puzzle);
}

function normalizeLegacyTile(tile) {
  const firstHint = getTileHints(tile)[0];
  const replacementHints = LEGACY_TILE_HINT_REPLACEMENTS.get(firstHint);

  if (replacementHints) {
    tile.hints = replacementHints;
    delete tile.type;
    delete tile.clueType;
    removeTileImage(tile);
    return;
  }

  const legacyType = LEGACY_PERSON_TILE_TYPES.get(firstHint);

  if (legacyType && !tile.type && !tile.clueType) {
    tile.type = legacyType;
  }

  if (getTileClueType(tile) === "character") {
    const hints = getTileHints(tile);
    const preferredHint = hints.find((hint, index) => index > 0 && normalizeClueValue(hint) !== normalizeClueValue(firstHint));

    if (preferredHint) {
      tile.hints = normalizeStringArray([
        preferredHint,
        ...hints.filter((hint) => normalizeClueValue(hint) !== normalizeClueValue(preferredHint))
      ]);
    }

    removeTileImage(tile);
  }
}

function enforcePuzzleClueTypeLimits(puzzle) {
  const counts = createClueTypeTally();

  for (const row of puzzle.rows || []) {
    for (const tile of row.tiles || []) {
      const clueType = getTileClueType(tile);

      if (!isLimitedClueType(clueType)) {
        removeTileImage(tile);
        continue;
      }

      const limit = GRID_CLUE_TYPE_LIMITS[clueType];
      const nextCount = (counts.get(clueType) || 0) + 1;

      if (nextCount > limit) {
        delete tile.type;
        delete tile.clueType;
        delete tile.clue_type;
        removeTileImage(tile);
      } else {
        counts.set(clueType, nextCount);
      }
    }
  }
}

function removeTileImage(tile) {
  delete tile.imageUrl;
  delete tile.image_url;
  delete tile.imageSource;
  delete tile.image_source;
  delete tile.externalId;
  delete tile.external_id;
}

function collectPuzzleHintValues(puzzles) {
  const values = new Set();

  for (const puzzle of puzzles) {
    for (const row of puzzle.rows || []) {
      for (const tile of row.tiles || []) {
        for (const hint of getTileHints(tile)) {
          const normalized = normalizeClueValue(hint);

          if (normalized) {
            values.add(normalized);
          }
        }
      }
    }
  }

  return values;
}

function getTileHints(tile) {
  return (Array.isArray(tile.hints) && tile.hints.length ? tile.hints : [tile.text])
    .map((hint) => String(hint || "").trim())
    .filter(Boolean);
}

function selectWeightedPuzzleIndex(puzzles, { currentPuzzleId = "", history = [] } = {}) {
  if (puzzles.length <= 1) {
    return 0;
  }

  const recentMovieKeys = getRecentMovieKeySet(history);
  const candidates = puzzles.map((puzzle, index) => ({
    index,
    recentOverlap: countMovieKeyOverlap(getPuzzleMovieKeys(puzzle), recentMovieKeys),
    penalty: getPuzzleRepeatPenalty(puzzle, currentPuzzleId, history)
  }));
  const cleanCandidates = candidates.filter((candidate) => candidate.recentOverlap === 0);

  if (cleanCandidates.length) {
    return pickRandom(cleanCandidates).index;
  }

  return pickLowestPenalty(candidates).index;
}

function selectFreshPuzzleIndex(puzzles, { currentPuzzleId = "", history = [] } = {}) {
  if (!puzzles.length) {
    return null;
  }

  const recentMovieKeys = getRecentMovieKeySet(history);
  const candidates = puzzles.map((puzzle, index) => ({
    index,
    recentOverlap: countMovieKeyOverlap(getPuzzleMovieKeys(puzzle), recentMovieKeys),
    penalty: getPuzzleRepeatPenalty(puzzle, currentPuzzleId, history)
  }));
  const cleanCandidates = candidates.filter((candidate) => candidate.recentOverlap === 0);

  if (!cleanCandidates.length) {
    return null;
  }

  return pickLowestPenalty(cleanCandidates).index;
}

function selectWeightedCandidateIndex(candidates, { history = [] } = {}) {
  if (candidates.length <= 1) {
    return 0;
  }

  const recentMovieKeys = getRecentMovieKeySet(history);
  const weightedCandidates = candidates.map((candidate, index) => {
    const movieKeys = getCandidateMovieKeys(candidate);

    return {
      index,
      recentOverlap: countMovieKeyOverlap(movieKeys, recentMovieKeys),
      penalty: getMovieKeyRepeatPenalty(movieKeys, "", history)
    };
  });
  const cleanCandidates = weightedCandidates.filter((candidate) => candidate.recentOverlap === 0);

  if (cleanCandidates.length) {
    return pickRandom(cleanCandidates.slice(0, CLEAN_CANDIDATE_PICK_POOL_SIZE)).index;
  }

  return pickLowestPenalty(weightedCandidates).index;
}

function getPuzzleRepeatPenalty(puzzle, currentPuzzleId, history) {
  return getMovieKeyRepeatPenalty(getPuzzleMovieKeys(puzzle), puzzle.id, history, currentPuzzleId);
}

function getMovieKeyRepeatPenalty(movieKeys, itemId, history, currentPuzzleId = "") {
  const normalizedMovieKeys = new Set(movieKeys.map(normalizeClueValue).filter(Boolean));
  let penalty = itemId && itemId === currentPuzzleId ? 24 : 0;

  history.slice(0, RECENT_PUZZLE_HISTORY_LIMIT).forEach((entry, historyIndex) => {
    const recency = RECENT_PUZZLE_HISTORY_LIMIT - historyIndex;
    const playedMovieKeys = normalizeStringArray(entry.movieKeys || entry.movie_keys)
      .map(normalizeClueValue)
      .filter(Boolean);
    const overlapCount = playedMovieKeys.filter((movieKey) => normalizedMovieKeys.has(movieKey)).length;

    penalty += overlapCount * recency * recency;

    if (itemId && (entry.puzzleId === itemId || entry.puzzle_id === itemId)) {
      penalty += recency * 10;
    }
  });

  return penalty;
}

function getRecentMovieKeySet(history) {
  const recentMovieKeys = new Set();

  for (const entry of history.slice(0, RECENT_MOVIE_COOLDOWN_GAME_COUNT)) {
    for (const movieKey of normalizeStringArray(entry.movieKeys || entry.movie_keys)) {
      const normalized = normalizeClueValue(movieKey);

      if (normalized) {
        recentMovieKeys.add(normalized);
      }
    }
  }

  return recentMovieKeys;
}

function countMovieKeyOverlap(movieKeys, recentMovieKeys) {
  return movieKeys
    .map(normalizeClueValue)
    .filter((movieKey) => recentMovieKeys.has(movieKey))
    .length;
}

function pickLowestPenalty(candidates) {
  const lowestPenalty = Math.min(...candidates.map((candidate) => candidate.penalty));
  const freshCandidates = candidates.filter((candidate) => candidate.penalty === lowestPenalty);
  return pickRandom(freshCandidates);
}

function pickRandom(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function getPuzzleMovieKeys(puzzle) {
  return [
    ...(puzzle.rows || []).map((row) => row.answer),
    puzzle.spine?.answer
  ]
    .map(normalizeClueValue)
    .filter(Boolean);
}

function getCurrentSelectionEntry(options = {}) {
  const currentMovieKeys = normalizeStringArray(options.currentMovieKeys || options.current_movie_keys)
    .map(normalizeClueValue)
    .filter(Boolean);

  if (!currentMovieKeys.length) {
    return null;
  }

  return {
    puzzleId: options.currentPuzzleId || options.current_puzzle_id || "",
    movieKeys: currentMovieKeys
  };
}

function getCandidateMovieKeys(candidate) {
  return [
    candidate.linkedMovie?.title,
    ...(candidate.rows || []).map((row) => row.movie?.title)
  ]
    .map(normalizeClueValue)
    .filter(Boolean);
}

function selectPuzzleBankCandidates(candidates, { count, usedLinkedMovieKeys, usedMovieKeys }) {
  const selected = [];
  const available = shuffle(candidates);
  const selectedCandidates = new Set();
  const quotas = getDifficultyQuotas(count, available);

  for (const [difficultyProfile, quota] of quotas) {
    for (const candidate of available.filter((item) => item.difficultyProfile === difficultyProfile)) {
      if (selected.length === count || selected.filter((item) => item.difficultyProfile === difficultyProfile).length >= quota) {
        break;
      }

      trySelectPuzzleBankCandidate(candidate, {
        selected,
        selectedCandidates,
        usedLinkedMovieKeys,
        usedMovieKeys,
        requireFreshMovies: true
      });
    }
  }

  for (const candidate of available) {
    if (selected.length === count) {
      return selected;
    }

    trySelectPuzzleBankCandidate(candidate, {
      selected,
      selectedCandidates,
      usedLinkedMovieKeys,
      usedMovieKeys,
      requireFreshMovies: true
    });
  }

  for (const candidate of available) {
    if (selected.length === count) {
      break;
    }

    trySelectPuzzleBankCandidate(candidate, {
      selected,
      selectedCandidates,
      usedLinkedMovieKeys,
      usedMovieKeys,
      requireFreshMovies: false
    });
  }

  return selected;
}

function trySelectPuzzleBankCandidate(candidate, {
  selected,
  selectedCandidates,
  usedLinkedMovieKeys,
  usedMovieKeys,
  requireFreshMovies
}) {
  if (selectedCandidates.has(candidate)) {
    return false;
  }

  const linkedKey = normalizeClueValue(candidate.linkedMovie?.title);
  const movieKeys = getCandidateMovieKeys(candidate);

  if (!linkedKey || usedLinkedMovieKeys.has(linkedKey)) {
    return false;
  }

  if (requireFreshMovies && movieKeys.some((movieKey) => usedMovieKeys.has(movieKey))) {
    return false;
  }

  selected.push(candidate);
  selectedCandidates.add(candidate);
  usedLinkedMovieKeys.add(linkedKey);
  movieKeys.forEach((movieKey) => usedMovieKeys.add(movieKey));
  return true;
}

function getDifficultyQuotas(count, candidates) {
  const availableProfiles = new Set(candidates.map((candidate) => candidate.difficultyProfile).filter(Boolean));
  const profiles = PUZZLE_DIFFICULTY_PROFILES.filter((profile) => availableProfiles.has(profile.key));

  if (!profiles.length) {
    return [];
  }

  let assigned = 0;
  const quotas = profiles.map((profile) => {
    const quota = Math.max(1, Math.floor(count * profile.quota));
    assigned += quota;
    return [profile.key, quota];
  });

  while (assigned < count) {
    for (const quota of quotas) {
      quota[1] += 1;
      assigned += 1;

      if (assigned === count) {
        break;
      }
    }
  }

  return quotas;
}

function shuffle(items) {
  const shuffled = [...items];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }

  return shuffled;
}

function getTileClueType(tile) {
  return normalizeClueType(tile.clueType || tile.clue_type || tile.type || tile.category);
}

function isHeadshotEligibleType(clueType) {
  return clueType === "actor";
}

function isLimitedClueType(clueType) {
  return Object.hasOwn(GRID_CLUE_TYPE_LIMITS, clueType);
}

function getPersonImageKey(clueType, value) {
  return `${clueType}:${normalizeClueValue(value)}`;
}

async function getDatabasePersonImages(activePool, normalizedValues) {
  if (!normalizedValues.length) {
    return new Map();
  }

  const result = await activePool.query(
    `
      SELECT DISTINCT ON (clue_type, normalized_value)
        normalized_value AS "normalizedValue",
        image_url AS "imageUrl",
        image_source AS "imageSource",
        external_id AS "externalId",
        clue_type AS "clueType"
      FROM movie_clues
      WHERE clue_type = 'actor'
        AND COALESCE(image_url, '') <> ''
        AND normalized_value = ANY($1)
      ORDER BY clue_type, normalized_value, updated_at DESC
    `,
    [normalizedValues]
  );

  return new Map(result.rows.map((row) => [getPersonImageKey(row.clueType, row.normalizedValue), row]));
}

async function getCachedTmdbPersonImage(personName, options) {
  const cacheKey = normalizeClueValue(personName);

  if (options.personImageCache.has(cacheKey)) {
    return options.personImageCache.get(cacheKey);
  }

  const match = await findTmdbPerson(personName, {
    requireExact: true,
    tmdbApiKey: options.tmdbApiKey,
    tmdbReadAccessToken: options.tmdbReadAccessToken
  });
  const image = match?.profilePath
    ? {
        imageUrl: buildTmdbImageUrl(match.profilePath, options.imageSize),
        tmdbId: match.id
      }
    : null;

  options.personImageCache.set(cacheKey, image);
  return image;
}

async function upsertPuzzle(activePool, puzzle) {
  validatePuzzleShape(puzzle);
  await activePool.query(
    `
      INSERT INTO puzzles (id, number, mode, title, theme, difficulty, spine_column, puzzle, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now())
      ON CONFLICT (id)
      DO UPDATE SET
        number = EXCLUDED.number,
        mode = EXCLUDED.mode,
        title = EXCLUDED.title,
        theme = EXCLUDED.theme,
        difficulty = EXCLUDED.difficulty,
        spine_column = EXCLUDED.spine_column,
        puzzle = EXCLUDED.puzzle,
        updated_at = now()
    `,
    [
      puzzle.id,
      puzzle.number,
      puzzle.mode || "Original",
      puzzle.title,
      puzzle.theme,
      puzzle.difficulty,
      puzzle.spineColumn,
      JSON.stringify(puzzle)
    ]
  );
}

async function upsertMovieClue(activePool, movie, clue) {
  const result = await activePool.query(
    `
      INSERT INTO movie_clues (
        movie_id,
        clue_type,
        value,
        normalized_value,
        display_text,
        hint_text,
        image_url,
        image_source,
        external_id,
        difficulty,
        source,
        updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
      ON CONFLICT (movie_id, clue_type, normalized_value)
      DO UPDATE SET
        value = EXCLUDED.value,
        display_text = EXCLUDED.display_text,
        hint_text = EXCLUDED.hint_text,
        image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), movie_clues.image_url),
        image_source = COALESCE(NULLIF(EXCLUDED.image_source, ''), movie_clues.image_source),
        external_id = COALESCE(NULLIF(EXCLUDED.external_id, ''), movie_clues.external_id),
        difficulty = EXCLUDED.difficulty,
        source = EXCLUDED.source,
        updated_at = now()
      RETURNING
        id,
        movie_id AS "movieId",
        clue_type AS "clueType",
        value,
        normalized_value AS "normalizedValue",
        display_text AS "displayText",
        hint_text AS "hintText",
        image_url AS "imageUrl",
        image_source AS "imageSource",
        external_id AS "externalId",
        difficulty,
        source,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
    `,
    [
      movie.id,
      clue.clueType,
      clue.value,
      clue.normalizedValue,
      clue.displayText,
      clue.hintText,
      clue.imageUrl,
      clue.imageSource,
      clue.externalId,
      clue.difficulty,
      clue.source
    ]
  );

  return result.rows[0];
}

function normalizeMovieInput(input) {
  const rawMovies = typeof input === "string" ? input.split(/\r?\n/) : input;

  if (!Array.isArray(rawMovies)) {
    const error = new Error("movies must be an array or newline-separated text.");
    error.statusCode = 400;
    throw error;
  }

  const seen = new Set();
  const movies = [];

  for (const item of rawMovies) {
    const movie = normalizeMovie(item);

    if (!movie) {
      continue;
    }

    const key = `${movie.title.toLowerCase()}::${movie.year || ""}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    movies.push(movie);
  }

  if (!movies.length) {
    const error = new Error("No valid movie titles were provided.");
    error.statusCode = 400;
    throw error;
  }

  return movies;
}

function normalizeMovie(item) {
  if (typeof item === "string") {
    const trimmed = item.trim();

    if (!trimmed) {
      return null;
    }

    const match = trimmed.match(/^(?<title>.+?)\s*(?:\((?<year>\d{4})\))?$/);
    const title = match?.groups?.title?.trim() || trimmed;
    const year = match?.groups?.year ? Number(match.groups.year) : null;

    return {
      title,
      year,
      notes: "",
      tags: [],
      watchedBy: []
    };
  }

  if (!item || typeof item !== "object") {
    return null;
  }

  const title = String(item.title || "").trim();

  if (!title) {
    return null;
  }

  const year = Number(item.year);

  return {
    title,
    year: item.year !== null && item.year !== undefined && item.year !== "" && Number.isInteger(year) ? year : null,
    notes: String(item.notes || ""),
    tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
    watchedBy: normalizeStringArray(item.watchedBy || item.watched_by || item.viewer || item.source)
  };
}

function normalizeStringArray(value) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.map((item) => String(item || "").trim()).filter(Boolean))];
}

function normalizeOptionalString(value) {
  return String(value || "").trim();
}

function normalizeClueInput(input) {
  const rawClues = [];

  if (Array.isArray(input)) {
    rawClues.push(...input);
  } else if (Array.isArray(input?.clues)) {
    rawClues.push(...input.clues);
  } else if (Array.isArray(input?.movies)) {
    for (const movie of input.movies) {
      for (const clue of movie.clues || []) {
        rawClues.push({
          ...clue,
          movieId: clue.movieId || movie.movieId || movie.id,
          movieTitle: clue.movieTitle || movie.title,
          year: clue.year ?? movie.year
        });
      }
    }
  }

  const clues = rawClues.map(normalizeClue).filter(Boolean);

  if (!clues.length) {
    const error = new Error("No valid movie clues were provided.");
    error.statusCode = 400;
    throw error;
  }

  return clues;
}

function normalizeClue(item) {
  if (!item || typeof item !== "object") {
    return null;
  }

  const movie = item.movie && typeof item.movie === "object" ? item.movie : {};
  const movieId = normalizeInteger(item.movieId || item.movie_id || movie.id);
  const movieTitle = String(item.movieTitle || item.title || movie.title || "").trim();
  const year = normalizeYear(item.year ?? movie.year);
  const clueType = normalizeClueType(item.clueType || item.clue_type || item.type || item.category);
  const value = String(item.value || item.name || item.text || "").trim();

  if ((!movieId && !movieTitle) || !clueType || !value) {
    return null;
  }

  const displayText = String(item.displayText || item.display_text || item.label || value).trim();
  const hintText = String(item.hintText || item.hint_text || item.hint || displayText).trim();
  const imageUrl = normalizeOptionalString(item.imageUrl || item.image_url || item.profileImageUrl || item.profile_image_url);
  const imageSource = normalizeOptionalString(item.imageSource || item.image_source || item.profileImageSource || item.profile_image_source);
  const externalId = normalizeOptionalString(item.externalId || item.external_id || item.tmdbId || item.tmdb_id);

  return {
    movieId,
    movieTitle,
    year,
    clueType,
    value,
    normalizedValue: normalizeClueValue(value),
    displayText,
    hintText,
    imageUrl,
    imageSource,
    externalId,
    difficulty: clampInteger(item.difficulty, 1, 5, 3),
    source: String(item.source || "manual").trim() || "manual"
  };
}

function normalizeClueType(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeClueValue(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function normalizeTmdbImageSize(value) {
  const size = String(value || "").trim();
  return /^(w45|w185|h632|original)$/.test(size) ? size : "w185";
}

function looksLikePersonName(value) {
  const text = String(value || "").trim();

  if (text.length < 5 || text.length > 40 || /[,:]/.test(text)) {
    return false;
  }

  const words = text.split(/\s+/);

  if (words.length < 2 || words.length > 3) {
    return false;
  }

  return words.every((word) => /^[A-Z][A-Za-z'.-]+$/.test(word));
}

function normalizeInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function normalizeYear(value) {
  const year = Number(value);
  return Number.isInteger(year) ? year : null;
}

async function resolveMovieForClue(activePool, clue) {
  if (clue.movieId) {
    return resolveMovieReference(activePool, { movieId: clue.movieId });
  }

  const result = await activePool.query(
    `
      INSERT INTO movies (title, year, watched, updated_at)
      VALUES ($1, $2, TRUE, now())
      ON CONFLICT (lower(title), COALESCE(year, 0))
      DO UPDATE SET updated_at = now()
      RETURNING id, title, year
    `,
    [clue.movieTitle, clue.year]
  );

  return result.rows[0];
}

async function resolveMovieReference(activePool, filters = {}) {
  const movieId = normalizeInteger(filters.movieId || filters.movie_id || filters.id);

  if (movieId) {
    const result = await activePool.query(
      "SELECT id, title, year FROM movies WHERE id = $1",
      [movieId]
    );

    if (result.rows[0]) {
      return result.rows[0];
    }
  }

  const title = String(filters.title || filters.movieTitle || "").trim();
  const year = normalizeYear(filters.year);

  if (title) {
    const params = [title];
    let yearClause = "";

    if (year !== null) {
      params.push(year);
      yearClause = "AND COALESCE(year, 0) = COALESCE($2, 0)";
    }

    const result = await activePool.query(
      `
        SELECT id, title, year
        FROM movies
        WHERE lower(title) = lower($1)
        ${yearClause}
        ORDER BY year NULLS LAST
        LIMIT 1
      `,
      params
    );

    if (result.rows[0]) {
      return result.rows[0];
    }
  }

  const error = new Error("Movie could not be found. Provide movieId or title/year.");
  error.statusCode = 404;
  throw error;
}

function buildMovieFilter(filters = {}, movieAlias = "m") {
  const params = [];
  const conditions = [];
  const movieId = normalizeInteger(filters.movieId || filters.movie_id || filters.id);

  if (movieId) {
    params.push(movieId);
    conditions.push(`${movieAlias}.id = $${params.length}`);
  }

  const title = String(filters.title || filters.movieTitle || "").trim();

  if (title) {
    params.push(title);
    conditions.push(`lower(${movieAlias}.title) = lower($${params.length})`);
  }

  const year = normalizeYear(filters.year);

  if (year !== null) {
    params.push(year);
    conditions.push(`COALESCE(${movieAlias}.year, 0) = COALESCE($${params.length}, 0)`);
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    params
  };
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);

  if (!Number.isInteger(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, number));
}

function buildPuzzleFromCandidate(candidate, { idPrefix = "generated", number }) {
  const puzzleNumber = Number.isInteger(number) && number > 0 ? number : 1;
  const puzzleId = `${idPrefix}-${randomUUID()}`;

  return {
    id: puzzleId,
    number: puzzleNumber,
    mode: "Original",
    title: `Movie Grid #${String(puzzleNumber).padStart(3, "0")}`,
    theme: candidate.theme || "The linked answer shares one clue with every row.",
    difficulty: candidate.difficulty || "Medium",
    spineColumn: 0,
    rows: candidate.rows.map((row, rowIndex) => ({
      id: `${puzzleId}-row-${rowIndex + 1}`,
      answer: row.movie.title,
      tiles: [
        tileFromCandidateClue(row.sharedClue, { isLinkTile: true }),
        ...row.fillerClues.map(tileFromCandidateClue)
      ]
    })),
    spine: {
      id: `${puzzleId}-linked`,
      answer: candidate.linkedMovie.title
    }
  };
}

function tileFromCandidateClue(clue, options = {}) {
  const primaryText = getClueCardText(clue);
  const hintValues = normalizeClueType(clue.clueType) === "character"
    ? [primaryText, clue.displayText, clue.value]
    : [primaryText, clue.displayText, clue.hintText, clue.value];
  const hints = normalizeStringArray(hintValues);
  const tile = {
    hints
  };

  if (options.isLinkTile) {
    tile.isLinkTile = true;
  }

  if (clue.clueType) {
    tile.type = clue.clueType;
  }

  if (clue.imageUrl) {
    tile.imageUrl = clue.imageUrl;
  }

  if (clue.imageSource) {
    tile.imageSource = clue.imageSource;
  }

  if (clue.externalId) {
    tile.externalId = clue.externalId;
  }

  return tile;
}

function getClueCardText(clue) {
  const clueType = normalizeClueType(clue.clueType);

  if (isPersonClueType(clueType) || clueType === "character") {
    return clue.displayText || clue.value;
  }

  if (clueType === "keyword") {
    return formatKeywordClueText(clue.displayText || clue.value);
  }

  if (clueType === "quote") {
    const text = String(clue.hintText || clue.displayText || clue.value).trim().replace(/^["\u201c]|["\u201d]$/g, "");
    return "\u201c" + text + "\u201d";
  }

  return clue.hintText || clue.displayText || clue.value;
}

function isPersonClueType(clueType) {
  return PERSON_CLUE_TYPES.has(normalizeClueType(clueType));
}

function isLinkClueType(clueType) {
  return LINK_CLUE_TYPES.has(normalizeClueType(clueType));
}

function buildPuzzleCandidatesFromClues(rows, limit, options = {}) {
  const difficultyProfiles = normalizeDifficultyProfiles(options.difficultyProfiles || options.difficultyProfile);
  const movies = new Map();
  const cluesByMovie = new Map();
  const cluesByValue = new Map();

  for (const row of rows) {
    const movie = {
      id: row.movieId,
      title: row.movieTitle,
      year: row.movieYear
    };
    let clueType = row.clueType;
    let displayText = row.displayText || row.value;
    let hintText = row.hintText || row.displayText || row.value;

    // TMDB keywords: drop the junk, classify the rest so setting/location/
    // prop/theme tiles exist (the difficulty profiles already weight them).
    if (normalizeClueType(clueType) === "keyword") {
      if (LOW_QUALITY_KEYWORDS.has(normalizeClueValue(row.value).replace(/\s+/g, ""))) {
        continue;
      }
      clueType = classifyKeywordType(row.value);
    }

    // Genre alone matches half the bank. Anchor it to the movie's decade
    // ("1990s Animation") so the tile actually narrows things down.
    if (normalizeClueType(clueType) === "genre" && Number.isInteger(row.movieYear)) {
      const decade = Math.floor(row.movieYear / 10) * 10;
      displayText = decade + "s " + (row.displayText || row.value);
      hintText = row.displayText || row.value;
    }

    const clue = {
      id: row.id,
      movieId: row.movieId,
      clueType,
      value: row.value,
      normalizedValue: row.normalizedValue,
      displayText,
      hintText,
      imageUrl: row.imageUrl || "",
      imageSource: row.imageSource || "",
      externalId: row.externalId || "",
      difficulty: row.difficulty,
      source: row.source
    };

    movies.set(movie.id, movie);
    appendMapArray(cluesByMovie, movie.id, clue);
    appendMapArray(cluesByValue, clue.normalizedValue, clue);
  }

  // How many different movies share each clue value — used to refuse fillers
  // that are too generic to identify anything.
  for (const clues of cluesByMovie.values()) {
    for (const clue of clues) {
      if (KEYWORD_DERIVED_CLUE_TYPES.has(clue.clueType)) {
        const sharers = cluesByValue.get(clue.normalizedValue) || [];
        clue.valueSpread = new Set(sharers.map((c) => c.movieId)).size;
      }
    }
  }

  const candidates = [];

  for (const [linkedMovieId, linkedMovieClues] of cluesByMovie.entries()) {
    const rowLinks = new Map();
    const linkedMovie = movies.get(linkedMovieId);

    for (const linkedMovieClue of linkedMovieClues) {
      if (!isLinkClueType(linkedMovieClue.clueType)) {
        continue;
      }

      if (isAnswerLeakingClue(linkedMovieClue, [linkedMovie])) {
        continue;
      }

      const linkedClues = cluesByValue.get(linkedMovieClue.normalizedValue) || [];

      for (const rowClue of linkedClues) {
        if (rowClue.movieId === linkedMovieId) {
          continue;
        }

        if (!isLinkClueType(rowClue.clueType) || rowClue.clueType !== linkedMovieClue.clueType) {
          continue;
        }

        const rowMovie = movies.get(rowClue.movieId);

        if (areMovieTitlesTooRelated(rowMovie?.title, linkedMovie?.title)) {
          continue;
        }

        if (isAnswerLeakingClue(rowClue, [rowMovie, linkedMovie])) {
          continue;
        }

        const rowMovieClues = cluesByMovie.get(rowClue.movieId) || [];

        if (hasExcessiveSharedClueOverlap(linkedMovieClues, rowMovieClues, linkedMovieClue.normalizedValue)) {
          continue;
        }

        appendMapArray(rowLinks, rowClue.movieId, {
          normalizedValue: linkedMovieClue.normalizedValue,
          linkedMovie,
          linkedMovieClue,
          rowMovie,
          rowClue,
          rowMovieClues,
          score: scoreLink(linkedMovieClue, rowClue)
        });
      }
    }

    for (const difficultyProfile of difficultyProfiles) {
      const selectedRows = selectCandidateRows(rowLinks, { difficultyProfile });

      if (selectedRows.length < 4) {
        continue;
      }

      const score = selectedRows.reduce((sum, row) => sum + row.score, 0);
      candidates.push({
        score,
        difficultyProfile: difficultyProfile.key,
        difficulty: difficultyProfile.label,
        theme: difficultyProfile.theme,
        linkedMovie: movies.get(linkedMovieId),
        rows: selectedRows.map((row) => ({
          movie: movies.get(row.rowClue.movieId),
          sharedClue: serializeClue(row.rowClue),
          linkedMovieClue: serializeClue(row.linkedMovieClue),
          fillerClues: row.fillerClues.map(serializeClue)
        }))
      });
    }
  }

  const sortedCandidates = candidates
    .sort((a, b) => b.score - a.score || a.linkedMovie.title.localeCompare(b.linkedMovie.title));

  if (!Number.isInteger(limit) || limit <= 0) {
    return sortedCandidates;
  }

  return sortedCandidates.slice(0, limit);
}

function appendMapArray(map, key, value) {
  const values = map.get(key) || [];
  values.push(value);
  map.set(key, values);
}

function normalizeDifficultyProfiles(input) {
  if (!input) {
    return [getDefaultDifficultyProfile()];
  }

  const profiles = Array.isArray(input) ? input : [input];
  const normalized = profiles
    .map((profile) => {
      if (typeof profile === "string") {
        return PUZZLE_DIFFICULTY_PROFILES.find((item) => item.key === profile || item.label === profile);
      }

      return profile;
    })
    .filter(Boolean);

  return normalized.length ? normalized : [getDefaultDifficultyProfile()];
}

function getDefaultDifficultyProfile() {
  return PUZZLE_DIFFICULTY_PROFILES.find((profile) => profile.key === "medium") || PUZZLE_DIFFICULTY_PROFILES[0];
}

function selectCandidateRows(rowLinks, options = {}) {
  const difficultyProfile = options.difficultyProfile || getDefaultDifficultyProfile();
  const usedValues = new Set();
  const usedTileValues = new Set();
  const selected = [];
  let clueTypeTally = createClueTypeTally();
  const rowGroups = [...rowLinks.values()].map((links) => links.sort((a, b) => (
    scoreLinkForDifficulty(b, difficultyProfile) - scoreLinkForDifficulty(a, difficultyProfile)
  )));

  rowGroups.sort((a, b) => scoreLinkForDifficulty(b[0], difficultyProfile) - scoreLinkForDifficulty(a[0], difficultyProfile));

  for (const links of rowGroups) {
    let link = null;

    for (const item of links) {
      if (usedValues.has(item.normalizedValue)) {
        continue;
      }

      if (selected.some((row) => areMovieTitlesTooRelated(row.rowMovie?.title, item.rowMovie?.title))) {
        continue;
      }

      const prepared = prepareCandidateRow(item, clueTypeTally, usedTileValues, { difficultyProfile });

      if (prepared) {
        link = prepared;
        break;
      }
    }

    if (!link) {
      continue;
    }

    usedValues.add(link.normalizedValue);
    addClueValuesToSet(usedTileValues, link.sharedClue);
    for (const clue of link.fillerClues) {
      addClueValuesToSet(usedTileValues, clue);
    }
    clueTypeTally = link.clueTypeTally;
    selected.push(link);

    if (selected.length === 4) {
      break;
    }
  }

  return selected;
}

function prepareCandidateRow(link, currentTally, currentUsedTileValues = new Set(), options = {}) {
  const difficultyProfile = options.difficultyProfile || getDefaultDifficultyProfile();
  let clueTypeTally = cloneClueTypeTally(currentTally);
  const usedTileValues = new Set(currentUsedTileValues);
  const sharedClue = {
    ...link.rowClue,
    linkedMovie: link.linkedMovie,
    rowMovie: link.rowMovie
  };

  if (hasUsedClueValue(usedTileValues, sharedClue)) {
    return null;
  }

  if (!tryAddClueToTally(clueTypeTally, sharedClue)) {
    return null;
  }

  addClueValuesToSet(usedTileValues, sharedClue);
  const fillerSelection = selectFillerClues(link.rowMovieClues, sharedClue, clueTypeTally, usedTileValues, { difficultyProfile });

  if (fillerSelection.fillerClues.length < 3) {
    return null;
  }

  return {
    ...link,
    clueTypeTally: fillerSelection.clueTypeTally,
    fillerClues: fillerSelection.fillerClues,
    sharedClue,
    score: scoreLinkForDifficulty(link, difficultyProfile) + fillerSelection.fillerClues.reduce((sum, clue) => sum + scoreFillerClueForDifficulty(clue, difficultyProfile), 0)
  };
}

function selectFillerClues(movieClues, sharedClue, currentTally, currentUsedTileValues = new Set(), options = {}) {
  const difficultyProfile = options.difficultyProfile || getDefaultDifficultyProfile();
  const clueTypeTally = cloneClueTypeTally(currentTally);
  const rowFillerTally = new Map();
  const usedTileValues = new Set(currentUsedTileValues);
  const fillerClues = [];
  const forbiddenMovies = [sharedClue.rowMovie, sharedClue.linkedMovie].filter(Boolean);
  const sortedClues = movieClues
    .filter((clue) => (
      clue.id !== sharedClue.id &&
      clue.normalizedValue !== sharedClue.normalizedValue &&
      !FILLER_EXCLUDED_CLUE_TYPES.has(clue.clueType) &&
      !(KEYWORD_DERIVED_CLUE_TYPES.has(clue.clueType) && clue.valueSpread > MAX_FILLER_VALUE_SPREAD) &&
      !isLowQualityFillerClue(clue) &&
      !isAnswerLeakingClue(clue, forbiddenMovies)
    ))
    .sort((a, b) => scoreFillerClueForDifficulty(b, difficultyProfile) - scoreFillerClueForDifficulty(a, difficultyProfile) || a.value.localeCompare(b.value));

  for (const clue of sortedClues) {
    if (hasUsedClueValue(usedTileValues, clue)) {
      continue;
    }

    if (!tryAddClueToTally(clueTypeTally, clue)) {
      continue;
    }

    if (!tryAddFillerClueToRow(rowFillerTally, clue)) {
      continue;
    }

    addClueValuesToSet(usedTileValues, clue);
    fillerClues.push(clue);

    if (fillerClues.length === 3) {
      break;
    }
  }

  return {
    clueTypeTally,
    fillerClues
  };
}

function tryAddFillerClueToRow(tally, clue) {
  const clueType = clue.clueType;
  const limit = ROW_FILLER_CLUE_TYPE_LIMITS[clueType];

  if (!limit) {
    return true;
  }

  const nextCount = (tally.get(clueType) || 0) + 1;

  if (nextCount > limit) {
    return false;
  }

  tally.set(clueType, nextCount);
  return true;
}

function isLowQualityFillerClue(clue) {
  if (!hasCompactFillerCardText(clue)) {
    return true;
  }

  if (clue.clueType !== "keyword") {
    return false;
  }

  return LOW_QUALITY_KEYWORDS.has(normalizeClueValue(clue.value).replace(/\s+/g, ""));
}

function hasCompactFillerCardText(clue) {
  const wordCount = countVisibleWords(getClueCardText(clue));
  if (normalizeClueType(clue.clueType) === "quote") {
    // Taglines are movie-specific gold but naturally longer than other tiles.
    return wordCount >= 3 && wordCount <= 9;
  }
  return wordCount >= MIN_FILLER_CARD_WORDS && wordCount <= MAX_FILLER_CARD_WORDS;
}

function countVisibleWords(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .length;
}

function hasUsedClueValue(usedValues, clue) {
  return getVisibleClueValues(clue).some((value) => usedValues.has(value));
}

function addClueValuesToSet(usedValues, clue) {
  for (const value of getVisibleClueValues(clue)) {
    usedValues.add(value);
  }
}

function getVisibleClueValues(clue) {
  return normalizeStringArray([
    getClueCardText(clue),
    clue.displayText,
    clue.value
  ])
    .map(normalizeClueValue)
    .filter(Boolean);
}

function hasExcessiveSharedClueOverlap(firstClues, secondClues, allowedSharedValue) {
  const allowedValue = normalizeClueValue(allowedSharedValue);
  const firstValues = new Map();

  for (const clue of firstClues) {
    if (!FRANCHISE_OVERLAP_CLUE_TYPES.has(clue.clueType) || clue.normalizedValue === allowedValue) {
      continue;
    }

    firstValues.set(clue.normalizedValue, clue.clueType);
  }

  let overlapCount = 0;
  let strongOverlapCount = 0;
  const seen = new Set();

  for (const clue of secondClues) {
    if (
      seen.has(clue.normalizedValue) ||
      clue.normalizedValue === allowedValue ||
      !FRANCHISE_OVERLAP_CLUE_TYPES.has(clue.clueType) ||
      !firstValues.has(clue.normalizedValue)
    ) {
      continue;
    }

    seen.add(clue.normalizedValue);
    overlapCount += 1;

    if (
      STRONG_FRANCHISE_OVERLAP_CLUE_TYPES.has(clue.clueType) ||
      STRONG_FRANCHISE_OVERLAP_CLUE_TYPES.has(firstValues.get(clue.normalizedValue))
    ) {
      strongOverlapCount += 1;
    }
  }

  return overlapCount >= 3 || strongOverlapCount >= 2;
}

function isAnswerLeakingClue(clue, movies) {
  const clueTexts = [
    clue.value,
    clue.displayText,
    clue.hintText
  ]
    .map(normalizeClueValue)
    .filter(Boolean);

  if (!clueTexts.length) {
    return false;
  }

  return movies.filter(Boolean).some((movie) => {
    const titleTerms = getTitleLeakTerms(movie.title);
    return clueTexts.some((clueText) => titleTerms.some((term) => isLeakingTitleTerm(clueText, term)));
  });
}

function getTitleLeakTerms(title) {
  const normalizedTitle = stripLeadingArticle(normalizeClueValue(title));
  const rawSegments = String(title || "").split(/[:\-–—]/);
  const segmentTerms = rawSegments
    .map((segment) => stripLeadingArticle(normalizeClueValue(segment)))
    .filter(Boolean);
  const terms = new Set([normalizedTitle, ...segmentTerms].filter(Boolean));
  const words = normalizedTitle.split(/\s+/).filter(Boolean);

  if (words.length === 1 && words[0].length >= 4) {
    terms.add(words[0]);
  }

  if (words.length > 1) {
    for (let index = 0; index < words.length - 1; index += 1) {
      const phrase = `${words[index]} ${words[index + 1]}`;

      if (!isGenericTitlePhrase(phrase)) {
        terms.add(phrase);
      }
    }
  }

  return [...terms].filter((term) => term.length >= 4 && !isGenericTitlePhrase(term));
}

function areMovieTitlesTooRelated(firstTitle, secondTitle) {
  const first = stripLeadingArticle(normalizeClueValue(firstTitle));
  const second = stripLeadingArticle(normalizeClueValue(secondTitle));

  if (!first || !second) {
    return false;
  }

  if (first === second) {
    return true;
  }

  const firstWords = getSignificantTitleWords(first);
  const secondWords = getSignificantTitleWords(second);
  const overlap = firstWords.filter((word) => secondWords.includes(word));

  if (overlap.length >= 2) {
    return true;
  }

  if (overlap.some((word) => word.length >= 5)) {
    return true;
  }

  if (overlap.length && (firstWords.length <= 1 || secondWords.length <= 1)) {
    return true;
  }

  if (firstWords.length === 1 && secondWords.includes(firstWords[0])) {
    return true;
  }

  if (secondWords.length === 1 && firstWords.includes(secondWords[0])) {
    return true;
  }

  return false;
}

function getSignificantTitleWords(title) {
  return String(title || "")
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 3 && !isGenericTitleWord(word));
}

function isLeakingTitleTerm(clueText, titleTerm) {
  if (clueText === titleTerm) {
    return true;
  }

  const clueWordCount = clueText.split(/\s+/).filter(Boolean).length;
  const titleWordCount = titleTerm.split(/\s+/).filter(Boolean).length;

  if (titleWordCount > 1 && clueText.includes(titleTerm)) {
    return true;
  }

  return clueWordCount > 1 && titleTerm.includes(clueText);
}

function stripLeadingArticle(value) {
  return String(value || "").replace(/^(a|an|the)\s+/, "");
}

function isGenericTitlePhrase(value) {
  const words = String(value || "").split(/\s+/).filter(Boolean);

  return words.every(isGenericTitleWord);
}

function isGenericTitleWord(word) {
  const genericTerms = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "into",
    "onto",
    "that",
    "this",
    "before",
    "after",
    "part",
    "movie",
    "story",
    "world",
    "chapter",
    "vol",
    "volume"
  ]);

  return genericTerms.has(String(word || ""));
}

function createClueTypeTally() {
  return new Map(Object.keys(GRID_CLUE_TYPE_LIMITS).map((type) => [type, 0]));
}

function cloneClueTypeTally(tally) {
  return new Map(tally);
}

function tryAddClueToTally(tally, clue) {
  const clueType = clue.clueType;

  if (EXCLUDED_GRID_CLUE_TYPES.has(clueType)) {
    return false;
  }

  const limit = GRID_CLUE_TYPE_LIMITS[clueType];

  if (!limit) {
    return true;
  }

  const nextCount = (tally.get(clueType) || 0) + 1;

  if (nextCount > limit) {
    return false;
  }

  tally.set(clueType, nextCount);
  return true;
}

function scoreLink(linkedMovieClue, rowClue) {
  return scoreClue(linkedMovieClue) + scoreClue(rowClue);
}

function scoreLinkForDifficulty(link, difficultyProfile) {
  return scoreClueForDifficulty(link.linkedMovieClue, difficultyProfile, clueTypeRank) +
    scoreClueForDifficulty(link.rowClue, difficultyProfile, clueTypeRank);
}

function scoreClue(clue) {
  return clueTypeRank(clue.clueType) * 10 + Number(clue.difficulty || 3);
}

function scoreFillerClue(clue) {
  return fillerClueTypeRank(clue.clueType) * 10 + Number(clue.difficulty || 3);
}

function scoreFillerClueForDifficulty(clue, difficultyProfile) {
  return scoreClueForDifficulty(clue, difficultyProfile, (clueType) => (
    difficultyProfile.fillerTypeWeights?.[clueType] || fillerClueTypeRank(clueType)
  ));
}

function scoreClueForDifficulty(clue, difficultyProfile, rankFunction) {
  const clueDifficulty = Number(clue.difficulty || 3);
  const target = Number(difficultyProfile.targetClueDifficulty || 3);
  const distancePenalty = Math.abs(clueDifficulty - target) * 9;
  const difficultyBias = difficultyProfile.key === "hard"
    ? clueDifficulty
    : (difficultyProfile.key === "easy" ? 6 - clueDifficulty : 3);

  return rankFunction(clue.clueType) * 12 + difficultyBias - distancePenalty;
}

function clueTypeRank(clueType) {
  const ranks = {
    director: 10,
    writer: 9,
    actor: 8,
    composer: 7,
    character: 7,
    quote: 6,
    setting: 6,
    location: 6,
    prop: 5,
    theme: 4,
    keyword: 3,
    genre: 2
  };

  return ranks[clueType] || 1;
}

function fillerClueTypeRank(clueType) {
  const ranks = {
    quote: 8,
    setting: 7,
    location: 7,
    prop: 7,
    theme: 6,
    keyword: 5,
    character: 4,
    genre: 3
  };

  return ranks[clueType] || 1;
}

function serializeClue(clue) {
  return {
    id: clue.id,
    movieId: clue.movieId,
    clueType: clue.clueType,
    value: clue.value,
    displayText: clue.displayText,
    hintText: clue.hintText,
    imageUrl: clue.imageUrl || "",
    imageSource: clue.imageSource || "",
    externalId: clue.externalId || "",
    difficulty: clue.difficulty,
    source: clue.source
  };
}

async function findTmdbMovie(movie, { tmdbReadAccessToken, tmdbApiKey }) {
  const params = {
    query: movie.title,
    include_adult: "false",
    language: "en-US",
    page: "1"
  };

  if (movie.year) {
    params.year = String(movie.year);
  }

  const body = await fetchTmdbJson("/search/movie", params, {
    tmdbApiKey,
    tmdbReadAccessToken
  });
  const normalizedTitle = normalizeClueValue(movie.title);
  const results = Array.isArray(body.results) ? body.results : [];
  const candidates = results
    .map((item) => {
      const releaseYear = getTmdbReleaseYear(item);
      const titleScore = normalizeClueValue(item.title) === normalizedTitle || normalizeClueValue(item.original_title) === normalizedTitle ? 100 : 0;
      const yearScore = movie.year && releaseYear === movie.year ? 40 : 0;

      return {
        id: item.id,
        title: item.title,
        releaseYear,
        score: titleScore + yearScore + Number(item.popularity || 0)
      };
    })
    .sort((a, b) => b.score - a.score);

  return candidates[0] || null;
}

async function getTmdbMovieDetails(tmdbId, { tmdbReadAccessToken, tmdbApiKey }) {
  return fetchTmdbJson(`/movie/${tmdbId}`, {
    append_to_response: "credits,keywords",
    language: "en-US"
  }, {
    tmdbApiKey,
    tmdbReadAccessToken
  });
}

async function fetchTmdbJson(path, params, { tmdbReadAccessToken, tmdbApiKey }) {
  const url = new URL(`https://api.themoviedb.org/3${path}`);

  for (const [key, value] of Object.entries(params || {})) {
    if (value !== null && value !== undefined && value !== "") {
      url.searchParams.set(key, value);
    }
  }

  const headers = {
    accept: "application/json"
  };

  if (tmdbReadAccessToken) {
    headers.authorization = `Bearer ${tmdbReadAccessToken}`;
  } else {
    url.searchParams.set("api_key", tmdbApiKey);
  }

  const response = await fetch(url, { headers });

  if (!response.ok) {
    throw new Error(`TMDb request failed with ${response.status}.`);
  }

  return response.json();
}

function buildTmdbMovieClues(movie, details, { imageSize }) {
  const clues = [];
  const crew = Array.isArray(details.credits?.crew) ? details.credits.crew : [];
  const cast = Array.isArray(details.credits?.cast) ? details.credits.cast : [];
  const directors = crew.filter((person) => person.job === "Director").slice(0, 2);
  const writers = crew
    .filter((person) => ["Writer", "Screenplay", "Story"].includes(person.job))
    .slice(0, 3);
  const composers = crew
    .filter((person) => person.job === "Original Music Composer")
    .slice(0, 1);
  const keywords = Array.isArray(details.keywords?.keywords)
    ? details.keywords.keywords
    : (Array.isArray(details.keywords?.results) ? details.keywords.results : []);

  for (const person of directors) {
    clues.push(tmdbPersonClue("director", person, person.job, 4));
  }

  for (const person of writers) {
    clues.push(tmdbPersonClue("writer", person, person.job, 4));
  }

  for (const person of composers) {
    clues.push(tmdbPersonClue("composer", person, person.job, 3));
  }

  for (const person of cast.slice(0, 10)) {
    clues.push(tmdbPersonClue("actor", person, cleanCharacterName(person.character) || "Cast member", 4, imageSize));
  }

  for (const person of cast.slice(0, 6)) {
    const character = cleanCharacterName(person.character);

    if (character) {
      clues.push({
        type: "character",
        value: character,
        displayText: character,
        hint: person.name,
        difficulty: 3,
        source: "tmdb"
      });
    }
  }

  for (const genre of (details.genres || []).slice(0, 3)) {
    clues.push({
      type: "genre",
      value: genre.name,
      difficulty: 2,
      source: "tmdb"
    });
  }

  for (const keyword of keywords.filter(isUsefulKeyword).slice(0, 10)) {
    clues.push({
      type: "keyword",
      value: keyword.name,
      displayText: formatKeywordClueText(keyword.name),
      difficulty: 3,
      source: "tmdb"
    });
  }

  if (details.tagline && String(details.tagline).length <= 80) {
    clues.push({
      type: "quote",
      value: details.tagline,
      difficulty: 4,
      source: "tmdb"
    });
  }

  return dedupeClues(clues).map((clue) => ({
    ...clue,
    movieId: movie.id,
    movieTitle: movie.title,
    year: movie.year
  }));
}

function tmdbPersonClue(type, person, hint, difficulty, imageSize = "") {
  return {
    type,
    value: person.name,
    displayText: person.name,
    hint,
    imageUrl: type === "actor" && person.profile_path ? buildTmdbImageUrl(person.profile_path, imageSize) : "",
    imageSource: type === "actor" && person.profile_path ? "tmdb" : "",
    externalId: person.id ? String(person.id) : "",
    difficulty,
    source: "tmdb"
  };
}

function dedupeClues(clues) {
  const seen = new Set();
  const deduped = [];

  for (const clue of clues) {
    const key = `${normalizeClueType(clue.type)}:${normalizeClueValue(clue.value)}`;

    if (seen.has(key) || !normalizeClueValue(clue.value)) {
      continue;
    }

    seen.add(key);
    deduped.push(clue);
  }

  return deduped;
}

function cleanCharacterName(value) {
  const character = String(value || "")
    .replace(/\([^)]*\)/g, "")
    .split("/")
    .map((part) => part.trim())
    .find(Boolean) || "";

  if (!character || /^(self|himself|herself|voice|additional voices?)$/i.test(character)) {
    return "";
  }

  return character.length <= 60 ? character : "";
}

function isUsefulKeyword(keyword) {
  const name = String(keyword?.name || "").trim();
  return name.length >= 3 &&
    name.length <= 40 &&
    !/^\d+$/.test(name) &&
    !LOW_QUALITY_KEYWORDS.has(normalizeClueValue(name).replace(/\s+/g, ""));
}

// ---------------------------------------------------------------------------
// Keyword classification: TMDB keywords are one undifferentiated pile. Sorting
// them into setting / location / prop / theme lets the difficulty profiles
// (which already weight those types) actually fire, and makes tiles read as
// movie-specific instead of tag soup.
// ---------------------------------------------------------------------------
const KEYWORD_LOCATION_TERMS = new Set([
  "new york", "new york city", "los angeles", "san francisco", "las vegas",
  "chicago", "miami", "boston", "seattle", "new orleans", "washington dc",
  "texas", "california", "alaska", "hawaii", "paris", "paris france", "london",
  "london england", "rome", "venice", "tokyo", "japan", "china", "hong kong",
  "india", "mexico", "brazil", "australia", "africa", "egypt", "england",
  "scotland", "ireland", "italy", "france", "germany", "russia", "vietnam",
  "antarctica", "amazon", "sahara", "himalayas", "alps"
]);
const KEYWORD_SETTING_TERMS = new Set([
  "high school", "college", "university", "boarding school", "summer camp",
  "hospital", "prison", "courtroom", "small town", "suburbs", "outer space",
  "space station", "submarine", "cruise ship", "desert island", "jungle",
  "arctic", "underwater", "casino", "hotel", "wedding", "christmas",
  "halloween", "thanksgiving", "world war ii", "world war i", "cold war",
  "victorian era", "medieval times", "wild west", "great depression",
  "beach", "farm", "circus", "carnival", "theme park", "amusement park",
  "zoo", "museum", "mansion", "castle", "white house", "wall street",
  "courthouse", "airport", "subway", "lighthouse", "vineyard", "bakery",
  "restaurant", "diner", "motel", "trailer park", "orphanage", "monastery",
  "1920s", "1930s", "1940s", "1950s", "1960s", "1970s", "1980s", "1990s"
]);
const KEYWORD_PROP_TERMS = new Set([
  "time machine", "spaceship", "spacecraft", "robot", "dinosaur", "treasure",
  "sword", "lightsaber", "magic wand", "train", "motorcycle", "helicopter",
  "piano", "chess", "typewriter", "camera", "diamond", "gold", "bomb",
  "briefcase", "map", "diary", "letter", "ring", "crown", "mask", "puppet",
  "video game", "board game", "telescope", "microscope", "sports car",
  "hot air balloon", "violin", "guitar", "surfboard", "skateboard"
]);
const KEYWORD_THEME_TERMS = new Set([
  "revenge", "redemption", "coming of age", "friendship", "betrayal",
  "survival", "heist", "time travel", "undercover", "amnesia", "road trip",
  "fish out of water", "rags to riches", "forbidden love", "love triangle",
  "mistaken identity", "body swap", "con artist", "serial killer",
  "haunted house", "zombie", "vampire", "werewolf", "ghost", "alien",
  "superhero", "dystopia", "post apocalyptic future", "artificial intelligence",
  "virtual reality", "parallel world", "secret identity", "double life",
  "underdog", "rivalry", "kidnapping", "hostage", "escape", "treasure hunt",
  "martial arts", "sibling rivalry", "father son relationship",
  "mother daughter relationship", "unlikely friendship", "talking animals"
]);

function classifyKeywordType(value) {
  const spaced = normalizeClueValue(String(value || ""));
  if (KEYWORD_LOCATION_TERMS.has(spaced)) return "location";
  if (KEYWORD_SETTING_TERMS.has(spaced)) return "setting";
  if (KEYWORD_PROP_TERMS.has(spaced)) return "prop";
  if (KEYWORD_THEME_TERMS.has(spaced)) return "theme";
  if (/(^| )(city|island|hotel|school|prison|hospital|station)$/.test(spaced)) return "setting";
  return "keyword";
}

function formatKeywordClueText(value) {
  const text = String(value || "").trim();
  const replacements = new Map([
    ["ai", "AI"],
    ["a i", "AI"],
    ["aftercreditsstinger", "after-credits scene"],
    ["basedonchildrenbook", "children's book"],
    ["basedonchildrensbook", "children's book"],
    ["basedoncomic", "comic book"],
    ["basedonnovelorbook", "book adaptation"],
    ["basedonplayormusical", "stage adaptation"],
    ["basedontruestory", "true story"],
    ["duringcreditsstinger", "mid-credits scene"]
  ]);
  const normalized = normalizeClueValue(text).replace(/\s+/g, "");

  if (replacements.has(normalized)) {
    return replacements.get(normalized);
  }

  const basedOnText = formatBasedOnKeyword(text);

  if (basedOnText) {
    return basedOnText;
  }

  return text;
}

function formatBasedOnKeyword(value) {
  const words = normalizeClueValue(value).split(/\s+/).filter(Boolean);

  if (words[0] !== "based" || words[1] !== "on") {
    return "";
  }

  const subject = words.slice(2).filter((word) => !["a", "an", "or", "the"].includes(word));

  if (!subject.length) {
    return "";
  }

  if (subject.includes("book") || subject.includes("novel")) {
    return "book adaptation";
  }

  if (subject.includes("comic")) {
    return "comic book";
  }

  if (subject.includes("game") && subject.includes("video")) {
    return "video game";
  }

  if (subject.includes("toy")) {
    return "toy adaptation";
  }

  if (subject.includes("series") || subject.includes("show")) {
    return "TV adaptation";
  }

  if (subject.length === 1) {
    return `${subject[0]} adaptation`;
  }

  return subject.slice(0, MAX_FILLER_CARD_WORDS).join(" ");
}

function getTmdbReleaseYear(item) {
  const year = Number(String(item.release_date || item.first_air_date || "").slice(0, 4));
  return Number.isInteger(year) ? year : null;
}

function formatMovieTitle(movie) {
  return movie.year ? `${movie.title} (${movie.year})` : movie.title;
}

async function findTmdbPerson(actorName, { requireExact = false, tmdbReadAccessToken, tmdbApiKey }) {
  const url = new URL("https://api.themoviedb.org/3/search/person");
  url.searchParams.set("query", actorName);
  url.searchParams.set("include_adult", "false");
  url.searchParams.set("language", "en-US");
  url.searchParams.set("page", "1");

  const headers = {
    accept: "application/json"
  };

  if (tmdbReadAccessToken) {
    headers.authorization = `Bearer ${tmdbReadAccessToken}`;
  } else {
    url.searchParams.set("api_key", tmdbApiKey);
  }

  const response = await fetch(url, { headers });

  if (!response.ok) {
    throw new Error(`TMDb person search failed with ${response.status}.`);
  }

  const body = await response.json();
  const results = Array.isArray(body.results) ? body.results : [];
  const normalizedName = normalizeClueValue(actorName);
  let candidates = results
    .filter((person) => person?.profile_path)
    .map((person) => ({
      id: person.id,
      name: person.name,
      profilePath: person.profile_path,
      popularity: Number(person.popularity || 0),
      exactName: normalizeClueValue(person.name) === normalizedName,
      score:
        (normalizeClueValue(person.name) === normalizedName ? 100 : 0) +
        (person.known_for_department === "Acting" ? 25 : 0) +
        Number(person.popularity || 0)
    }));

  if (requireExact) {
    candidates = candidates.filter((person) => person.exactName);
  }

  candidates = candidates
    .sort((a, b) => b.score - a.score || b.popularity - a.popularity);

  return candidates[0] || null;
}

function buildTmdbImageUrl(profilePath, imageSize) {
  const path = String(profilePath || "").replace(/^\/+/, "");
  return `https://image.tmdb.org/t/p/${imageSize}/${path}`;
}

function validatePuzzleShape(puzzle) {
  if (!puzzle || typeof puzzle !== "object") {
    throwBadPuzzle("Puzzle must be an object.");
  }

  if (!puzzle.id || !puzzle.title || !puzzle.theme || !puzzle.difficulty) {
    throwBadPuzzle("Puzzle needs id, title, theme, and difficulty.");
  }

  if (!Number.isInteger(puzzle.number)) {
    throwBadPuzzle("Puzzle number must be an integer.");
  }

  if (!Number.isInteger(puzzle.spineColumn) || puzzle.spineColumn < 0 || puzzle.spineColumn > 3) {
    throwBadPuzzle("Puzzle spineColumn must be 0, 1, 2, or 3.");
  }

  if (!Array.isArray(puzzle.rows) || puzzle.rows.length !== 4) {
    throwBadPuzzle("Puzzle must have exactly 4 rows.");
  }

  for (const row of puzzle.rows) {
    if (!row.id || !row.answer || !Array.isArray(row.tiles) || row.tiles.length !== 4) {
      throwBadPuzzle("Each row needs id, answer, and exactly 4 tiles.");
    }
  }

  if (!puzzle.spine?.id || !puzzle.spine?.answer) {
    throwBadPuzzle("Puzzle needs a linked fifth movie id and answer.");
  }
}

function throwBadPuzzle(message) {
  const error = new Error(message);
  error.statusCode = 400;
  throw error;
}

// Exported for tests: pure helpers with no I/O.
export { classifyKeywordType, buildPuzzleCandidatesFromClues, formatKeywordClueText };
