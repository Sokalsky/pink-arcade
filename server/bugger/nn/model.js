/**
 * Bugger Bridge — small neural network for card play.
 *
 * Loads weights trained by scripts/bb-selfplay/train.py and runs them in plain
 * JS (a few hundred thousand multiply-adds per card choice, well under a
 * millisecond).
 *
 * The model looks at a situation right after a card is chosen (see
 * features.js) and predicts the chances of taking 0, 1, 2, ... more tricks.
 * The bot tries each legal card and plays the one with the best expected
 * round score.
 */

import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { encodeSituation, NUM_FEATURES, FEATURE_SCALE, NUM_OUTCOMES, NN_PLAYERS } from "./features.js";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MODEL_PATH = join(here, "bb-play-model.json");

/** Parse a model JSON ({ layers: [{ in, out, W: [...], b: [...] }] }) */
export function loadModel(path = DEFAULT_MODEL_PATH) {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (raw.features !== NUM_FEATURES) {
    console.warn(`bb model ${path}: built for ${raw.features} features, expected ${NUM_FEATURES}; ignoring`);
    return null;
  }
  const layers = raw.layers.map(l => ({
    in: l.in, out: l.out,
    W: Float32Array.from(l.W), // row-major [out][in]
    b: Float32Array.from(l.b),
  }));
  // First layer stored input-major too: most inputs are 0, so we only add up
  // the columns for the inputs that are set.
  const L0 = layers[0];
  L0.WT = new Float32Array(L0.in * L0.out);
  for (let o = 0; o < L0.out; o++) for (let i = 0; i < L0.in; i++) L0.WT[i * L0.out + o] = L0.W[o * L0.in + i];
  return { version: raw.version, layers };
}

/** Outcome probabilities for one encoded situation */
export function predict(model, feats) {
  const L = model.layers;
  const L0 = L[0];
  let x = Float32Array.from(L0.b);
  for (let i = 0; i < NUM_FEATURES; i++) {
    const f = feats[i];
    if (f === 0) continue;
    const v = f / FEATURE_SCALE[i];
    const base = i * L0.out;
    for (let o = 0; o < L0.out; o++) x[o] += v * L0.WT[base + o];
  }
  for (let o = 0; o < x.length; o++) if (x[o] < 0) x[o] = 0;
  for (let li = 1; li < L.length; li++) {
    const { in: nin, out: nout, W, b } = L[li];
    const y = new Float32Array(nout);
    for (let o = 0; o < nout; o++) {
      let s = b[o];
      const row = o * nin;
      for (let i = 0; i < nin; i++) s += W[row + i] * x[i];
      y[o] = li < L.length - 1 ? (s > 0 ? s : 0) : s;
    }
    x = y;
  }
  // softmax
  let m = -Infinity;
  for (let i = 0; i < x.length; i++) if (x[i] > m) m = x[i];
  let sum = 0;
  for (let i = 0; i < x.length; i++) { x[i] = Math.exp(x[i] - m); sum += x[i]; }
  for (let i = 0; i < x.length; i++) x[i] /= sum;
  return x;
}

/** Expected round score if the remaining-tricks distribution is `probs` */
export function expectedScore(probs, bid, wonSoFar) {
  let e = 0;
  for (let k = 0; k < NUM_OUTCOMES; k++) {
    const t = wonSoFar + k;
    e += probs[k] * (t === bid ? 10 + t : t);
  }
  return e;
}

/**
 * Pick a card with the model. Returns null when the model can't be used
 * (no model loaded, not a 4-player table, missing table info), so the caller
 * can fall back to another strategy.
 *
 * ctx: { myId, seatOrder, allBids, allTricksWon, handSizes, knownVoids,
 *        cardsPerPlayer, playedThisRound }
 */
export function chooseCardWithModel(model, hand, currentTrick, trump, ctx) {
  if (!model || !ctx?.myId || !Array.isArray(ctx.seatOrder)) return null;
  if (ctx.seatOrder.length !== NN_PLAYERS) return null;
  if (!ctx.allBids || Object.keys(ctx.allBids).length !== NN_PLAYERS) return null;

  const lead = currentTrick[0]?.card.suit;
  const follow = lead ? hand.filter(c => c.suit === lead) : [];
  const legal = follow.length ? follow : hand;
  if (legal.length === 1) return legal[0];

  // Cards from earlier tricks = everything played this round minus this trick
  const inTrick = new Set(currentTrick.map(p => p.card.suit + "|" + p.card.rank));
  const gone = [];
  const seen = new Set();
  for (const c of ctx.playedThisRound || []) {
    const k = c.suit + "|" + c.rank;
    if (inTrick.has(k) || seen.has(k)) continue;
    seen.add(k); gone.push(c);
  }

  const me = ctx.myId;
  const bid = ctx.allBids[me] ?? 0;
  const wonSoFar = ctx.allTricksWon?.[me] ?? 0;
  const feats = new Int8Array(NUM_FEATURES);
  let best = null, bestScore = -Infinity;
  for (const card of legal) {
    const rest = hand.filter(c => c !== card);
    encodeSituation({
      hand: rest,
      trick: [...currentTrick, { playerId: me, card }],
      gone,
      trump,
      me,
      seatOrder: ctx.seatOrder,
      bids: ctx.allBids,
      won: ctx.allTricksWon || {},
      handSizes: { ...ctx.handSizes, [me]: rest.length },
      voids: ctx.knownVoids || {},
      cardsPerPlayer: ctx.cardsPerPlayer || hand.length,
    }, feats);
    const score = expectedScore(predict(model, feats), bid, wonSoFar);
    if (score > bestScore) { bestScore = score; best = card; }
  }
  return best;
}
