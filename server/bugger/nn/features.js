/**
 * Bugger Bridge — turning what a player can see into numbers for the model.
 *
 * Shared by the self-play data generator (scripts/bb-selfplay) and the live
 * bot, so training and play always describe a situation the same way.
 *
 * A "situation" is described right AFTER the player has picked a card (it's
 * already added to the trick). The model predicts how many more tricks that
 * player will take from there, so a bot can try each legal card and compare.
 *
 * Only public information plus the player's own hand is used:
 *   - their remaining hand, cards gone in earlier tricks, the trick so far
 *   - who is winning the trick, who still has to play
 *   - every player's bid, tricks won, cards left, and suits they've shown out of
 *
 * Suits are reordered so trump is always the first suit, which lets the model
 * learn "trump" once instead of separately for each suit.
 *
 * Every feature is stored as a small integer (fits in an Int8); FEATURE_SCALE
 * turns it into the number the model actually sees.
 */

export const NN_PLAYERS = 4;

const SUITS = ["Hearts", "Diamonds", "Clubs", "Spades"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const RV = Object.fromEntries(RANKS.map((r, i) => [r, i]));

// Layout
const OFF_HAND = 0;          // 52  my hand after playing
const OFF_GONE = 52;         // 52  cards played in earlier tricks
const OFF_TRICK = 104;       // 52  cards in the current trick (incl. mine)
const OFF_TPOS = 156;        // 4   cards in trick after mine (1..4), one-hot
const OFF_TWIN = 160;        // 4   relative seat currently winning the trick
const OFF_TTRUMP = 164;      // 1   trick contains trump
const OFF_PLAYER = 165;      // 4 x 7 per relative seat (0 = me)
const PER_PLAYER = 7;        //     bid, won, need, made, over, cards left, played in trick
const OFF_VOID = 193;        // 3 x 4 opponents' known voids by suit slot
const OFF_GAME = 205;        // has trump, cards per player, tricks left after this one
export const NUM_FEATURES = 208;

// Divide each raw feature by this
export const FEATURE_SCALE = new Float32Array(NUM_FEATURES).fill(1);
for (let r = 0; r < NN_PLAYERS; r++) {
  const o = OFF_PLAYER + r * PER_PLAYER;
  FEATURE_SCALE[o] = 13; FEATURE_SCALE[o + 1] = 13; FEATURE_SCALE[o + 2] = 13; FEATURE_SCALE[o + 5] = 13;
}
FEATURE_SCALE[OFF_GAME + 1] = 13;
FEATURE_SCALE[OFF_GAME + 2] = 13;

function suitOrder(trump) {
  if (!SUITS.includes(trump)) return SUITS;
  return [trump, ...SUITS.filter(s => s !== trump)];
}

function beats(a, b, lead, trump) {
  if (a.suit === b.suit) return RV[a.rank] > RV[b.rank];
  if (a.suit === trump) return true;
  if (b.suit === trump) return false;
  return false; // a off-suit, can't beat
}

/**
 * @param {Object} s
 *   hand        my cards AFTER removing the card I'm playing
 *   trick       [{playerId, card}] current trick INCLUDING my card (last)
 *   gone        cards from earlier tricks this round
 *   trump       trump suit name (or "No Trump")
 *   me          my player id
 *   seatOrder   player ids in seating order (4)
 *   bids, won   { id: number }
 *   handSizes   { id: cards in hand now } (mine = after playing)
 *   voids       { id: { suit: true } }
 *   cardsPerPlayer
 * @param {Int8Array} out  (NUM_FEATURES), written in place
 */
export function encodeSituation(s, out = new Int8Array(NUM_FEATURES)) {
  out.fill(0);
  const order = suitOrder(s.trump);
  const slot = {};
  order.forEach((suit, i) => { slot[suit] = i; });
  const idx = (c) => slot[c.suit] * 13 + RV[c.rank];

  for (const c of s.hand) out[OFF_HAND + idx(c)] = 1;
  for (const c of s.gone) out[OFF_GONE + idx(c)] = 1;
  for (const p of s.trick) out[OFF_TRICK + idx(p.card)] = 1;

  const n = s.seatOrder.length;
  const myPos = s.seatOrder.indexOf(s.me);
  const rel = (id) => (s.seatOrder.indexOf(id) - myPos + n) % n;

  // Trick state
  out[OFF_TPOS + Math.min(3, s.trick.length - 1)] = 1;
  const lead = s.trick[0].card.suit;
  let w = s.trick[0];
  for (const p of s.trick) if (beats(p.card, w.card, lead, s.trump)) w = p;
  out[OFF_TWIN + rel(w.playerId)] = 1;
  if (s.trick.some(p => p.card.suit === s.trump)) out[OFF_TTRUMP] = 1;

  // Players
  const inTrick = new Set(s.trick.map(p => p.playerId));
  for (const id of s.seatOrder) {
    const r = rel(id);
    const o = OFF_PLAYER + r * PER_PLAYER;
    const bid = s.bids[id] ?? 0, won = s.won[id] ?? 0;
    out[o] = bid;
    out[o + 1] = won;
    out[o + 2] = Math.max(-13, Math.min(13, bid - won));
    out[o + 3] = bid === won ? 1 : 0;
    out[o + 4] = won > bid ? 1 : 0;
    out[o + 5] = s.handSizes[id] ?? 0;
    out[o + 6] = inTrick.has(id) ? 1 : 0;
    if (r > 0) {
      const v = s.voids?.[id];
      if (v) for (const suit of order) if (v[suit]) out[OFF_VOID + (r - 1) * 4 + slot[suit]] = 1;
    }
  }

  // Game
  out[OFF_GAME] = SUITS.includes(s.trump) ? 1 : 0;
  out[OFF_GAME + 1] = s.cardsPerPlayer;
  out[OFF_GAME + 2] = s.hand.length; // tricks still to come after this one
  return out;
}

/** Max tricks the model can predict (0..13) */
export const NUM_OUTCOMES = 14;
