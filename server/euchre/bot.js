/**
 * Heuristic Euchre bot. Given a redacted view of the game (same shape a human
 * client sees — no peeking at other hands), returns an action.
 */
import {
  effectiveSuit, trickValue, isRightBower, isLeftBower, legalPlays,
  SUITS, SAME_COLOR, teamOf,
} from './engine.js';
import { playContext, discardContext } from './learning.js';

const BOT_NAMES = ['Rosie', 'Petal', 'Blossom', 'Coral', 'Fuchsia', 'Magenta'];

/** Value of a single card if `trump` were trump. */
function cardStrength(card, trump) {
  if (isRightBower(card, trump)) return 50;
  if (isLeftBower(card, trump)) return 45;
  if (card.suit === trump) {
    return { A: 32, K: 28, Q: 24, '10': 20, '9': 18 }[card.rank];
  }
  if (card.rank === 'A') return 14;
  if (card.rank === 'K') return 6;
  return 0;
}

/**
 * Score a 5-card hand for a candidate trump suit. Roughly: >=85 is a call,
 * >=130 with both bowers in reach is a loner candidate.
 */
function handScore(hand, trump) {
  let score = 0;
  let trumpCount = 0;
  const suitsHeld = new Set();
  for (const c of hand) {
    score += cardStrength(c, trump);
    if (effectiveSuit(c, trump) === trump) trumpCount += 1;
    suitsHeld.add(effectiveSuit(c, trump));
  }
  // Voids are worth something when you hold trump to use them.
  if (trumpCount >= 2) score += (4 - suitsHeld.size) * 8;
  if (trumpCount >= 3) score += 10;
  return score;
}

const CALL_THRESHOLD = 85;
const ALONE_THRESHOLD = 145;

/**
 * Difficulty profiles:
 *  - easy:   timid thresholds + occasional mistakes — beatable on purpose
 *  - medium: the original heuristic
 *  - hard:   consults the learned bid-outcome table (simulations + real games)
 *            and calls when observed expected value is positive; falls back to
 *            the heuristic where data is thin.
 */
const DIFFICULTY = {
  easy: { callShift: +30, aloneShift: +40, blunderRate: 0.12 },
  medium: { callShift: 0, aloneShift: 0, blunderRate: 0 },
  hard: { callShift: 0, aloneShift: 0, blunderRate: 0 },
};

/** Decide a bid-phase action from a redacted view. */
function chooseBid(view, seat, opts = {}) {
  const difficulty = DIFFICULTY[opts.difficulty] || DIFFICULTY.medium;
  const learning = opts.difficulty === 'hard' ? opts.learning : null;
  const hand = view.hand;
  const dealer = view.dealer;
  const myTeamGetsUpcard = teamOf(dealer) === teamOf(seat);
  const callAt = CALL_THRESHOLD + difficulty.callShift;
  const aloneAt = ALONE_THRESHOLD + difficulty.aloneShift;
  const blunder = difficulty.blunderRate > 0 && Math.random() < difficulty.blunderRate;

  const learnedCall = (trump, round) => {
    if (!learning || !opts.features) return null;
    const ev = learning.expectedValue(opts.features(hand, trump, seat, dealer, round));
    return ev; // maker-team points per hand observed for this context
  };

  if (view.phase === 'bid1') {
    const trump = view.upcard.suit;
    let score = handScore(hand, trump);
    const up = cardStrength(view.upcard, trump);
    score += myTeamGetsUpcard ? up * 0.7 : -up * 0.5;
    const verb = seat === dealer ? 'pick_up' : 'order_up';

    const ev = learnedCall(trump, 1);
    const aloneEv = learning && opts.features
      ? learning.expectedValue(opts.features(hand, trump, seat, dealer, 1), 25, true) : null;
    if (ev !== null) {
      // Two-sided gate: history must clearly say "profitable" to call, and a
      // clearly bad context passes even when the heuristic is tempted.
      if (aloneEv !== null && aloneEv >= 1.9 && aloneEv > ev) return { type: verb, alone: true };
      if (ev >= 1.7 && score >= ALONE_THRESHOLD - 15) return { type: verb, alone: true };
      if (ev >= 0.45 && score >= CALL_THRESHOLD - 20) return { type: verb, alone: false };
      if (ev <= 0.1) return { type: 'pass' };
      // murky middle: fall through to the heuristic thresholds below
    }
    if (blunder) return { type: 'pass' };
    if (score >= aloneAt) return { type: verb, alone: true };
    if (score >= callAt) return { type: verb, alone: false };
    return { type: 'pass' };
  }

  // bid2: evaluate every callable suit
  let best = null, bestScore = -Infinity, bestEv = null;
  for (const suit of SUITS) {
    if (suit === view.turnedDownSuit) continue;
    const s = handScore(hand, suit);
    const ev = learnedCall(suit, 2);
    // Hard bots rank suits by learned EV when known, heuristic otherwise.
    const rank = ev !== null ? ev * 100 + s * 0.01 : s;
    if (rank > bestScore) { bestScore = rank; best = suit; bestEv = ev; }
  }
  if (!best) best = SUITS.find((x) => x !== view.turnedDownSuit); // safety net
  const bestHeuristic = handScore(hand, best);
  if (seat === dealer) {
    // Stick the dealer: must call the best available suit.
    return { type: 'call_trump', suit: best, alone: bestHeuristic >= aloneAt };
  }
  if (bestEv !== null) {
    if (bestEv >= 1.7 && bestHeuristic >= ALONE_THRESHOLD - 15) return { type: 'call_trump', suit: best, alone: true };
    if (bestEv >= 0.45 && bestHeuristic >= CALL_THRESHOLD - 20) return { type: 'call_trump', suit: best, alone: false };
    if (bestEv <= 0.1) return { type: 'pass' };
    // murky middle: heuristic decides
    if (bestHeuristic >= aloneAt) return { type: 'call_trump', suit: best, alone: true };
    if (bestHeuristic >= callAt) return { type: 'call_trump', suit: best, alone: false };
    return { type: 'pass' };
  }
  if (blunder) return { type: 'pass' };
  if (bestHeuristic >= aloneAt) return { type: 'call_trump', suit: best, alone: true };
  if (bestHeuristic >= callAt) return { type: 'call_trump', suit: best, alone: false };
  return { type: 'pass' };
}

