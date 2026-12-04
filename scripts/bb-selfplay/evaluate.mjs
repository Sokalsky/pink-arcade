/**
 * Head-to-head test: two bots of type A and two of type B at each table,
 * seats rotating every game.
 *
 *   node scripts/bb-selfplay/evaluate.mjs --a model:server/bugger/nn/bb-play-model.json --b rules --games 500
 *
 * Bidding is the same for both sides (rules bid by default, --bid search for
 * the live simulation bid) so the comparison is about card play.
 */

import { tournament, makeRng, formatStats } from "./engine.mjs";
import { policyFromSpec, ruleBid, searchBid } from "./policies.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const games = +(args.games || 200);
const rng = makeRng(+(args.seed || 99));
Math.random = makeRng(+(args.seed || 99) * 31 + 5);
const bid = args.bid === "search" ? searchBid(+(args.bidbudget || 4000)) : ruleBid(0);
const budget = +(args.budget || 8000);

const A = policyFromSpec(args.a, { name: "A:" + args.a.split("/").pop(), bid, budget });
const B = policyFromSpec(args.b, { name: "B:" + args.b.split("/").pop(), bid, budget });
const t0 = Date.now();
const stats = tournament([A, B, A, B], games, rng);
console.log(formatStats(stats));
console.log(`${games} games in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
console.log("JSON " + JSON.stringify(stats));
