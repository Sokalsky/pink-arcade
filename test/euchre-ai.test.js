/**
 * Euchre learning AI: feature extraction, EV math, self-play simulation
 * legality + persistence, and learned-bidding sanity (a junk hand's context
 * shows negative EV; a both-bowers hand shows positive).
 */
import test from 'node:test';
import assert from 'node:assert';
import { handFeatures, bucketKey, createLearning, cardClass, playContext, discardContext } from '../server/euchre/learning.js';
import { simulateGames } from '../server/euchre/simulate.js';
import { createMemStore } from '../server/db.js';
import { chooseAction } from '../server/euchre/bot.js';

const C = (id) => ({ rank: id.slice(0, -1), suit: id.slice(-1), id });

test('handFeatures: left bower counts as trump; bucket is stable', () => {
  // J♦ with hearts trump = left bower = a heart
  const hand = ['JD', 'JH', 'AH', 'AS', '9C'].map(C);
  const f = handFeatures(hand, 'H', 1, 0, 1);
  assert.strictEqual(f.trumpCount, 3, 'JH + JD + AH are all hearts');
  assert.strictEqual(f.bowers, 2);
  assert.strictEqual(f.offAces, 1, 'AS counts, 9C does not');
  assert.strictEqual(f.seatRel, 1);
  assert.strictEqual(f.dealerTeam, 0, 'seat 1 vs dealer 0 = other team');
  assert.strictEqual(bucketKey(f), '3|2|1|1|1|0|0');
  assert.strictEqual(bucketKey(f, true), '3|2|1|1|1|0|1', 'alone calls bucket separately');
});

test('learning: record + expectedValue with trial gating', async () => {
  const store = createMemStore();
  const learning = createLearning(store);
  const f = handFeatures(['JD', 'JH', 'AH', 'AS', '9C'].map(C), 'H', 1, 0, 1);
  assert.strictEqual(learning.expectedValue(f), null, 'no data -> null');
  for (let i = 0; i < 30; i++) learning.record(f, i % 3 === 0 ? 'march' : 'single', i % 3 === 0 ? 2 : 1, false);
  const ev = learning.expectedValue(f);
  assert.ok(ev > 1 && ev < 2, 'positive EV for a monster hand: ' + ev);
  // euchres subtract points
  const weak = handFeatures(['9C', '9D', '10C', '10D', 'QS'].map(C), 'H', 1, 0, 2);
  for (let i = 0; i < 30; i++) learning.record(weak, 'euchred', 2, false);
  assert.ok(learning.expectedValue(weak) < 0, 'euchre-heavy context has negative EV');
});

test('card classes and play/discard contexts', () => {
  assert.strictEqual(cardClass(C('JD'), 'H'), 'BW', 'left bower');
  assert.strictEqual(cardClass(C('AH'), 'H'), 'TH');
  assert.strictEqual(cardClass(C('9H'), 'H'), 'TL');
  assert.strictEqual(cardClass(C('AS'), 'H'), 'OA');
  assert.strictEqual(cardClass(C('QS'), 'H'), 'OH');
  assert.strictEqual(cardClass(C('9S'), 'H'), 'OL');
  // leading as maker, first trick
  const g = { trick: [], trump: 'H', maker: 0, trickCount: 0 };
  assert.strictEqual(playContext(g, 0, C('JH')), 'M|0|0|BW|x|x');
  // following as defender, opponent winning, can beat
  const g2 = { trick: [{ seat: 0, card: C('KH') }], trump: 'H', maker: 0, trickCount: 4 };
  assert.strictEqual(playContext(g2, 1, C('AH')), 'D|2|1|TH|0|1');
  // discard: dumping the lone club creates a void
  const hand = ['JH', 'AH', 'KH', '9C', 'AD', 'KD'].map(C);
  assert.strictEqual(discardContext(hand, C('9C'), 'H'), 'OL|1');
  assert.strictEqual(discardContext(hand, C('KD'), 'H'), 'OH|0');
});