/** Dealer discard: dump the weakest non-trump card; try to create a void. */
function chooseDiscard(view) {
  const hand = view.hand;
  const trump = view.trump;
  const nonTrump = hand.filter((c) => effectiveSuit(c, trump) !== trump);
  const pool = nonTrump.length > 0 ? nonTrump : hand;
  // Prefer discarding from the suit with the fewest cards (make a void), then lowest rank.
  const suitCounts = {};
  for (const c of pool) {
    const s = effectiveSuit(c, trump);
    suitCounts[s] = (suitCounts[s] || 0) + 1;
  }
  const sorted = pool.slice().sort((a, b) => {
    const ca = suitCounts[effectiveSuit(a, trump)];
    const cb = suitCounts[effectiveSuit(b, trump)];
    if (a.rank === 'A' && b.rank !== 'A') return 1; // keep aces
    if (b.rank === 'A' && a.rank !== 'A') return -1;
    if (ca !== cb) return ca - cb;
    return cardStrength(a, trump) - cardStrength(b, trump);
  });
  return { type: 'discard', card: sorted[0].id };
}

/** Choose a card to play from the legal options in the view. */
function choosePlay(view, seat) {
  const trump = view.trump;
  const legalIds = new Set(view.myActions.map((a) => a.card));
  const legal = view.hand.filter((c) => legalIds.has(c.id));
  if (legal.length === 1) return { type: 'play_card', card: legal[0].id };

  const trick = view.trick;
  const byStrength = (a, b) => cardStrength(a, trump) - cardStrength(b, trump);
  const lowest = (cards) => cards.slice().sort(byStrength)[0];
  const highest = (cards) => cards.slice().sort(byStrength)[cards.length - 1];

  if (trick.length === 0) {
    // Leading.
    const amMakerTeam = teamOf(seat) === teamOf(view.maker);
    const trumps = legal.filter((c) => effectiveSuit(c, trump) === trump);
    const offAces = legal.filter((c) => c.rank === 'A' && effectiveSuit(c, trump) !== trump);
    if (amMakerTeam && trumps.length > 0) {
      const right = trumps.find((c) => isRightBower(c, trump));
      if (right) return { type: 'play_card', card: right.id };
      if (trumps.length >= 2) return { type: 'play_card', card: highest(trumps).id };
    }
    if (offAces.length > 0) return { type: 'play_card', card: offAces[0].id };
    const nonTrump = legal.filter((c) => effectiveSuit(c, trump) !== trump);
    if (nonTrump.length > 0) return { type: 'play_card', card: highest(nonTrump).id };
    return { type: 'play_card', card: highest(legal).id };
  }

  // Following.
  const ledSuit = effectiveSuit(trick[0].card, trump);
  let winningPlay = trick[0];
  let winVal = trickValue(trick[0].card, ledSuit, trump);
  for (const p of trick.slice(1)) {
    const v = trickValue(p.card, ledSuit, trump);
    if (v > winVal) { winVal = v; winningPlay = p; }
  }
  const partnerWinning = teamOf(winningPlay.seat) === teamOf(seat);
  const playersInTrick = view.alone ? 3 : 4;
  const lastToAct = trick.length === playersInTrick - 1;

  const winners = legal.filter((c) => trickValue(c, ledSuit, trump) > winVal);
  if (partnerWinning) {
    // Partner has it: only overtake if partner looks beatable and we're not last.
    if (lastToAct || winVal >= 200) return { type: 'play_card', card: lowest(legal).id };
    if (winVal >= 100 + 4) return { type: 'play_card', card: lowest(legal).id }; // K/A of led suit
    if (winners.length > 0) return { type: 'play_card', card: lowest(winners).id };
    return { type: 'play_card', card: lowest(legal).id };
  }
  // Opponent winning: win as cheaply as possible, else dump lowest.
  if (winners.length > 0) {
    if (lastToAct) return { type: 'play_card', card: lowest(winners).id };
    // Not last: take with something solid so we are harder to overtake.
    return { type: 'play_card', card: highest(winners).id };
  }
  return { type: 'play_card', card: lowest(legal).id };
}

