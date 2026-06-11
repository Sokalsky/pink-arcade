/**
 * Euchre bid learning — the same philosophy as Bugger Bridge's system:
 * log outcomes by decision context, then let the AI consult observed win
 * rates instead of static thresholds once enough data exists.
 *
 * The context bucket for a bid decision:
 *   trump count (incl. left bower) | bowers held | off-suit aces |
 *   seat relative to dealer | bid round | whether dealer is on your team
 * For every hand actually played out we record: did the maker score, was it
 * a march, were they euchred, net points for the maker's team.
 *
 * Buckets live in euchre_bid_stats and are updated by BOTH simulations and
 * real games, so the bots keep learning as people play.
 */
import { effectiveSuit, isRightBower, isLeftBower, trickValue, teamOf } from './engine.js';

export function handFeatures(hand, trump, seat, dealer, round) {
  let trumpCount = 0, bowers = 0, offAces = 0;
  for (const c of hand) {
    if (effectiveSuit(c, trump) === trump) {
      trumpCount += 1;
      if (isRightBower(c, trump) || isLeftBower(c, trump)) bowers += 1;
    } else if (c.rank === 'A') {
      offAces += 1;
    }
  }
  return {
    trumpCount,
    bowers,
    offAces: Math.min(offAces, 2),
    seatRel: (seat - dealer + 4) % 4,       // 1=eldest … 0=dealer
    round,
    dealerTeam: seat % 2 === dealer % 2 ? 1 : 0,
  };
}

export function bucketKey(f, alone = false) {
  return [f.trumpCount, f.bowers, f.offAces, f.seatRel, f.round, f.dealerTeam, alone ? 1 : 0].join('|');
}

/** Coarse card class for play-decision buckets. */
export function cardClass(card, trump) {
  if (isRightBower(card, trump) || isLeftBower(card, trump)) return 'BW';
  if (effectiveSuit(card, trump) === trump) {
    return card.rank === 'A' || card.rank === 'K' ? 'TH' : 'TL';
  }
  if (card.rank === 'A') return 'OA';
  if (card.rank === 'K' || card.rank === 'Q') return 'OH';
  return 'OL';
}

/** Context bucket for one card-play decision (computed BEFORE the play). */
export function playContext(g, seat, card) {
  const role = teamOf(seat) === teamOf(g.maker) ? 'M' : 'D';
  const phaseOfHand = g.trickCount <= 1 ? 0 : (g.trickCount <= 3 ? 1 : 2);
  const pos = g.trick.length; // 0 = leading
  let partnerWinning = 'x', canBeat = 'x';
  if (g.trick.length > 0) {
    const led = effectiveSuit(g.trick[0].card, g.trump);
    let win = g.trick[0], winVal = trickValue(g.trick[0].card, led, g.trump);
    for (const pl of g.trick.slice(1)) {
      const v = trickValue(pl.card, led, g.trump);
      if (v > winVal) { winVal = v; win = pl; }
    }
    partnerWinning = teamOf(win.seat) === teamOf(seat) ? '1' : '0';
    canBeat = trickValue(card, led, g.trump) > winVal ? '1' : '0';
  }
  return [role, phaseOfHand, pos, cardClass(card, g.trump), partnerWinning, canBeat].join('|');
}

/** Context bucket for the dealer's discard decision. */
export function discardContext(hand, card, trump) {
  const cls = cardClass(card, trump);
  const remaining = hand.filter((c) => c.id !== card.id);
  const suitsLeft = new Set(remaining.map((c) => effectiveSuit(c, trump)));
  const createsVoid = suitsLeft.size < new Set(hand.map((c) => effectiveSuit(c, trump))).size ? 1 : 0;
  return [cls, createsVoid].join('|');
}

/** In-memory aggregate caches with write-through persistence. */
export function createLearning(store) {
  const cache = new Map();   // bid: key -> {trials, made, marches, euchres, points}
  const plays = new Map();   // play: key -> {trials, trickWins, points}
  const discards = new Map(); // discard: key -> {trials, points}
  let loaded = false;

  async function load() {
    try {
      for (const r of await store.loadEuchreBidStats()) {
        cache.set(r.bucket, {
          trials: Number(r.trials), made: Number(r.made),
          marches: Number(r.marches), euchres: Number(r.euchres),
          points: Number(r.points),
        });
      }
      for (const r of await store.loadEuchrePlayStats()) {
        plays.set(r.bucket, { trials: Number(r.trials), trickWins: Number(r.trick_wins), points: Number(r.points) });
      }
      for (const r of await store.loadEuchreDiscardStats()) {
        discards.set(r.bucket, { trials: Number(r.trials), points: Number(r.points) });
      }
      loaded = true;
      console.log('[euchre-ai] loaded buckets — bids: ' + cache.size +
        ', plays: ' + plays.size + ', discards: ' + discards.size);
    } catch (e) {
      console.warn('[euchre-ai] no learned data yet:', e.message);
    }
  }

  /** Record a finished hand for the maker's bid context (alone tracked separately). */
  function record(features, result, points, persist = true, alone = false) {
    const key = bucketKey(features, alone);
    const s = cache.get(key) || { trials: 0, made: 0, marches: 0, euchres: 0, points: 0 };
    s.trials += 1;
    if (result !== 'euchred') s.made += 1;
    if (result === 'march' || result === 'alone_march') s.marches += 1;
    if (result === 'euchred') s.euchres += 1;
    s.points += result === 'euchred' ? -points : points;
    cache.set(key, s);
    if (persist) store.saveEuchreBidStat(key, s).catch(() => {});
    return s;
  }

  /** Record one card-play decision and its consequences. */
  function recordPlay(bucket, trickWin, teamPoints, persist = true) {
    const s = plays.get(bucket) || { trials: 0, trickWins: 0, points: 0 };
    s.trials += 1;
    if (trickWin) s.trickWins += 1;
    s.points += teamPoints;
    plays.set(bucket, s);
    if (persist) store.saveEuchrePlayStat(bucket, s).catch(() => {});
    return s;
  }

  /** Record the dealer's discard decision and the hand result for their team. */
  function recordDiscard(bucket, teamPoints, persist = true) {
    const s = discards.get(bucket) || { trials: 0, points: 0 };
    s.trials += 1;
    s.points += teamPoints;
    discards.set(bucket, s);
    if (persist) store.saveEuchreDiscardStat(bucket, s).catch(() => {});
    return s;
  }

  async function flush() {
    for (const [key, s] of cache) await store.saveEuchreBidStat(key, s);
    for (const [key, s] of plays) await store.saveEuchrePlayStat(key, s);
    for (const [key, s] of discards) await store.saveEuchreDiscardStat(key, s);
  }

  function expectedValue(features, minTrials = 25, alone = false) {
    const s = cache.get(bucketKey(features, alone));
    if (!s || s.trials < minTrials) return null;
    return s.points / s.trials;
  }

  /** Learned value of a play context: hand points with a trick-win tiebreak. */
  function playValue(bucket, minTrials = 40) {
    const s = plays.get(bucket);
    if (!s || s.trials < minTrials) return null;
    return s.points / s.trials + 0.15 * (s.trickWins / s.trials);
  }

  function discardValue(bucket, minTrials = 40) {
    const s = discards.get(bucket);
    if (!s || s.trials < minTrials) return null;
    return s.points / s.trials;
  }

  return {
    load, record, recordPlay, recordDiscard, flush,
    expectedValue, playValue, discardValue,
    cache, plays, discards, isLoaded: () => loaded,
  };
}
