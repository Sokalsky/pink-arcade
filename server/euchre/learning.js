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
import { effectiveSuit, isRightBower, isLeftBower } from './engine.js';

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

export function bucketKey(f) {
  return [f.trumpCount, f.bowers, f.offAces, f.seatRel, f.round, f.dealerTeam].join('|');
}

/** In-memory aggregate cache with write-through persistence. */
export function createLearning(store) {
  const cache = new Map(); // key -> {trials, made, marches, euchres, points}
  let loaded = false;

  async function load() {
    try {
      const rows = await store.loadEuchreBidStats();
      for (const r of rows) {
        cache.set(r.bucket, {
          trials: Number(r.trials), made: Number(r.made),
          marches: Number(r.marches), euchres: Number(r.euchres),
          points: Number(r.points),
        });
      }
      loaded = true;
      console.log('[euchre-ai] loaded ' + cache.size + ' learned bid buckets');
    } catch (e) {
      console.warn('[euchre-ai] no learned data yet:', e.message);
    }
  }

  function get(features) {
    return cache.get(bucketKey(features)) || null;
  }

  /** Record a finished hand for the maker's bid context. */
  function record(features, result, points, persist = true) {
    const key = bucketKey(features);
    const s = cache.get(key) || { trials: 0, made: 0, marches: 0, euchres: 0, points: 0 };
    s.trials += 1;
    if (result !== 'euchred') s.made += 1;
    if (result === 'march' || result === 'alone_march') s.marches += 1;
    if (result === 'euchred') s.euchres += 1;
    s.points += result === 'euchred' ? -points : points;
    cache.set(key, s);
    if (persist) {
      store.saveEuchreBidStat(key, s).catch(() => {});
    }
    return s;
  }

  /** Bulk-persist the whole cache (used after simulation batches). */
  async function flush() {
    for (const [key, s] of cache) {
      await store.saveEuchreBidStat(key, s);
    }
  }

  /**
   * Learned expected value (maker team points per hand) for a bid context.
   * Returns null when there isn't enough data to trust.
   */
  function expectedValue(features, minTrials = 25) {
    const s = get(features);
    if (!s || s.trials < minTrials) return null;
    return s.points / s.trials;
  }

  return { load, get, record, flush, expectedValue, cache, isLoaded: () => loaded };
}
