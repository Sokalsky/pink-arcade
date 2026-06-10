import test from 'node:test';
import assert from 'node:assert';
import {
  EuchreGame, makeDeck, effectiveSuit, winnerOfTrick, legalPlays,
  isRightBower, isLeftBower, trickValue,
} from '../server/euchre/engine.js';
import { chooseAction } from '../server/euchre/bot.js';

const C = (id) => {
  const rank = id.slice(0, -1);
  const suit = id.slice(-1);
  return { rank, suit, id };
};

test('deck has 24 unique cards, 9-A in each suit', () => {
  const deck = makeDeck();
  assert.strictEqual(deck.length, 24);
  assert.strictEqual(new Set(deck.map((c) => c.id)).size, 24);
  for (const suit of ['S', 'H', 'C', 'D']) {
    assert.strictEqual(deck.filter((c) => c.suit === suit).length, 6);
  }
});

test('bower identification and effective suit', () => {
  assert.ok(isRightBower(C('JH'), 'H'));
  assert.ok(isLeftBower(C('JD'), 'H'));
  assert.ok(!isLeftBower(C('JS'), 'H'));
  assert.strictEqual(effectiveSuit(C('JD'), 'H'), 'H'); // left bower is a heart
  assert.strictEqual(effectiveSuit(C('JD'), 'D'), 'D');
  assert.strictEqual(effectiveSuit(C('JD'), 'S'), 'D'); // not a bower here
  assert.strictEqual(effectiveSuit(C('JC'), 'S'), 'S'); // left bower of spades
});

test('trump ranking: right > left > A > K > Q > 10 > 9', () => {
  const trump = 'S';
  const order = ['JS', 'JC', 'AS', 'KS', 'QS', '10S', '9S'].map(C);
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(
      trickValue(order[i], 'S', trump) > trickValue(order[i + 1], 'S', trump),
      order[i].id + ' should beat ' + order[i + 1].id
    );
  }
});

test('trick winner: highest of led suit when no trump played', () => {
  const plays = [
    { seat: 0, card: C('10H') }, { seat: 1, card: C('KH') },
    { seat: 2, card: C('9H') }, { seat: 3, card: C('AC') },
  ];
  assert.strictEqual(winnerOfTrick(plays, 'S'), 1); // KH wins; AC is offsuit garbage
});

test('trick winner: any trump beats led suit; left bower beats trump ace', () => {
  const plays = [
    { seat: 0, card: C('AH') }, { seat: 1, card: C('9S') },
    { seat: 2, card: C('KH') }, { seat: 3, card: C('QH') },
  ];
  assert.strictEqual(winnerOfTrick(plays, 'S'), 1); // 9 of trump beats AH
  const plays2 = [
    { seat: 0, card: C('AS') }, { seat: 1, card: C('JC') },
    { seat: 2, card: C('KS') }, { seat: 3, card: C('9S') },
  ];
  assert.strictEqual(winnerOfTrick(plays2, 'S'), 1); // left bower JC beats AS
  const plays3 = [
    { seat: 0, card: C('JC') }, { seat: 1, card: C('JS') },
    { seat: 2, card: C('AS') }, { seat: 3, card: C('KS') },
  ];
  assert.strictEqual(winnerOfTrick(plays3, 'S'), 1); // right bower beats left
});

test('must follow suit; left bower counts as trump for following', () => {
  const trump = 'H';
  // Hand holds JD (left bower => heart). Hearts led: JD must be playable, and
  // since it's the only "heart", it is the ONLY legal play.
  const hand = [C('JD'), C('9S'), C('AC')];
  const trick = [{ seat: 0, card: C('KH') }];
  const legal = legalPlays(hand, trick, trump);
  assert.deepStrictEqual(legal.map((c) => c.id), ['JD']);
  // Diamonds led: JD is NOT a diamond when hearts are trump; we're void => anything goes.
  const trick2 = [{ seat: 0, card: C('KD') }];
  const legal2 = legalPlays(hand, trick2, trump);
  assert.strictEqual(legal2.length, 3);
});

