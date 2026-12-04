/**
 * Bugger Bridge — fast headless game engine for self-play.
 * Same rules and scoring as server/bugger/bugger.js, no sockets or database.
 *
 * A "policy" is { name, bid(hand, cards, trump, bidsSoFar, nPlayers, isLast, rng),
 *                 play(hand, trick, trump, myBid, myWon, ctx, rng) }
 * ctx carries the same table info the live server gives the bots.
 */

import { dealCards, getTrump } from "../../server/bugger/gameLogic.js";

const RV = { "2": 1, "3": 2, "4": 3, "5": 4, "6": 5, "7": 6, "8": 7, "9": 8, "10": 9, J: 10, Q: 11, K: 12, A: 13 };

export function roundSequence(n) {
  const max = Math.floor(52 / n), seq = [];
  for (let i = max; i >= 1; i--) seq.push(i);
  for (let i = 1; i < n; i++) seq.push(1);
  for (let i = 2; i <= max; i++) seq.push(i);
  return seq;
}

export function trickWinner(trick, trump) {
  let w = trick[0];
  for (const p of trick) {
    if (p.card.suit === w.card.suit && RV[p.card.rank] > RV[w.card.rank]) w = p;
    else if (p.card.suit === trump && w.card.suit !== trump) w = p;
  }
  return w.playerId;
}

export function legalCards(hand, trick) {
  const lead = trick[0]?.card.suit;
  const f = lead ? hand.filter(c => c.suit === lead) : [];
  return f.length ? f : hand;
}

/** Seeded RNG (mulberry32) so runs are reproducible */
export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Play one full game. Hooks:
 *   onDecision({ pid, seat, hand(before), trick(before), card, ctx, legal })
 *   onRoundEnd({ won, bids, cards })
 * Returns final scores per seat.
 */
export function playGame(policies, rng, hooks = {}, stats = null) {
  const n = policies.length;
  const ids = policies.map((_, i) => "p" + i);
  const players = ids.map(id => ({ id }));
  const seq = roundSequence(n);
  const scores = ids.map(() => 0);

  for (let ri = 0; ri < seq.length; ri++) {
    const cards = seq[ri], trump = getTrump(ri % 5);
    const { hands } = dealCards(players, cards);
    const dealer = ri % n;
    const order = [];
    for (let i = 1; i <= n; i++) order.push((dealer + i) % n);
    const bidOrder = order.map(s => ids[s]);

    const bids = {};
    for (let k = 0; k < n; k++) {
      const s = order[k];
      const b = policies[s].bid(hands[ids[s]].slice(), cards, trump, { ...bids }, n, k === n - 1, rng);
      bids[ids[s]] = b;
    }

    const won = Object.fromEntries(ids.map(id => [id, 0]));
    const played = [];
    const voids = {};
    const playedBy = Object.fromEntries(ids.map(id => [id, []]));
    let leader = order[0];
    for (let t = 0; t < cards; t++) {
      const trick = [];
      for (let k = 0; k < n; k++) {
        const s = (leader + k) % n, pid = ids[s], hand = hands[pid];
        const ctx = {
          allBids: bids, allTricksWon: won, playedThisRound: played.slice(),
          playerCount: n, cardsPerPlayer: cards,
          myId: pid, seatOrder: ids, bidOrder,
          handSizes: Object.fromEntries(ids.map(id => [id, hands[id].length])),
          knownVoids: voids, playedBy,
        };
        const legal = legalCards(hand, trick);
        const pick = policies[s].play(hand.slice(), trick.slice(), trump, bids[pid], won[pid], ctx, rng);
        const idx = hand.findIndex(c => c.suit === pick.suit && c.rank === pick.rank);
        if (idx < 0 || !legal.some(c => c.suit === pick.suit && c.rank === pick.rank)) {
          throw new Error(`${policies[s].name} made an illegal play`);
        }
        const card = hand[idx];
        if (hooks.onDecision) hooks.onDecision({ pid, seat: s, hand: hand.slice(), trick: trick.slice(), card, ctx, legal, trump });
        const lead = trick[0]?.card.suit;
        if (lead && card.suit !== lead) (voids[pid] = voids[pid] || {})[lead] = true;
        hand.splice(idx, 1);
        playedBy[pid].push(card);
        trick.push({ playerId: pid, card });
        played.push(card);
      }
      const w = trickWinner(trick, trump);
      won[w]++;
      leader = ids.indexOf(w);
    }

    if (hooks.onRoundEnd) hooks.onRoundEnd({ won: { ...won }, bids: { ...bids }, cards });
    for (let s = 0; s < n; s++) {
      const pid = ids[s], met = won[pid] === bids[pid];
      const pts = met ? 10 + won[pid] : won[pid];
      scores[s] += pts;
      if (stats) {
        const st = stats[policies[s].name];
        st.rounds++; st.met += met ? 1 : 0; st.pts += pts;
      }
    }
  }
  return scores;
}

/** Seats rotate every game so no policy gets a lucky seat */
export function tournament(mix, games, rng) {
  const stats = {};
  for (const p of mix) stats[p.name] = stats[p.name] || { rounds: 0, met: 0, pts: 0, wins: 0, games: 0 };
  for (let g = 0; g < games; g++) {
    const rot = g % mix.length;
    const seats = mix.map((_, i) => mix[(i + rot) % mix.length]);
    const sc = playGame(seats, rng, {}, stats);
    const best = Math.max(...sc);
    const nBest = sc.filter(x => x === best).length;
    seats.forEach((p, i) => { stats[p.name].games++; if (sc[i] === best) stats[p.name].wins += 1 / nBest; });
  }
  return stats;
}

export function formatStats(stats) {
  return Object.entries(stats).map(([name, s]) =>
    `${name.padEnd(12)} hit ${(100 * s.met / s.rounds).toFixed(1)}%  pts/game ${(s.pts / s.games).toFixed(1)}  won ${(100 * s.wins / s.games).toFixed(1)}% of games`
  ).join("\n");
}
