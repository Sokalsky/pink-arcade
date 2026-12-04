/**
 * Generate self-play training data.
 *
 *   node scripts/bb-selfplay/generate.mjs --games 20000 --policy rules --out data/gen0 --seed 1
 *
 * Every recorded example is a situation right after a player chose a card
 * (see server/bugger/nn/features.js) and the label is how many more tricks
 * that player went on to take that round.
 *
 * Writes <out>/X_<seed>.i8 (N x NUM_FEATURES int8) and <out>/y_<seed>.u8 (N labels).
 */

import { mkdirSync, openSync, writeSync, closeSync } from "fs";
import { join } from "path";
import { playGame, makeRng } from "./engine.mjs";
import { policyFromSpec, ruleBid, searchBid } from "./policies.mjs";
import { encodeSituation, NUM_FEATURES } from "../../server/bugger/nn/features.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const games = +(args.games || 1000);
const seed = +(args.seed || 1);
const out = args.out || "data/gen0";
const keep = +(args.keep || 0.08);       // fraction of decisions to record
const eps = +(args.eps || 0.1);          // random-move rate, for variety
const bidNoise = +(args.bidnoise || 0.3);
const specs = (args.policy || "rules").split(",");
// --bid search: bid like the live bots (simulation), with a smaller budget for speed
const bidFor = () => (args.bid === "search" ? searchBid(+(args.bidbudget || 2000)) : ruleBid(bidNoise));

mkdirSync(out, { recursive: true });
const rng = makeRng(seed);
// dealCards uses Math.random; seed it too so a run can be reproduced
Math.random = makeRng(seed * 7919 + 17);

const policies = [0, 1, 2, 3].map(i => policyFromSpec(specs[i % specs.length], { eps, bid: bidFor(), name: "p" + i }));

const fx = openSync(join(out, `X_${seed}.i8`), "w");
const fy = openSync(join(out, `y_${seed}.u8`), "w");
const feats = new Int8Array(NUM_FEATURES);
let pending = [];
let total = 0;
const t0 = Date.now();

for (let g = 0; g < games; g++) {
  playGame(policies, rng, {
    onDecision({ pid, hand, trick, card, ctx, legal, trump }) {
      if (legal.length < 2 || rng() >= keep) return;
      const rest = hand.filter(c => c !== card);
      const inTrick = new Set(trick.map(p => p.card.suit + "|" + p.card.rank));
      encodeSituation({
        hand: rest,
        trick: [...trick, { playerId: pid, card }],
        gone: ctx.playedThisRound.filter(c => !inTrick.has(c.suit + "|" + c.rank)),
        trump, me: pid, seatOrder: ctx.seatOrder,
        bids: ctx.allBids, won: ctx.allTricksWon,
        handSizes: { ...ctx.handSizes, [pid]: rest.length },
        voids: ctx.knownVoids, cardsPerPlayer: ctx.cardsPerPlayer,
      }, feats);
      pending.push({ x: Buffer.from(feats.buffer.slice(0)), pid, wonBefore: ctx.allTricksWon[pid] });
    },
    onRoundEnd({ won }) {
      if (!pending.length) return;
      const X = Buffer.concat(pending.map(p => p.x));
      const y = Buffer.from(pending.map(p => won[p.pid] - p.wonBefore));
      writeSync(fx, X); writeSync(fy, y);
      total += pending.length;
      pending = [];
    },
  });
  if ((g + 1) % 1000 === 0) {
    console.log(`seed ${seed}: ${g + 1}/${games} games, ${total} examples, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
}
closeSync(fx); closeSync(fy);
console.log(`done: ${total} examples in ${out}`);