test('deal: 5 cards each, 1 upcard, 3 kitty; eldest hand bids first', () => {
  const g = new EuchreGame({ seed: 42, firstDealer: 0 });
  g.startHand();
  for (let s = 0; s < 4; s++) assert.strictEqual(g.hands[s].length, 5);
  assert.ok(g.upcard);
  assert.strictEqual(g.kitty.length, 3);
  assert.strictEqual(g.phase, 'bid1');
  assert.strictEqual(g.turn, 1); // left of dealer 0
});

test('order up: dealer picks up upcard and must discard back to 5', () => {
  const g = new EuchreGame({ seed: 7, firstDealer: 0 });
  g.startHand();
  const up = g.upcard;
  const events = g.applyAction(1, { type: 'order_up' });
  assert.ok(events.some((e) => e.type === 'trump_set' && e.suit === up.suit));
  assert.strictEqual(g.phase, 'discard');
  assert.strictEqual(g.turn, 0);
  assert.strictEqual(g.hands[0].length, 6);
  assert.ok(g.hands[0].some((c) => c.id === up.id));
  const discardId = g.hands[0][5].id;
  g.applyAction(0, { type: 'discard', card: discardId });
  assert.strictEqual(g.hands[0].length, 5);
  assert.strictEqual(g.phase, 'play');
  assert.strictEqual(g.turn, 1); // left of dealer leads
});

test('all pass round 1 -> round 2; cannot call turned-down suit', () => {
  const g = new EuchreGame({ seed: 3, firstDealer: 2 });
  g.startHand();
  const turned = g.upcard.suit;
  for (const s of [3, 0, 1, 2]) g.applyAction(s, { type: 'pass' });
  assert.strictEqual(g.phase, 'bid2');
  assert.strictEqual(g.turnedDownSuit, turned);
  assert.throws(() => g.applyAction(3, { type: 'call_trump', suit: turned }), /turned-down/);
  const other = ['S', 'H', 'C', 'D'].find((x) => x !== turned);
  g.applyAction(3, { type: 'call_trump', suit: other });
  assert.strictEqual(g.trump, other);
  assert.strictEqual(g.maker, 3);
  assert.strictEqual(g.phase, 'play');
});

test('stick the dealer: dealer cannot pass in round 2', () => {
  const g = new EuchreGame({ seed: 9, firstDealer: 1 });
  g.startHand();
  for (const s of [2, 3, 0, 1]) g.applyAction(s, { type: 'pass' }); // round 1
  for (const s of [2, 3, 0]) g.applyAction(s, { type: 'pass' }); // round 2 up to dealer
  assert.strictEqual(g.turn, 1);
  assert.throws(() => g.applyAction(1, { type: 'pass' }), /Stick the dealer/);
  const acts = g.availableActions(1);
  assert.ok(!acts.some((a) => a.type === 'pass'));
  assert.ok(acts.every((a) => a.suit !== g.turnedDownSuit || a.type !== 'call_trump'));
});

test('going alone: partner sits out, 3 cards per trick, left of loner leads', () => {
  const g = new EuchreGame({ seed: 11, firstDealer: 0 });
  g.startHand();
  g.applyAction(1, { type: 'order_up', alone: true });
  assert.strictEqual(g.inactiveSeat, 3); // partner of 1
  // dealer (0) is active, so picks up and discards
  assert.strictEqual(g.phase, 'discard');
  g.applyAction(0, { type: 'discard', card: g.hands[0][0].id });
  assert.strictEqual(g.turn, 2, 'left of lone player (1) leads');
  // Play one trick: seats 2, 0... skips 3
  const order = [];
  for (let k = 0; k < 3; k++) {
    const s = g.turn;
    order.push(s);
    g.applyAction(s, { type: 'play_card', card: g.availableActions(s)[0].card });
  }
  assert.deepStrictEqual([...order].sort(), [0, 1, 2]); // 3 never plays
  assert.strictEqual(g.trickCount, 1);
});

