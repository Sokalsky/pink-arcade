/**
 * Bot "policies" for self-play: the hand-written rules, the live simulation
 * bot, and the neural-network bot.
 */

import { calculateAIBid, heuristicBid, selectAICard, searchAICard } from "../../server/bugger/aiLogic.js";
import { loadModel, chooseCardWithModel } from "../../server/bugger/nn/model.js";
import { legalCards } from "./engine.mjs";

/** Rule-based bid, optionally nudged ±1 at random so training sees over/under bids too */
export function ruleBid(noise = 0) {
  return (hand, cards, trump, bids, n, isLast, rng) => {
    let b = heuristicBid(hand, cards, trump, bids, n, isLast, null);
    if (noise > 0 && rng() < noise) {
      const nb = b + (rng() < 0.5 ? -1 : 1);
      const sum = Object.values(bids).reduce((a, x) => a + x, 0);
      if (nb >= 0 && nb <= cards && !(isLast && sum + nb === cards)) b = nb;
    }
    return b;
  };
}

export function searchBid(budget) {
  return (hand, cards, trump, bids, n, isLast) => calculateAIBid(hand, cards, trump, bids, n, isLast, null, { budget });
}

function withExploration(play, eps) {
  if (!eps) return play;
  return (hand, trick, trump, bid, won, ctx, rng) => {
    if (rng() < eps) {
      const legal = legalCards(hand, trick);
      return legal[Math.floor(rng() * legal.length)];
    }
    return play(hand, trick, trump, bid, won, ctx, rng);
  };
}

export function rulesPolicy({ name = "rules", bid = ruleBid(), eps = 0 } = {}) {
  return { name, bid, play: withExploration((h, tr, t, b, w, ctx) => selectAICard(h, tr, t, b, w, null, ctx), eps) };
}

export function searchPolicy({ name = "live", bid, budget = 20000, eps = 0 } = {}) {
  return { name, bid: bid || searchBid(budget), play: withExploration((h, tr, t, b, w, ctx) => searchAICard(h, tr, t, b, w, ctx, { budget }), eps) };
}

export function modelPolicy({ name = "model", path, bid = ruleBid(), eps = 0 } = {}) {
  const model = loadModel(path);
  if (!model) throw new Error(`no model at ${path}`);
  const play = (h, tr, t, b, w, ctx) =>
    chooseCardWithModel(model, h, tr, t, ctx) || selectAICard(h, tr, t, b, w, null, ctx);
  return { name, bid, play: withExploration(play, eps) };
}

/** "rules", "live", or "model:<path>" */
export function policyFromSpec(spec, opts = {}) {
  if (spec === "rules") return rulesPolicy(opts);
  if (spec === "live") return searchPolicy(opts);
  if (spec.startsWith("model:")) return modelPolicy({ ...opts, path: spec.slice(6) });
  throw new Error("unknown policy " + spec);
}