/** Hard mode: let the learned play table override the heuristic when it has
 *  clearly better-scoring options for this exact context. */
function learnedPlay(view, seat, learning) {
  const heuristic = choosePlay(view, seat);
  if (!learning) return heuristic;
  const legalIds = new Set(view.myActions.map((a) => a.card));
  const legal = view.hand.filter((c) => legalIds.has(c.id));
  if (legal.length < 2) return heuristic;
  const g = { trick: view.trick, trump: view.trump, maker: view.maker, trickCount: view.trickCount };
  let best = null, bestVal = -Infinity, heuristicVal = null;
  for (const card of legal) {
    const v = learning.playValue(playContext(g, seat, card));
    if (v !== null && v > bestVal) { bestVal = v; best = card; }
    if (card.id === heuristic.card && v !== null) heuristicVal = v;
  }
  // Only override when the table knows both options and the gap is real.
  if (best && heuristicVal !== null && bestVal - heuristicVal > 0.12) {
    return { type: 'play_card', card: best.id };
  }
  return heuristic;
}

function learnedDiscard(view, learning) {
  const heuristic = chooseDiscard(view);
  if (!learning) return heuristic;
  let best = null, bestVal = -Infinity, heuristicVal = null;
  for (const card of view.hand) {
    const v = learning.discardValue(discardContext(view.hand, card, view.trump));
    if (v !== null && v > bestVal) { bestVal = v; best = card; }
    if (card.id === heuristic.card && v !== null) heuristicVal = v;
  }
  if (best && heuristicVal !== null && bestVal - heuristicVal > 0.12) {
    return { type: 'discard', card: best.id };
  }
  return heuristic;
}

/** Entry point: pick an action for `seat` given its redacted view.
 *  opts: { difficulty: 'easy'|'medium'|'hard', learning, features } */
function chooseAction(view, seat, opts = {}) {
  const hard = opts.difficulty === 'hard' ? opts.learning : null;
  switch (view.phase) {
    case 'bid1':
    case 'bid2': return chooseBid(view, seat, opts);
    case 'discard': return hard ? learnedDiscard(view, hard) : chooseDiscard(view);
    case 'play': {
      if (opts.difficulty === 'easy' && Math.random() < 0.18 && view.myActions.length > 1) {
        // Easy bots fumble: random legal card instead of the considered one.
        const a = view.myActions[Math.floor(Math.random() * view.myActions.length)];
        return { type: 'play_card', card: a.card };
      }
      return hard ? learnedPlay(view, seat, hard) : choosePlay(view, seat);
    }
    default: return null;
  }
}

export { chooseAction, chooseBid, chooseDiscard, choosePlay, handScore, BOT_NAMES };