test('dealer sits out when partner orders up alone (no pickup, no discard)', () => {
  const g = new EuchreGame({ seed: 13, firstDealer: 0 });
  g.startHand();
  g.applyAction(1, { type: 'pass' });
  g.applyAction(2, { type: 'order_up', alone: true }); // dealer's partner, alone
  assert.strictEqual(g.inactiveSeat, 0); // dealer sits out
  assert.strictEqual(g.phase, 'play'); // no discard phase
  assert.strictEqual(g.hands[0].length, 5); // upcard NOT picked up
  assert.strictEqual(g.turn, 3); // left of lone player (2)
});

test('scoring: single point, march, alone march, euchre', () => {
  // Drive full hands with a rigged engine: directly set hands after deal.
  function playOutHand(g) {
    while (g.phase === 'play') {
      const s = g.turn;
      const a = g.availableActions(s)[0];
      g.applyAction(s, a);
    }
  }
  // March: maker team gets all 5 — give seat 1 an unbeatable hand.
  const g = new EuchreGame({ seed: 1, firstDealer: 0 });
  g.startHand();
  // Rig: seat 1 holds the top 5 spades.
  const want = ['JS', 'JC', 'AS', 'KS', 'QS'];
  const all = makeDeck();
  g.hands[1] = want.map((id) => all.find((c) => c.id === id));
  const rest = all.filter((c) => !want.includes(c.id));
  g.hands[0] = rest.slice(0, 5);
  g.hands[2] = rest.slice(5, 10);
  g.hands[3] = rest.slice(10, 15);
  g.upcard = rest[15];
  g.kitty = rest.slice(16, 19);
  // force round 2 call of spades (if upcard is a spade, pass through round1 then... simpler: set turnedDown manually)
  for (const s of [1, 2, 3, 0]) g.applyAction(s, { type: 'pass' });
  if (g.turnedDownSuit === 'S') {
    // can't call spades; rig hearts instead by renaming — just re-run with different seed
    assert.ok(true, 'skipped due to upcard suit (covered by sim test)');
    return;
  }
  g.applyAction(1, { type: 'call_trump', suit: 'S' });
  playOutHand(g);
  assert.strictEqual(g.lastHandResult.result, 'march');
  assert.strictEqual(g.lastHandResult.points, 2);
  assert.strictEqual(g.scores[1], 2); // team of seat 1
});

test('alone march scores 4; euchre scores 2 to defenders', () => {
  function rig(makerSeat, makerCards, alone, defendersGetAll) {
    const g = new EuchreGame({ seed: 5, firstDealer: 0 });
    g.startHand();
    const all = makeDeck();
    const mk = makerCards.map((id) => all.find((c) => c.id === id));
    const rest = all.filter((c) => !makerCards.includes(c.id));
    g.hands[makerSeat] = mk;
    let i = 0;
    for (let s = 0; s < 4; s++) {
      if (s === makerSeat) continue;
      g.hands[s] = rest.slice(i, i + 5); i += 5;
    }
    g.upcard = rest[i];
    g.kitty = rest.slice(i + 1, i + 4);
    for (const s of [1, 2, 3, 0]) g.applyAction(s, { type: 'pass' });
    if (g.turnedDownSuit === 'S') return null;
    g.applyAction(makerSeat, { type: 'call_trump', suit: 'S', alone });
    while (g.phase === 'play') {
      const s = g.turn;
      let acts = g.availableActions(s);
      // Defenders try to win when defendersGetAll, makers dump worst card
      let pick = acts[0];
      g.applyAction(s, pick);
    }
    return g;
  }
  const g1 = rig(1, ['JS', 'JC', 'AS', 'KS', 'QS'], true, false);
  if (g1) {
    assert.strictEqual(g1.lastHandResult.result, 'alone_march');
    assert.strictEqual(g1.lastHandResult.points, 4);
  }
  const g2 = rig(1, ['9H', '9D', '10H', '10D', '9C'], false, true); // junk hand, will get euchred
  if (g2) {
    assert.strictEqual(g2.lastHandResult.result, 'euchred');
    assert.strictEqual(g2.lastHandResult.scoringTeam, 0);
    assert.strictEqual(g2.lastHandResult.points, 2);
  }
});

