/**
 * Movie Grid clue-quality rules: junk filtering, keyword classification,
 * decade-genre composites, tagline support, spread caps, and the person caps
 * (max 6 actors / 1 director) surviving generation.
 */
import test from 'node:test';
import assert from 'node:assert';
import {
  classifyKeywordType, buildPuzzleCandidatesFromClues, formatKeywordClueText,
} from '../server/film/store.js';

test('keyword classifier sorts TMDB tags into specific buckets', () => {
  assert.strictEqual(classifyKeywordType('New York City'), 'location');
  assert.strictEqual(classifyKeywordType('paris france'), 'location');
  assert.strictEqual(classifyKeywordType('high school'), 'setting');
  assert.strictEqual(classifyKeywordType('outer space'), 'setting');
  assert.strictEqual(classifyKeywordType('time machine'), 'prop');
  assert.strictEqual(classifyKeywordType('dinosaur'), 'prop');
  assert.strictEqual(classifyKeywordType('revenge'), 'theme');
  assert.strictEqual(classifyKeywordType('coming of age'), 'theme');
  assert.strictEqual(classifyKeywordType('caper'), 'keyword'); // unclassified stays keyword
});

function clueRow(movieId, title, year, id, clueType, value, extra = {}) {
  return {
    id, movieId, movieTitle: title, movieYear: year,
    clueType, value,
    normalizedValue: value.toLowerCase(),
    displayText: extra.displayText || value,
    hintText: extra.hintText || value,
    difficulty: extra.difficulty || 3,
    source: 'test',
  };
}

/** Build a synthetic 5-movie cast-grid bank: 4 row movies sharing one actor
 *  each with the linked movie, plus fillers of every flavor. */
function syntheticRows() {
  const rows = [];
  const linked = { id: 99, title: 'Linked Classic', year: 1999 };
  const actors = ['Alpha Actor', 'Beta Actor', 'Gamma Actor', 'Delta Actor'];
  const titles = ['Crimson Heist', 'Silent Voyage', 'Golden Summer', 'Midnight Station'];
  const props = ['time machine', 'dinosaur', 'spaceship', 'treasure'];
  const settings = ['high school', 'outer space', 'summer camp', 'theme park'];
  const locations = ['new york city', 'paris france', 'hong kong', 'las vegas'];
  const themes = ['coming of age', 'road trip', 'mistaken identity', 'serial killer'];
  const genres = ['Adventure', 'Fantasy', 'Thriller', 'Mystery'];
  // linked movie holds all four shared actors
  actors.forEach((a, i) => rows.push(clueRow(linked.id, linked.title, linked.year, 900 + i, 'actor', a, { difficulty: 3 })));
  for (let m = 0; m < 4; m++) {
    const id = 10 + m;
    const title = titles[m];
    const year = 1990 + m * 7;
    rows.push(clueRow(id, title, year, id * 100, 'actor', actors[m], { difficulty: 3 }));
    // fillers: junk keyword, generic spread keyword, classified keywords, genre, character, tagline
    rows.push(clueRow(id, title, year, id * 100 + 1, 'keyword', 'woman director'));
    rows.push(clueRow(id, title, year, id * 100 + 2, 'keyword', 'shared everywhere'));
    rows.push(clueRow(id, title, year, id * 100 + 3, 'keyword', props[m]));
    rows.push(clueRow(id, title, year, id * 100 + 4, 'keyword', settings[m]));
    rows.push(clueRow(id, title, year, id * 100 + 5, 'keyword', locations[m]));
    rows.push(clueRow(id, title, year, id * 100 + 6, 'keyword', themes[m]));
    rows.push(clueRow(id, title, year, id * 100 + 7, 'genre', genres[m]));
    rows.push(clueRow(id, title, year, id * 100 + 8, 'character', 'Captain Hero ' + m, { displayText: 'Captain Hero ' + m }));
    rows.push(clueRow(id, title, year, id * 100 + 9, 'quote', 'Destiny finds the brave one tonight ' + (m + 1), { difficulty: 4 }));
  }
  // make 'shared everywhere' appear in 12 extra movies -> too generic to use
  for (let x = 0; x < 12; x++) {
    rows.push(clueRow(200 + x, 'Other ' + x, 2000, 5000 + x, 'keyword', 'shared everywhere'));
  }
  return rows;
}

test('generation: junk dropped, spreads capped, composites built, caps respected', () => {
  const candidates = buildPuzzleCandidatesFromClues(syntheticRows(), 10, {
    difficultyProfiles: ['medium'],
  });
  assert.ok(candidates.length >= 1, 'a candidate puzzle was built');
  const cand = candidates[0];
  assert.strictEqual(cand.linkedMovie.title, 'Linked Classic');
  assert.strictEqual(cand.rows.length, 4);

  let actorTiles = 0, directorTiles = 0;
  for (const row of cand.rows) {
    const all = [row.sharedClue, ...row.fillerClues];
    for (const clue of all) {
      if (clue.clueType === 'actor') actorTiles++;
      if (clue.clueType === 'director') directorTiles++;
      assert.notStrictEqual(clue.value, 'woman director', 'junk keyword never appears');
      assert.notStrictEqual(clue.value, 'shared everywhere', 'over-shared keyword never appears');
    }
    assert.strictEqual(row.fillerClues.length, 3);
    // fillers must be non-person types
    for (const f of row.fillerClues) {
      assert.ok(!['actor', 'director', 'writer', 'composer'].includes(f.clueType),
        'filler is not a person: ' + f.clueType);
    }
  }
  assert.ok(actorTiles <= 6, 'actor cap respected: ' + actorTiles);
  assert.ok(directorTiles <= 1, 'director cap respected: ' + directorTiles);

  // classified keyword types present among fillers
  const fillerTypes = new Set(cand.rows.flatMap((r) => r.fillerClues.map((f) => f.clueType)));
  assert.ok(['setting', 'location', 'prop', 'theme'].some((t) => fillerTypes.has(t)),
    'classified keyword buckets used: ' + [...fillerTypes].join(','));
});

test('genre tiles become decade composites', () => {
  const candidates = buildPuzzleCandidatesFromClues(syntheticRows(), 10, {
    difficultyProfiles: ['easy'],
  });
  const genreClues = candidates[0].rows.flatMap((r) => r.fillerClues).filter((f) => f.clueType === 'genre');
  for (const g of genreClues) {
    assert.match(g.displayText, /^\d{4}s (Adventure|Fantasy|Thriller|Mystery)$/, 'decade-anchored genre: ' + g.displayText);
  }
});

test('formatKeywordClueText still cleans TMDB compound tags', () => {
  assert.strictEqual(formatKeywordClueText('basedonnovelorbook'), 'book adaptation');
});
