/**
 * Bugger Bridge bot sanity checks: the simulation-based bid and card choice
 * always produce legal moves, across random deals and mid-round situations.
 */
import test from 'node:test';
import assert from 'node:assert';
import { calculateAIBid, searchAICard } from '../server/bugger/aiLogic.js';
import { dealCards, getTrump } from '../server/bugger/gameLogic.js';

const RV = { '2':1,'3':2,'4':3,'5':4,'6':5,'7':6,'8':7,'9':8,'10':9,J:10,Q:11,K:12,A:13 };
function winner(trick, trump) {
  let w = trick[0];
  for (const p of trick) {
    if (p.card.suit === w.card.suit && RV[p.card.rank] > RV[w.card.rank]) w = p;
    else if (p.card.suit === trump && w.card.suit !== trump) w = p;
  }
  return w.playerId;
}

test('last bidder never makes the bids add up to the number of cards', () => {
  const players = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  for (let i = 0; i < 40; i++) {
    const cards = 1 + (i % 6);
    const trump = getTrump(i % 5);
    const { hands } = dealCards(players, cards);
    const bids = {};
    players.forEach((p, k) => {
      const b = calculateAIBid(hands[p.id], cards, trump, { ...bids }, 4, k === 3, null, { budget: 1500 });
      assert.ok(Number.isInteger(b) && b >= 0 && b <= cards, `bid ${b} out of range`);
      bids[p.id] = b;
    });
    const total = Object.values(bids).reduce((a, b) => a + b, 0);
    assert.notStrictEqual(total, cards, `bids ${JSON.stringify(bids)} total ${cards}`);
  }
});

test('simulated card choice is always a legal card from the hand', () => {
  const players = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  const order = players.map(p => p.id);
  for (let g = 0; g < 6; g++) {
    const cards = 4 + g;
    const trump = getTrump(g % 5);
    const { hands } = dealCards(players, cards);
    const bids = {};
    order.forEach((id, k) => { bids[id] = calculateAIBid(hands[id], cards, trump, { ...bids }, 4, k === 3, null, { search: false }); });
    const won = Object.fromEntries(order.map(id => [id, 0]));
    const played = [], voids = {}, playedBy = {};
    let leader = 0;
    for (let t = 0; t < cards; t++) {
      const trick = [];
      for (let k = 0; k < 4; k++) {
        const id = order[(leader + k) % 4];
        const hand = hands[id];
        const ctx = {
          allBids: bids, allTricksWon: won, playedThisRound: played.slice(), playerCount: 4, cardsPerPlayer: cards,
          myId: id, seatOrder: order, bidOrder: order, knownVoids: voids, playedBy,
          handSizes: Object.fromEntries(order.map(o => [o, hands[o].length])),
        };
        const card = searchAICard(hand.slice(), trick.slice(), trump, bids[id], won[id], ctx, { budget: 1500 });
        const idx = hand.findIndex(c => c.suit === card.suit && c.rank === card.rank);
        assert.ok(idx >= 0, 'card must come from the hand');
        const lead = trick[0]?.card.suit;
        if (lead && card.suit !== lead) {
          assert.ok(!hand.some(c => c.suit === lead), 'must follow suit when able');
          (voids[id] = voids[id] || {})[lead] = true;
        }
        hand.splice(idx, 1);
        (playedBy[id] = playedBy[id] || []).push(card);
        trick.push({ playerId: id, card });
        played.push(card);
      }
      const w = winner(trick, trump);
      won[w]++;
      leader = order.indexOf(w);
    }
    assert.strictEqual(Object.values(won).reduce((a, b) => a + b, 0), cards);
  }
});

test('play model loads and always picks a legal card', async () => {
  const { loadModel, chooseCardWithModel } = await import('../server/bugger/nn/model.js');
  const model = loadModel();
  assert.ok(model, 'server/bugger/nn/bb-play-model.json should load');
  const players = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  const order = players.map(p => p.id);
  for (let g = 0; g < 10; g++) {
    const cards = 2 + g;
    const trump = getTrump(g % 5);
    const { hands } = dealCards(players, cards);
    const bids = { a: 1, b: 0, c: 2, d: 1 };
    const won = { a: 0, b: 0, c: 0, d: 0 };
    const played = [], voids = {};
    let leader = 0;
    for (let t = 0; t < cards; t++) {
      const trick = [];
      for (let k = 0; k < 4; k++) {
        const id = order[(leader + k) % 4];
        const hand = hands[id];
        const ctx = { allBids: bids, allTricksWon: won, playedThisRound: [...played, ...trick.map(p => p.card)],
          cardsPerPlayer: cards, myId: id, seatOrder: order, knownVoids: voids,
          handSizes: Object.fromEntries(order.map(o => [o, hands[o].length])) };
        const card = chooseCardWithModel(model, hand, trick, trump, ctx);
        assert.ok(card && hand.includes(card), 'card must come from the hand');
        const lead = trick[0]?.card.suit;
        if (lead && card.suit !== lead) {
          assert.ok(!hand.some(c => c.suit === lead), 'must follow suit when able');
          (voids[id] = voids[id] || {})[lead] = true;
        }
        hand.splice(hand.indexOf(card), 1);
        trick.push({ playerId: id, card });
      }
      played.push(...trick.map(p => p.card));
      const w = winner(trick, trump);
      won[w]++;
      leader = order.indexOf(w);
    }
  }
});

test('play model steps aside for 3-player tables', async () => {
  const { loadModel, chooseCardWithModel } = await import('../server/bugger/nn/model.js');
  const model = loadModel();
  const hand = [{ suit: 'Hearts', rank: '2' }, { suit: 'Spades', rank: 'A' }];
  const ctx = { allBids: { a: 1, b: 0, c: 1 }, allTricksWon: {}, myId: 'a', seatOrder: ['a', 'b', 'c'], handSizes: { a: 2, b: 2, c: 2 } };
  assert.strictEqual(chooseCardWithModel(model, hand, [], 'Spades', ctx), null);
});