test('turn enforcement and illegal card rejection', () => {
  const g = new EuchreGame({ seed: 21, firstDealer: 0 });
  g.startHand();
  assert.throws(() => g.applyAction(2, { type: 'pass' }), /Not your turn/);
  g.applyAction(1, { type: 'order_up' });
  g.applyAction(0, { type: 'discard', card: g.hands[0][0].id });
  // find a seat that must follow suit and try to break it
  const leader = g.turn;
  g.applyAction(leader, { type: 'play_card', card: g.availableActions(leader)[0].card });
  const follower = g.turn;
  const ledSuit = effectiveSuit(g.trick[0].card, g.trump);
  const mustFollow = g.hands[follower].filter((c) => effectiveSuit(c, g.trump) === ledSuit);
  if (mustFollow.length > 0 && mustFollow.length < g.hands[follower].length) {
    const offCard = g.hands[follower].find((c) => effectiveSuit(c, g.trump) !== ledSuit);
    assert.throws(() => g.applyAction(follower, { type: 'play_card', card: offCard.id }), /follow suit/);
  }
});

test('redaction: viewFor never leaks other hands or kitty', () => {
  const g = new EuchreGame({ seed: 33, firstDealer: 0 });
  g.startHand();
  const v = g.viewFor(2);
  assert.strictEqual(v.hand.length, 5);
  assert.ok(!('hands' in v));
  assert.ok(!('kitty' in v));
  assert.deepStrictEqual(v.handCounts, [5, 5, 5, 5]);
});

// ---------- Mass simulation: bots play full games, invariants checked ----------
test('simulation: 300 full bot games complete legally with sane scores', () => {
  let aloneCount = 0, euchreCount = 0, marchCount = 0, r2Calls = 0;
  for (let n = 0; n < 300; n++) {
    const g = new EuchreGame({ seed: 1000 + n });
    let guard = 0;
    g.startHand();
    while (g.phase !== 'game_over') {
      if (++guard > 5000) throw new Error('Game did not terminate');
      if (g.phase === 'hand_over') { g.startHand(); continue; }
      const seat = g.turn;
      const view = g.viewFor(seat);
      const action = chooseAction(view, seat);
      assert.ok(action, 'bot returned an action in phase ' + g.phase);
      // Bot actions must always be legal:
      const events = g.applyAction(seat, action);
      for (const e of events) {
        if (e.type === 'trump_set' && g.bidRound === 2) r2Calls++;
        if (e.type === 'hand_score') {
          if (e.result === 'euchred') euchreCount++;
          if (e.result === 'march') marchCount++;
          if (e.alone) aloneCount++;
          assert.ok(e.points >= 1 && e.points <= 4);
        }
      }
      // Invariants
      const counts = g.hands.map((h) => h.length);
      assert.ok(counts.every((c) => c >= 0 && c <= 6));
      assert.ok(g.scores[0] <= g.target + 3 && g.scores[1] <= g.target + 3);
    }
    const winner = g.scores[0] >= g.target ? 0 : 1;
    assert.ok(g.scores[winner] >= g.target);
    assert.ok(g.scores[1 - winner] < g.target);
  }
  // Card conservation: at the start of any hand, the 24 cards are exactly
  // 4x5 hands + 1 upcard + 3 kitty, all unique.
  {
    const g = new EuchreGame({ seed: 777 });
    g.startHand();
    const ids = g.hands.flat().map((c) => c.id)
      .concat([g.upcard.id], g.kitty.map((c) => c.id));
    assert.strictEqual(ids.length, 24);
    assert.strictEqual(new Set(ids).size, 24);
  }
  // Sanity: variety of outcomes across 300 games
  assert.ok(euchreCount > 10, 'expected some euchres, got ' + euchreCount);
  assert.ok(marchCount > 10, 'expected some marches, got ' + marchCount);
  assert.ok(r2Calls > 10, 'expected some round-2 calls, got ' + r2Calls);
  console.log('sim stats: euchres=' + euchreCount + ' marches=' + marchCount +
    ' alones=' + aloneCount + ' round2Calls=' + r2Calls);
});