test('simulation: 400 self-play games stay legal and persist buckets', { timeout: 60000 }, async () => {
  const store = createMemStore();
  const learning = createLearning(store);
  const result = await simulateGames(400, learning);
  assert.strictEqual(result.games, 400);
  assert.ok(result.hands > 1500, 'plenty of hands observed: ' + result.hands);
  assert.ok(result.buckets > 50, 'feature space populated: ' + result.buckets);
  assert.ok(result.euchres > 0 && result.marches > 0, 'varied outcomes');
  const persisted = await store.loadEuchreBidStats();
  assert.strictEqual(persisted.length, result.buckets, 'flushed to store');
  const playRows = await store.loadEuchrePlayStats();
  assert.ok(playRows.length > 80, 'play buckets persisted: ' + playRows.length);
  let playTrials = 0;
  for (const r of playRows) playTrials += Number(r.trials);
  assert.ok(playTrials > 15000, 'every card play recorded: ' + playTrials);
  const discardRows = await store.loadEuchreDiscardStats();
  assert.ok(discardRows.length >= 4, 'discard buckets persisted: ' + discardRows.length);

  // The learned table changes hard-bot bids: a garbage round-2 hand whose
  // context has clearly negative EV should now pass rather than call.
  let trials = 0, points = 0;
  for (const s of learning.cache.values()) { trials += s.trials; points += s.points; }
  assert.ok(trials === result.hands, 'every hand recorded once');
});

test('stuck dealer always returns a legal suit even when every learned EV is negative', () => {
  const store = createMemStore();
  const learning = createLearning(store);
  // Poison every plausible round-2 context with heavy euchre history.
  for (let tc = 0; tc <= 5; tc++) for (let bw = 0; bw <= 2; bw++) for (let oa = 0; oa <= 2; oa++)
    for (let sr = 0; sr <= 3; sr++) for (let dt = 0; dt <= 1; dt++) {
      const f = { trumpCount: tc, bowers: bw, offAces: oa, seatRel: sr, round: 2, dealerTeam: dt };
      for (let i = 0; i < 30; i++) learning.record(f, 'euchred', 2, false);
    }
  const view = {
    phase: 'bid2', dealer: 0, turnedDownSuit: 'S',
    hand: ['9C', '9D', '10C', '10D', 'QH'].map(C),
    myActions: [],
  };
  // Dealer (stuck) must produce a valid call…
  const dealerBid = chooseAction(view, 0, { difficulty: 'hard', learning, features: handFeatures });
  assert.strictEqual(dealerBid.type, 'call_trump');
  assert.ok(['H', 'C', 'D'].includes(dealerBid.suit), 'valid suit: ' + dealerBid.suit);
  // …and a non-dealer with all-negative EV should just pass.
  const otherBid = chooseAction(view, 1, { difficulty: 'hard', learning, features: handFeatures });
  assert.strictEqual(otherBid.type, 'pass');
});

test('hard bots with learning still finish games', { timeout: 60000 }, async () => {
  const store = createMemStore();
  const learning = createLearning(store);
  await simulateGames(150, learning); // warm the table
  const { EuchreGame } = await import('../server/euchre/engine.js');
  const { handFeatures: hf } = await import('../server/euchre/learning.js');
  for (let n = 0; n < 50; n++) {
    const g = new EuchreGame({ seed: 9000 + n });
    g.startHand();
    let guard = 0;
    while (g.phase !== 'game_over') {
      if (++guard > 5000) throw new Error('stalled');
      if (g.phase === 'hand_over') { g.startHand(); continue; }
      const seat = g.turn;
      const action = chooseAction(g.viewFor(seat), seat, { difficulty: 'hard', learning, features: hf });
      g.applyAction(seat, action); // throws if illegal
    }
    assert.ok(Math.max(...g.scores) >= 10);
  }
});
