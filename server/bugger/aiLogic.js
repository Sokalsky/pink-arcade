// AI Logic for Bugger Bridge
// Handles AI bidding and card play decisions

const RANK_VALUES = { A: 13, K: 12, Q: 11, J: 10, "10": 9, "9": 8, "8": 7, "7": 6, "6": 5, "5": 4, "4": 3, "3": 2, "2": 1 };

/**
 * Calculate a reasonable bid for an AI player
 * @param {Array} hand - The AI's hand
 * @param {number} roundCards - Number of cards in this round
 * @param {string} trump - The trump suit for this round
 * @param {Object} existingBids - Bids already made by other players
 * @param {number} playerCount - Total number of players
 * @param {boolean} isLastBidder - Whether this AI is the last to bid (dealer)
 * @returns {number} The bid amount
 */
export function heuristicBid(hand, roundCards, trump, existingBids, playerCount, isLastBidder = false, learningData = null) {
  let highCardCount = 0;
  let trumpCount = 0;
  let totalValue = 0;
  let trumpHighCount = 0;
  let voidSuits = new Set(["Hearts", "Diamonds", "Clubs", "Spades"]);

  for (const card of hand) {
    const value = RANK_VALUES[card.rank] || 0;
    totalValue += value;
    voidSuits.delete(card.suit);

    if (value >= 10) { // A, K, Q, J, 10
      highCardCount++;
    }

    if (card.suit === trump) {
      trumpCount++;
      if (value >= 10) {
        trumpHighCount++;
      }
    }
  }

  // Start from the statistical baseline: each player wins roundCards/playerCount on average
  const baseline = roundCards / playerCount;
  const nonTrumpHighCards = highCardCount - trumpHighCount;

  // Calculate how much better/worse this hand is vs average
  // With 4 players, an off-suit Ace wins ~65%, King ~40%, Queen ~20%
  // Trump cards are more reliable
  let trickBonus = 0;
  for (const card of hand) {
    const v = RANK_VALUES[card.rank] || 0;
    const isTrump = card.suit === trump && trump !== "No Trump";
    if (v === 13) trickBonus += isTrump ? 1.0 : 0.6;       // Ace (trump Ace is guaranteed)
    else if (v === 12) trickBonus += isTrump ? 0.7 : 0.35;  // King
    else if (v === 11) trickBonus += isTrump ? 0.5 : 0.15;  // Queen
    else if (v === 10) trickBonus += isTrump ? 0.35 : 0.05; // Jack
  }

  // ===== SUIT LENGTH ANALYSIS =====
  const suitCounts = { Hearts: 0, Diamonds: 0, Clubs: 0, Spades: 0 };
  for (const card of hand) suitCounts[card.suit]++;

  if (trump !== "No Trump") {
    // TRUMP LENGTH BONUS: having lots of trump means your low trump
    // will outlast everyone else. With 4 players and 13 cards each,
    // average trump per player is ~3.25. Having 6+ means you dominate.
    const expectedTrumpPerPlayer = roundCards / 4; // rough average
    const trumpExcess = trumpCount - expectedTrumpPerPlayer;

    if (trumpExcess > 0) {
      // Each excess trump beyond average is worth ~0.7 tricks
      // because after others run out, your low trump are winners
      trickBonus += trumpExcess * 0.7;
    }

    // Low trump for trumping voids (original logic, reduced since length bonus covers some)
    const lowTrump = trumpCount - trumpHighCount;
    trickBonus += Math.min(lowTrump, voidSuits.size) * 0.3;

    // LONG NON-TRUMP SUIT PENALTY: having 5+ of a non-trump suit means
    // opponents will likely run out and trump your low cards in that suit.
    // High cards in long off-suits are LESS reliable.
    for (const [suit, count] of Object.entries(suitCounts)) {
      if (suit === trump) continue;
      if (count >= 5) {
        // Reduce the bonus for high cards in this suit — they're less likely to win
        // because opponents run out fast and can trump them
        const excessLength = count - 4;
        trickBonus -= excessLength * 0.2;
      }
    }
  } else {
    // NO TRUMP: long suits are powerful for the LEADER — you can run them
    // But if you're not leading, long low suits are good for LOSING
    for (const [suit, count] of Object.entries(suitCounts)) {
      if (count >= 5) {
        // Count how many high cards we have in this long suit
        const highInSuit = hand.filter(c => c.suit === suit && RANK_VALUES[c.rank] >= 10).length;
        if (highInSuit >= 2) {
          // Long suit with high cards — we can run this suit and win several tricks
          trickBonus += (count - 4) * 0.5;
        } else {
          // Long suit with low cards — good for losing, reduce our expected tricks
          trickBonus -= (count - 4) * 0.15;
        }
      }
    }
  }

  // Combine: baseline adjusted by hand quality
  const expectedBonus = baseline * 0.35;
  let estimatedTricks = baseline + (trickBonus - expectedBonus);

  // Small adjustment for overall hand strength
  const avgValue = totalValue / hand.length;
  if (avgValue > 9) estimatedTricks += 0.3;
  else if (avgValue < 4.5) estimatedTricks -= 0.3;

  // ===== SMALL ROUND OVERRIDE (1-3 cards) =====
  if (roundCards <= 3) {
    const bidPosition = Object.keys(existingBids).length; // 0 = first bidder = leader
    const isLeading = bidPosition === 0;

    if (roundCards === 1) {
      // ===== 1-CARD ROUND: position + card aware bidding =====
      const card = hand[0];
      const v = RANK_VALUES[card.rank] || 0;
      const isTrump = card.suit === trump && trump !== "No Trump";
      const someoneAlreadyBidOne = Object.values(existingBids).some(b => b >= 1);

      if (trump === "No Trump") {
        // NO TRUMP 1-CARD: leader bids 1, everyone else bids 0
        estimatedTricks = isLeading ? 1 : 0;
      } else {
        // TRUMP 1-CARD ROUND
        if (isLeading) {
          if (isTrump) {
            // Leading with trump — very strong, bid 1
            estimatedTricks = 1;
          } else if (v >= 12) {
            // Leading with Ace/King off-suit — decent chance (~40-50% nobody has trump)
            estimatedTricks = 1;
          } else {
            // Leading with low off-suit — risky, someone likely has trump
            estimatedTricks = 0;
          }
        } else if (isTrump) {
          // Not leading, but holding trump
          if (v === 13) {
            // Ace of trump — guaranteed winner, always bid 1
            estimatedTricks = 1;
          } else if (!someoneAlreadyBidOne) {
            // Nobody bid 1 yet — we're likely the strongest hand, bid 1
            estimatedTricks = 1;
          } else if (v >= 9) {
            // Someone already bid 1, but we have high trump (9+) — still bid 1
            // We'll likely beat their non-trump lead or their lower trump
            estimatedTricks = 1;
          } else {
            // Someone already bid 1 and we have low trump (2-8)
            // They might have higher trump or a strong lead — back off
            estimatedTricks = 0;
          }
        } else {
          // Not leading, not trump — very weak, bid 0
          estimatedTricks = 0;
        }
      }
    } else {
      // 2-3 card rounds: use probability-based approach
      let totalWinProb = 0;
      for (const card of hand) {
        const v = RANK_VALUES[card.rank] || 0;
        const isTrump = card.suit === trump && trump !== "No Trump";

        if (trump === "No Trump") {
          if (isLeading) {
            const baseWin = 0.25;
            const rankBonus = v / 13 * 0.55;
            totalWinProb += Math.min(1, baseWin + rankBonus);
          } else {
            totalWinProb += v / 13 * 0.25;
          }
        } else {
          if (isTrump) {
            if (v === 13) {
              // Ace of trump is a guaranteed winner in any position
              totalWinProb += 1.0;
            } else {
              const trumpRankFraction = v / 13;
              totalWinProb += isLeading ? (0.6 + trumpRankFraction * 0.35) : (0.4 + trumpRankFraction * 0.4);
            }
          } else {
            if (isLeading) {
              totalWinProb += 0.15 + v / 13 * 0.3;
            } else {
              totalWinProb += v / 13 * 0.1;
            }
          }
        }
      }
      estimatedTricks = totalWinProb;
    }
  }

  // Round and clamp — but preserve raw fractional estimate for bugger rule tiebreaking
  const rawEstimate = estimatedTricks;
  estimatedTricks = Math.round(estimatedTricks);
  estimatedTricks = Math.max(0, Math.min(roundCards, estimatedTricks));

  // ===== BLEND WITH LEARNING DATA =====
  if (learningData && learningData.sampleSize >= 3) {
    const learnedBid = learningData.suggestedBid;
    const confidence = learningData.confidence;
    const samples = learningData.sampleSize;

    // More data = more trust in the learned bid
    // 3-10 samples: 25% learned, 75% heuristic
    // 10-30 samples: 50/50
    // 30+ samples: 70% learned, 30% heuristic
    let learnWeight;
    if (samples >= 30) {
      learnWeight = 0.7;
    } else if (samples >= 10) {
      learnWeight = 0.5;
    } else {
      learnWeight = 0.25;
    }

    // Scale weight by confidence (how often similar hands actually met their bid)
    learnWeight *= Math.max(0.3, confidence);

    estimatedTricks = Math.round(estimatedTricks * (1 - learnWeight) + learnedBid * learnWeight);
    estimatedTricks = Math.max(0, Math.min(roundCards, estimatedTricks));
  }

  // ===== UNCLAIMED TRICKS AWARENESS =====
  // If previous bidders bid low, there are "unclaimed" tricks that have to go somewhere.
  // Later bidders should nudge upward if the total is suspiciously low.
  // Skip for 1-card rounds — those are deterministic and shouldn't be nudged.
  const bidsSoFar = Object.values(existingBids).reduce((sum, bid) => sum + bid, 0);
  const biddersRemaining = playerCount - Object.keys(existingBids).length;
  if (roundCards > 1 && biddersRemaining > 0 && biddersRemaining <= 2) {
    const expectedRemainingBids = (roundCards - bidsSoFar) / biddersRemaining;
    if (estimatedTricks < expectedRemainingBids - 0.5) {
      estimatedTricks = Math.round((estimatedTricks + expectedRemainingBids) / 2);
      estimatedTricks = Math.max(0, Math.min(roundCards, estimatedTricks));
    }
  }

  // ===== UNDERBID PREFERENCE =====
  // It's slightly better to underbid than overbid:
  // - Underbid: you get more points (extra tricks) AND you can try to steal
  //   tricks from opponents to mess up their bids
  // - Overbid: you get fewer points AND can't do anything about it
  // So when uncertain (fractional estimate), round DOWN slightly
  // Randomness: 0 or +1 only (never -1), but with underbid bias
  // Only apply randomness when there's genuine uncertainty.
  // Don't randomize when the estimate is based on near-certain cards
  // (e.g. Ace of trump in a 1-card round = guaranteed winner)
  let finalBid = estimatedTricks;

  // Apply randomness for uncertainty — but not for 1-card rounds (deterministic)
  // or when the outcome is near-certain in small rounds
  const skipRandomness = roundCards === 1 || (roundCards <= 3 && estimatedTricks / Math.max(roundCards, 1) > 0.85);

  // ONLY the last bidder is restricted from making total = roundCards
  if (isLastBidder) {
    if (bidsSoFar + finalBid === roundCards) {
      // Try nearby bids — prefer underbidding when forced to adjust
      const candidates = [];
      for (let b = 0; b <= roundCards; b++) {
        if (bidsSoFar + b !== roundCards) {
          candidates.push(b);
        }
      }
      // Sort by closeness to the RAW fractional estimate (not the rounded one)
      // so that e.g. rawEstimate=1.25 correctly picks 2 over 0 (distance 0.75 vs 1.25)
      candidates.sort((a, b) => {
        const distA = Math.abs(a - rawEstimate);
        const distB = Math.abs(b - rawEstimate);
        if (distA !== distB) return distA - distB;
        return a - b; // prefer lower bid on true tie
      });
      finalBid = candidates[0] ?? 0;
    }
  }

  return Math.max(0, Math.min(roundCards, finalBid));
}

// ===== BID SEARCH (Monte Carlo) =====
// The hand-written estimate above is a rough guess and in simulation it misses
// a lot (bots fall short of their bid far more often than they overshoot).
// Instead of hand-tuning more weights, test candidate bids directly: deal the
// unseen cards to the other seats at random, let everyone bid and play the
// round out with the normal bot logic, and count how often each candidate bid
// is hit exactly. Pick the bid with the best expected round score.

const SUITS = ["Hearts", "Diamonds", "Clubs", "Spades"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];

function shuffleInPlace(a, rng) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

function trickWinnerIndex(trick, trump) {
  let w = 0;
  for (let i = 1; i < trick.length; i++) {
    const c = trick[i].card, wc = trick[w].card;
    if (c.suit === wc.suit && RANK_VALUES[c.rank] > RANK_VALUES[wc.rank]) w = i;
    else if (c.suit === trump && wc.suit !== trump) w = i;
  }
  return w;
}

/**
 * Play one round out. seats are in bidding order (seat 0 leads trick 1).
 * Returns tricks won per seat.
 */
function playOutRound(hands, bids, trump, roundCards) {
  const n = hands.length;
  const ids = hands.map((_, i) => "s" + i);
  const allBids = {}; ids.forEach((id, i) => { allBids[id] = bids[i]; });
  const won = {}; ids.forEach(id => { won[id] = 0; });
  const played = [];
  let leader = 0;
  for (let t = 0; t < roundCards; t++) {
    const trick = [];
    for (let k = 0; k < n; k++) {
      const s = (leader + k) % n;
      const hand = hands[s];
      const ctx = { allBids, allTricksWon: won, playedThisRound: played, playerCount: n, cardsPerPlayer: roundCards };
      let card = selectAICard(hand, trick, trump, bids[s], won[ids[s]], null, ctx);
      let idx = hand.indexOf(card);
      if (idx < 0) idx = hand.findIndex(c => c.suit === card.suit && c.rank === card.rank);
      hand.splice(idx, 1);
      trick.push({ playerId: ids[s], card });
      played.push(card);
    }
    leader = (leader + trickWinnerIndex(trick, trump)) % n;
    won[ids[leader]]++;
  }
  return ids.map(id => won[id]);
}

// ===== READING OTHER PLAYERS' BIDS =====
// A bid says something about the hand behind it: someone who bid 5 rarely
// holds junk. When the searches guess the other players' hands, they guess a
// few times more deals than they need and keep the ones that best fit what
// each player actually bid.
//
// "Fit" compares a player's real bid to what the standard estimate would bid
// with the guessed hand, allowing for that player's habit: `bias` (how far
// above/below the estimate they usually bid) and `sd` (how consistent they
// are). Habits are learned per person from their past games (aiLearning.js
// getBidHabit); anyone we know nothing about gets DEFAULT_HABIT.

export const DEFAULT_HABIT = { bias: 0, sd: 1.4 };

/** True when at least one player at the table has a habit learned from real rounds */
function hasLearnedHabits(models) {
  return !!models && Object.values(models).some(m => m && m.rounds > 0);
}

function habitFor(models, pid) {
  const m = models?.[pid];
  if (!m || !(m.sd > 0)) return DEFAULT_HABIT;
  return m;
}

/**
 * How well does `bids` fit the guessed original hands? (relative weight)
 * origHands: { pid: [cards dealt at start of round] }, bidOrder: ids in bid order
 */
function bidFitWeight(origHands, bidOrder, bids, trump, roundCards, models) {
  let logW = 0;
  const before = {};
  for (let i = 0; i < bidOrder.length; i++) {
    const pid = bidOrder[i];
    const bid = bids[pid];
    if (bid === undefined) break;
    const hand = origHands[pid];
    if (hand) {
      const h = habitFor(models, pid);
      const est = heuristicBid(hand, roundCards, trump, { ...before }, bidOrder.length, i === bidOrder.length - 1, null);
      const z = (bid - est - h.bias) / h.sd;
      logW -= 0.5 * z * z;
    }
    before[pid] = bid;
  }
  return logW;
}

/** Keep `k` of the candidate deals, favouring those that fit the bids. */
function resampleByFit(deals, logWs, k, rng) {
  const max = Math.max(...logWs);
  const ws = logWs.map(l => Math.exp(l - max));
  const total = ws.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return deals.slice(0, k);
  const out = [];
  const step = total / k;
  let u = rng() * step, acc = 0, j = 0;
  for (let i = 0; i < k; i++) {
    const target = u + i * step;
    while (acc + ws[j] < target && j < ws.length - 1) { acc += ws[j]; j++; }
    out.push(deals[j]);
  }
  return out;
}

/**
 * @param {Object} opts { budget: approx. card plays to simulate, rng }
 */
export function searchBid(hand, roundCards, trump, existingBids, playerCount, isLastBidder, centerBid, opts = {}) {
  const rng = opts.rng || Math.random;
  const myPos = Object.keys(existingBids).length;
  const priorBids = Object.values(existingBids);
  const bidsSoFar = priorBids.reduce((a, b) => a + b, 0);

  // Candidate bids: a window around the heuristic estimate, minus the hook bid
  const lo = Math.max(0, centerBid - 2), hi = Math.min(roundCards, centerBid + 2);
  const candidates = [];
  for (let b = lo; b <= hi; b++) {
    if (isLastBidder && bidsSoFar + b === roundCards) continue;
    candidates.push(b);
  }
  if (candidates.length <= 1) return candidates[0] ?? centerBid;

  const mine = new Set(hand.map(c => c.suit + "|" + c.rank));
  const unseen = [];
  for (const suit of SUITS) for (const rank of RANKS) {
    if (!mine.has(suit + "|" + rank)) unseen.push({ suit, rank });
  }

  // ~20k simulated card plays ≈ 100ms for a 13-card hand, ~15ms for 3 cards
  const budget = opts.budget ?? 20000;
  const perRollout = roundCards * playerCount;
  const samples = Math.max(16, Math.min(200, Math.floor(budget / (candidates.length * perRollout))));

  // Guess deals; if others have already bid, keep the deals that fit their bids
  const priorIds = Object.keys(existingBids);
  const makeDeal = () => {
    shuffleInPlace(unseen, rng);
    const dealt = [];
    let off = 0;
    for (let s = 0; s < playerCount; s++) {
      if (s === myPos) { dealt.push(hand); continue; }
      dealt.push(unseen.slice(off, off + roundCards));
      off += roundCards;
    }
    return dealt;
  };
  let deals;
  if (myPos > 0 && opts.readBids !== false && hasLearnedHabits(opts.playerModels)) {
    const pool = [], logWs = [];
    for (let i = 0; i < samples * 3; i++) {
      const d = makeDeal();
      const orig = {};
      priorIds.forEach((pid, s) => { orig[pid] = d[s]; });
      pool.push(d);
      logWs.push(bidFitWeight(orig, priorIds, existingBids, trump, roundCards, opts.playerModels));
    }
    deals = resampleByFit(pool, logWs, samples, rng);
  } else {
    deals = Array.from({ length: samples }, makeDeal);
  }

  const total = new Map(candidates.map(b => [b, 0]));
  for (let k = 0; k < samples; k++) {
    // Same deal for every candidate (common random numbers → fairer comparison)
    const dealt = deals[k];
    for (const b of candidates) {
      const bids = new Array(playerCount);
      const sofar = {};
      let sum = 0;
      for (let s = 0; s < playerCount; s++) {
        let bid;
        if (s < myPos) bid = priorBids[s];
        else if (s === myPos) bid = b;
        else bid = heuristicBid(dealt[s], roundCards, trump, sofar, playerCount, s === playerCount - 1, null);
        bids[s] = bid; sofar["s" + s] = bid; sum += bid;
      }
      const tricks = playOutRound(dealt.map(h => h.slice()), bids, trump, roundCards);
      const t = tricks[myPos];
      total.set(b, total.get(b) + (t === b ? 10 + t : t));
    }
  }

  let best = candidates[0], bestScore = -Infinity;
  for (const b of candidates) {
    // tiny tie-break toward the heuristic bid
    const sc = total.get(b) / samples - Math.abs(b - centerBid) * 1e-6;
    if (sc > bestScore) { bestScore = sc; best = b; }
  }
  return best;
}

/**
 * Bid for an AI player: heuristic estimate, then refined by simulation.
 * Pass opts.search = false to get the plain heuristic (fast).
 */
export function calculateAIBid(hand, roundCards, trump, existingBids, playerCount, isLastBidder = false, learningData = null, opts = {}) {
  const base = heuristicBid(hand, roundCards, trump, existingBids, playerCount, isLastBidder, learningData);
  if (opts.search === false) return base;
  try {
    return searchBid(hand, roundCards, trump, existingBids, playerCount, isLastBidder, base, opts);
  } catch (err) {
    console.error("searchBid failed, using heuristic bid:", err?.message);
    return base;
  }
}

/**
 * Select a card for the AI to play — with full strategic awareness.
 *
 * @param {Array} hand - The AI's hand
 * @param {Array} currentTrick - Cards already played in this trick
 * @param {string} trump - The trump suit
 * @param {number} bid - The AI's bid for this round
 * @param {number} tricksWon - How many tricks the AI has won so far
 * @param {Object|null} learningData - Learning data (unused currently, reserved)
 * @param {Object|null} gameContext - { allBids, allTricksWon, playedThisRound, playerCount, cardsPerPlayer }
 * @returns {Object} The card to play
 */
export function selectAICard(hand, currentTrick, trump, bid = 0, tricksWon = 0, learningData = null, gameContext = null) {
  if (hand.length === 0) return null;

  const leadSuit = currentTrick.length > 0 ? currentTrick[0].card.suit : null;
  const tricksNeeded = bid - tricksWon;
  const cardsLeft = hand.length;

  // ===== CARD TRACKING: figure out what's still out =====
  const played = gameContext?.playedThisRound || [];
  const cardTracker = buildCardTracker(hand, played, currentTrick, trump, {
    playerCount: gameContext?.playerCount, cardsPerPlayer: gameContext?.cardsPerPlayer,
  });

  // ===== OPPONENT AWARENESS =====
  const opponents = analyzeOpponents(gameContext, tricksWon, bid);

  // ===== OVER-BID STRATEGY =====
  // If we're over our bid, decide whether to keep losing (screw others) or switch to winning (maximize points)
  let wantToWin = tricksNeeded > 0;
  let metBid = tricksNeeded === 0;

  if (tricksNeeded < 0) {
    // We're over-bid. Check: are we the ONLY one with extra tricks?
    const totalBids = Object.values(gameContext?.allBids || {}).reduce((s, b) => s + b, 0);
    const totalTricksWon = Object.values(gameContext?.allTricksWon || {}).reduce((s, t) => s + t, 0);
    const cardsPerPlayer = gameContext?.cardsPerPlayer || 0;
    const extrasStillAvailable = totalTricksWon < cardsPerPlayer; // more tricks to play
    const othersOverBid = opponents.opponents.some(o => o.needed < 0 && o.pid !== undefined);

    if (!othersOverBid && extrasStillAvailable) {
      // We're the ONLY one over-bid and there are tricks left — keep trying to LOSE
      // to push extra tricks onto opponents and screw up their bids
      metBid = true; // pretend we've met our bid (duck everything)
      wantToWin = false;
    } else {
      // Others are also over, or we've already absorbed all extras
      // Switch to WINNING — maximize our points (tricks won) since we've
      // already lost the 10-point bonus. Try to cause others to go over too.
      wantToWin = true;
      metBid = false;
    }
  }

  // ===== TRICK PACING: should we be aggressive or conservative? =====
  const urgency = cardsLeft > 0 ? Math.max(0, tricksNeeded) / cardsLeft : 0;
  const isUrgent = urgency > 0.6;
  const canBeSelective = urgency > 0 && urgency <= 0.4;

  // --- LEADING ---
  if (!leadSuit) {
    return selectLead(hand, trump, wantToWin, metBid, isUrgent, canBeSelective, cardTracker, opponents);
  }

  // --- FOLLOWING SUIT ---
  const followSuitCards = hand.filter(c => c.suit === leadSuit);
  if (followSuitCards.length > 0) {
    return selectFollowSuit(followSuitCards, currentTrick, trump, leadSuit, wantToWin, metBid, isUrgent, cardTracker, opponents);
  }

  // --- VOID IN LEAD SUIT ---
  return selectVoid(hand, currentTrick, trump, wantToWin, metBid, isUrgent, opponents, cardTracker);
}

// ===== CARD TRACKING =====

/**
 * Build a tracker of which cards have been played and what's still out.
 */
function buildCardTracker(hand, playedThisRound, currentTrick, trump, opts = {}) {
  const allPlayed = [...playedThisRound, ...currentTrick.map(p => p.card)];
  const playedSet = new Set(allPlayed.map(c => `${c.suit}|${c.rank}`));
  const handSet = new Set(hand.map(c => `${c.suit}|${c.rank}`));

  // For each suit, figure out which high cards are still out (not in our hand, not played)
  const suits = ["Hearts", "Diamonds", "Clubs", "Spades"];
  const highRanks = ["A", "K", "Q", "J", "10"];
  const stillOut = {};

  for (const suit of suits) {
    stillOut[suit] = [];
    for (const rank of highRanks) {
      const key = `${suit}|${rank}`;
      if (!playedSet.has(key) && !handSet.has(key)) {
        stillOut[suit].push(rank);
      }
    }
  }

  const ALL_RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
  const playedCount = playedSet.size;
  const playerCount = opts.playerCount || 4;
  const cardsPerPlayer = opts.cardsPerPlayer || hand.length;

  return {
    playedSet,
    // Cards we can't see: not in our hand and not played yet (opponents' hands + buried pile)
    unseenCount: () => 52 - playedCount - hand.length,
    // Cards still sitting in opponents' hands
    oppCardCount: () => Math.max(0, playerCount * cardsPerPlayer - playedCount - hand.length),
    // How many unseen cards of this suit outrank `card`
    higherOutCount: (card) => {
      let n = 0;
      for (const r of ALL_RANKS) {
        if (RANK_VALUES[r] <= RANK_VALUES[card.rank]) continue;
        const key = `${card.suit}|${r}`;
        if (!playedSet.has(key) && !handSet.has(key)) n++;
      }
      return n;
    },
    stillOut, // { Hearts: ["A", "K"], ... } — high cards still out per suit
    isHighestInSuit: (card) => {
      // Is this card the highest remaining in its suit?
      const higher = stillOut[card.suit] || [];
      return higher.every(r => RANK_VALUES[r] <= RANK_VALUES[card.rank]);
    },
    countOutInSuit: (suit) => {
      // How many cards of this suit are still out (not in hand, not played)?
      let count = 0;
      const allRanks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
      for (const rank of allRanks) {
        const key = `${suit}|${rank}`;
        if (!playedSet.has(key) && !handSet.has(key)) count++;
      }
      return count;
    },
    dangerScore: (card, trump) => {
      // How likely is this card to win a FUTURE trick? Higher = more dangerous.
      // When we've met our bid, we want to dump the most dangerous cards first.
      // We also WANT to keep very low cards (2-4) — they're safe guaranteed losers.
      const v = RANK_VALUES[card.rank] || 0;
      const isTrump = card.suit === trump && trump !== "No Trump";

      // Base danger: mid-range cards (6-9) are the MOST dangerous to keep
      // because they might accidentally win. Low cards (2-4) are safe keepers.
      // High cards (10+) are obvious dangers.
      let danger;
      if (v <= 3) danger = 1;          // 2, 3, 4 — safe to keep (guaranteed losers)
      else if (v <= 5) danger = 4;     // 5, 6 — somewhat safe
      else if (v <= 8) danger = 9;     // 7, 8, 9 — DANGEROUS mid-range, might accidentally win
      else if (v <= 10) danger = 12;   // 10, J — high, likely winners
      else danger = v + 2;             // Q=13, K=14, A=15 — obvious dangers

      // Trump cards are much more dangerous — they can win any non-trump trick
      if (isTrump) danger += 15;

      // If this card is the highest remaining in its suit, it's VERY dangerous
      const higher = stillOut[card.suit] || [];
      const isHighest = higher.every(r => RANK_VALUES[r] <= RANK_VALUES[card.rank]);
      if (isHighest) danger += 10;

      // If few cards of this suit are left out there, mid+ cards are more
      // likely to win (less competition)
      let outCount = 0;
      const allRanks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
      for (const rank of allRanks) {
        const key = `${card.suit}|${rank}`;
        if (!playedSet.has(key) && !handSet.has(key)) outCount++;
      }
      if (outCount <= 2 && v >= 6) danger += 5; // few cards left, even mids are dangerous
      if (outCount === 0 && v >= 3) danger += 8; // NO cards left in suit — ANY card wins!

      return danger;
    },
  };
}

// ===== OPPONENT ANALYSIS =====

function analyzeOpponents(gameContext, myTricksWon, myBid) {
  if (!gameContext?.allBids) return { anyoneDesperateForTricks: false, anyoneMetBid: false, opponents: [] };

  const opponents = [];
  let anyoneDesperateForTricks = false;
  let anyoneMetBid = false;

  for (const [pid, oppBid] of Object.entries(gameContext.allBids)) {
    const oppTricks = gameContext.allTricksWon?.[pid] || 0;
    const oppNeeded = oppBid - oppTricks;
    const metBid = oppNeeded === 0;
    const overBid = oppNeeded < 0;

    if (metBid || overBid) anyoneMetBid = true;
    if (oppNeeded > 2) anyoneDesperateForTricks = true;

    opponents.push({ pid, bid: oppBid, tricksWon: oppTricks, needed: oppNeeded, metBid, overBid });
  }

  return { anyoneDesperateForTricks, anyoneMetBid, opponents };
}

// ===== INTERNAL HELPERS =====

function sortHighToLow(cards) {
  return [...cards].sort((a, b) => RANK_VALUES[b.rank] - RANK_VALUES[a.rank]);
}

function sortLowToHigh(cards) {
  return [...cards].sort((a, b) => RANK_VALUES[a.rank] - RANK_VALUES[b.rank]);
}

/**
 * When we've met our bid: pick the card that's most dangerous to hold
 * (most likely to win a future trick) but that won't win THIS trick.
 * If following suit, we can only play cards in that suit — pick the
 * most dangerous one that stays below the current winner.
 */
function safestDiscard(cards, currentTrick, trump, cardTracker) {
  if (cards.length === 1) return cards[0];

  // Sort by danger score (highest danger first — we want to dump those)
  const sorted = [...cards].sort((a, b) =>
    cardTracker.dangerScore(b, trump) - cardTracker.dangerScore(a, trump)
  );

  // If we're following suit in a trick, try to play the most dangerous card
  // that still LOSES (stays below the current winner)
  if (currentTrick && currentTrick.length > 0) {
    const leadSuit = currentTrick[0].card.suit;
    const winner = getTrickWinner(currentTrick, trump, leadSuit);
    const hasTrumpInTrick = currentTrick.some(p => p.card.suit === trump && trump !== leadSuit);

    for (const card of sorted) {
      // Can this card lose the trick?
      if (card.suit === leadSuit && winner.card.suit === leadSuit) {
        // Same suit as lead — we lose if we're below the winner
        if (RANK_VALUES[card.rank] < RANK_VALUES[winner.card.rank]) return card;
      } else if (card.suit !== trump && hasTrumpInTrick) {
        // Someone trumped and we're not playing trump — we'll lose
        return card;
      } else if (card.suit !== trump && card.suit !== leadSuit) {
        // Off-suit non-trump discard — can't win
        return card;
      }
    }
  }

  // Fallback: just return the most dangerous card
  return sorted[0];
}

/**
 * Rough chance that leading `card` wins the trick: every higher card of its
 * suit still out would have to be in the buried pile rather than an
 * opponent's hand. (Ignores ruffs, which only make losing more likely.)
 */
function leadWinChance(card, cardTracker) {
  const unseen = cardTracker.unseenCount();
  if (unseen <= 0) return 1;
  const inOppHands = Math.min(1, cardTracker.oppCardCount() / unseen);
  const higherOut = cardTracker.higherOutCount(card);
  return Math.pow(1 - inOppHands, higherOut);
}

function safestLead(hand, trump, cardTracker) {
  const byDanger = [...hand].sort((a, b) =>
    cardTracker.dangerScore(b, trump) - cardTracker.dangerScore(a, trump));
  const safe = byDanger.find(c => leadWinChance(c, cardTracker) < 0.12);
  if (safe) return safe;
  return [...hand].sort((a, b) => leadWinChance(a, cardTracker) - leadWinChance(b, cardTracker)
    || RANK_VALUES[a.rank] - RANK_VALUES[b.rank])[0];
}

/**
 * Find a low card to lead that will "flush out" a higher card,
 * setting up our high-but-not-highest card as a future guaranteed winner.
 * E.g. we have K♥ and 5♥, Ace of Hearts is still out → lead 5♥ to draw the Ace.
 */
function findFlushPlay(hand, nonTrumpCards, cardTracker) {
  for (const suit of ["Hearts", "Diamonds", "Clubs", "Spades"]) {
    const cardsInSuit = nonTrumpCards.filter(c => c.suit === suit);
    if (cardsInSuit.length < 2) continue; // need at least a high + a low

    const sorted = sortHighToLow(cardsInSuit);
    const highCard = sorted[0]; // our best card in this suit
    const highVal = RANK_VALUES[highCard.rank];

    // Is our best card high but NOT the highest remaining?
    if (highVal >= 10 && !cardTracker.isHighestInSuit(highCard)) {
      // There's a higher card still out — we can flush it
      const stillOut = cardTracker.stillOut[suit] || [];
      const higherOut = stillOut.filter(r => RANK_VALUES[r] > highVal);

      // Only worth flushing if just 1 card is higher (if 2+ are higher, flushing
      // one still leaves another, so our card still isn't guaranteed)
      if (higherOut.length === 1) {
        // Lead our lowest card in this suit to draw out the higher one
        const lowCard = sorted[sorted.length - 1]; // lowest in suit
        if (lowCard !== highCard) return lowCard; // don't lead the card we're protecting
      }
    }
  }
  return null;
}

/**
 * Choose a card when leading a trick — with pacing, tracking, and opponent awareness.
 */
function selectLead(hand, trump, wantToWin, metBid, isUrgent, canBeSelective, cardTracker, opponents) {
  const trumpCards = hand.filter(c => c.suit === trump && trump !== "No Trump");
  const nonTrumpCards = hand.filter(c => c.suit !== trump || trump === "No Trump");

  if (metBid) {
    // === DEFENSIVE: we don't want this trick ===
    // Leading our most dangerous card (an Ace, top trump) just wins the trick.
    // Instead, unload the most dangerous card that will still probably LOSE —
    // one with enough higher cards out against it — and fall back to the card
    // least likely to win.
    return safestLead(hand, trump, cardTracker);
  }

  if (!wantToWin) {
    // Over-bid — dump lowest
    if (nonTrumpCards.length > 0) return sortLowToHigh(nonTrumpCards)[0];
    return sortLowToHigh(hand)[0];
  }

  // === WE NEED TRICKS ===

  if (isUrgent) {
    // Urgent: need to win most remaining tricks — lead our best cards
    // Lead guaranteed winners first (highest remaining in a suit)
    for (const card of sortHighToLow(hand)) {
      if (cardTracker.isHighestInSuit(card)) return card;
    }
    // No guaranteed winners — lead highest trump
    if (trumpCards.length > 0) return sortHighToLow(trumpCards)[0];
    return sortHighToLow(hand)[0];
  }

  if (canBeSelective) {
    // Selective: we have time — lead guaranteed winners, save questionable ones
    const guaranteedWinners = hand.filter(c => cardTracker.isHighestInSuit(c));
    if (guaranteedWinners.length > 0) {
      guaranteedWinners.sort((a, b) => cardTracker.countOutInSuit(a.suit) - cardTracker.countOutInSuit(b.suit));
      return guaranteedWinners[0];
    }

    // === FLUSH OUT HIGH CARDS ===
    // If we have a high-but-not-highest card (K when A is out, Q when K/A out),
    // lead a LOW card in that suit to draw out the higher card. Then our high
    // card becomes a guaranteed winner next time.
    const flushCandidate = findFlushPlay(hand, nonTrumpCards, cardTracker);
    if (flushCandidate) return flushCandidate;

    // No flush targets — lead from our longest non-trump suit to establish it
    const suitCounts = {};
    for (const c of nonTrumpCards) {
      suitCounts[c.suit] = (suitCounts[c.suit] || 0) + 1;
    }
    const longestSuit = Object.entries(suitCounts).sort(([, a], [, b]) => b - a)[0];
    if (longestSuit && longestSuit[1] >= 3) {
      const suitCards = nonTrumpCards.filter(c => c.suit === longestSuit[0]);
      return sortHighToLow(suitCards)[0];
    }

    // Fallback: lead highest non-trump
    if (nonTrumpCards.length > 0) return sortHighToLow(nonTrumpCards)[0];
    return sortHighToLow(trumpCards.length > 0 ? trumpCards : hand)[0];
  }

  // Normal need: lead strong but not desperate
  const guaranteed = hand.filter(c => cardTracker.isHighestInSuit(c));
  if (guaranteed.length > 0) return guaranteed[0];

  // Try to flush out high cards before leading our best
  const flushCandidate = findFlushPlay(hand, nonTrumpCards, cardTracker);
  if (flushCandidate) return flushCandidate;

  if (nonTrumpCards.length > 0) return sortHighToLow(nonTrumpCards)[0];
  return sortHighToLow(trumpCards.length > 0 ? trumpCards : hand)[0];
}

/**
 * Choose a card when following suit — with tracking and pacing.
 */
function selectFollowSuit(followSuitCards, currentTrick, trump, leadSuit, wantToWin, metBid, isUrgent, cardTracker, opponents) {
  const currentWinner = getTrickWinner(currentTrick, trump, leadSuit);
  const hasTrumpInTrick = currentTrick.some(p => p.card.suit === trump && trump !== leadSuit);

  if (metBid) {
    // Don't want to win — dump the most dangerous card that still LOSES this trick
    return safestDiscard(followSuitCards, currentTrick, trump, cardTracker);
  }

  if (wantToWin) {
    if (hasTrumpInTrick) {
      // Trick is already trumped — we CAN'T win by following suit.
      // Don't waste high cards we planned to win with later.
      // Dump the most "dangerous" mid-range card to get rid of it,
      // while saving our high cards (future winners) and low cards (safe losers).
      const sorted = [...followSuitCards].sort((a, b) => {
        // Prefer to throw: mid-range cards we don't want to keep
        // Keep: high cards (future winners) and very low cards (safe losers)
        const aVal = RANK_VALUES[a.rank];
        const bVal = RANK_VALUES[b.rank];
        const aDanger = (aVal >= 6 && aVal <= 9) ? 10 : (aVal >= 10 ? -5 : -3);
        const bDanger = (bVal >= 6 && bVal <= 9) ? 10 : (bVal >= 10 ? -5 : -3);
        return bDanger - aDanger; // highest danger first
      });
      return sorted[0];
    }

    // No trump in trick — try to win with cheapest card that beats the current winner
    const winningCards = followSuitCards
      .filter(c => {
        if (currentWinner.card.suit === leadSuit) {
          return RANK_VALUES[c.rank] > RANK_VALUES[currentWinner.card.rank];
        }
        return true;
      })
      .sort((a, b) => RANK_VALUES[a.rank] - RANK_VALUES[b.rank]);

    if (winningCards.length > 0) {
      if (isUrgent) {
        return winningCards[0]; // take it with cheapest winner
      }
      // If being selective: only play a winner if it's guaranteed (highest remaining)
      const guaranteedWin = winningCards.find(c => cardTracker.isHighestInSuit(c));
      if (guaranteedWin) return guaranteedWin;
      // Not guaranteed but still a potential winner — play cheapest
      return winningCards[0];
    }
  }

  // Can't win — same logic as trumped trick: dump mid-range, save highs and lows
  if (followSuitCards.length > 1) {
    const sorted = [...followSuitCards].sort((a, b) => {
      const aVal = RANK_VALUES[a.rank];
      const bVal = RANK_VALUES[b.rank];
      const aDanger = (aVal >= 6 && aVal <= 9) ? 10 : (aVal >= 10 ? -5 : -3);
      const bDanger = (bVal >= 6 && bVal <= 9) ? 10 : (bVal >= 10 ? -5 : -3);
      return bDanger - aDanger;
    });
    return sorted[0];
  }
  return followSuitCards[0];
}

/**
 * Choose a card when void in the lead suit — with opponent awareness.
 */
function selectVoid(hand, currentTrick, trump, wantToWin, metBid, isUrgent, opponents, cardTracker) {
  const trumpCards = hand.filter(c => c.suit === trump && trump !== "No Trump");
  const nonTrumpCards = hand.filter(c => c.suit !== trump || trump === "No Trump");
  const hasTrumpInTrick = currentTrick.some(p => p.card.suit === trump && trump !== "No Trump");

  if (metBid) {
    // Don't want to win — dump the most dangerous card (can discard anything when void)
    // This is the best opportunity to ditch dangerous trump or high cards
    return safestDiscard(hand, currentTrick, trump, cardTracker);
  }

  if (wantToWin && trumpCards.length > 0) {
    if (hasTrumpInTrick) {
      // Over-trump if possible
      const highestTrumpPlayed = currentTrick
        .filter(p => p.card.suit === trump)
        .sort((a, b) => RANK_VALUES[b.card.rank] - RANK_VALUES[a.card.rank])[0];

      const overTrumps = trumpCards
        .filter(c => RANK_VALUES[c.rank] > RANK_VALUES[highestTrumpPlayed.card.rank])
        .sort((a, b) => RANK_VALUES[a.rank] - RANK_VALUES[b.rank]);

      if (overTrumps.length > 0) {
        if (isUrgent) return overTrumps[0]; // must over-trump
        // If not urgent, only over-trump if we have trump to spare
        if (trumpCards.length > 1) return overTrumps[0];
      }
      // Can't over-trump or saving trump — discard
      if (nonTrumpCards.length > 0) return sortLowToHigh(nonTrumpCards)[0];
      return sortLowToHigh(trumpCards)[0];
    }

    // No trump in trick — trump in
    if (isUrgent) return sortLowToHigh(trumpCards)[0];
    // If not urgent, only trump if we have plenty of trump
    if (trumpCards.length >= 2) return sortLowToHigh(trumpCards)[0];
    // Save our last trump — discard instead
    if (nonTrumpCards.length > 0) return sortLowToHigh(nonTrumpCards)[0];
    return sortLowToHigh(trumpCards)[0];
  }

  // Don't want to win or no trump — discard lowest non-trump
  if (nonTrumpCards.length > 0) return sortLowToHigh(nonTrumpCards)[0];
  return sortLowToHigh(hand)[0];
}

/**
 * Determine the current winning play in a trick
 */
function getTrickWinner(trick, trump, leadSuit) {
  let winning = trick[0];
  for (const play of trick) {
    const c = play.card;
    if (c.suit === winning.card.suit && RANK_VALUES[c.rank] > RANK_VALUES[winning.card.rank]) {
      winning = play;
    } else if (c.suit === trump && winning.card.suit !== trump) {
      winning = play;
    }
  }
  return winning;
}

// ===== PLAY SEARCH (Monte Carlo) =====
// Same idea as the bid search, for choosing a card: for each card we could
// play, guess the other players' hands (using only what's visible at the
// table — cards played, how many each player holds, suits they've shown out
// of), play the rest of the round out with the normal bot logic, and pick the
// card that gives the best expected round score.

/** Continue a round from any point. Returns tricks won per player id. */
function rolloutFrom(hands, order, trick, bids, won, played, trump, roundCards) {
  const n = order.length;
  won = { ...won };
  played = played.slice();
  trick = trick.slice();
  let leaderIdx = trick.length ? order.indexOf(trick[0].playerId) : order.indexOf(order[0]);
  for (let guard = 0; guard < 60; guard++) {
    if (trick.length === n) {
      const w = trick[trickWinnerIndex(trick, trump)].playerId;
      won[w]++;
      leaderIdx = order.indexOf(w);
      trick = [];
    }
    const pid = order[(leaderIdx + trick.length) % n];
    const hand = hands[pid];
    if (!hand || hand.length === 0) break;
    const ctx = { allBids: bids, allTricksWon: won, playedThisRound: played, playerCount: n, cardsPerPlayer: roundCards };
    const card = selectAICard(hand, trick, trump, bids[pid], won[pid], null, ctx);
    let idx = hand.indexOf(card);
    if (idx < 0) idx = hand.findIndex(c => c.suit === card.suit && c.rank === card.rank);
    hand.splice(idx, 1);
    trick.push({ playerId: pid, card });
    played.push(card);
  }
  if (trick.length === n) {
    const w = trick[trickWinnerIndex(trick, trump)].playerId;
    won[w]++;
  }
  return won;
}

/**
 * Deal `unseen` cards to opponents (respecting hand sizes and known voids);
 * leftovers are the buried pile. Returns null if it couldn't find a valid deal.
 */
function sampleDeal(unseen, opps, sizes, voids, rng, ignoreVoids = false) {
  const cards = shuffleInPlace(unseen.slice(), rng);
  const room = {}; const out = {};
  let buriedRoom = cards.length;
  for (const o of opps) { room[o] = sizes[o]; out[o] = []; buriedRoom -= sizes[o]; }
  if (buriedRoom < 0) return null;
  for (const c of cards) {
    let total = buriedRoom;
    const ok = [];
    for (const o of opps) {
      if (room[o] > 0 && (ignoreVoids || !voids[o]?.[c.suit])) { ok.push(o); total += room[o]; }
    }
    if (total === 0) return null;
    let r = rng() * total;
    let pick = null;
    for (const o of ok) { r -= room[o]; if (r < 0) { pick = o; break; } }
    if (pick === null) { buriedRoom--; continue; }
    out[pick].push(c); room[pick]--;
  }
  for (const o of opps) if (room[o] !== 0) return null;
  return out;
}

/** Cards that are interchangeable (same suit, no unseen card ranked between them) */
function distinctChoices(legal, unseenKeys) {
  const bySuit = {};
  for (const c of legal) (bySuit[c.suit] = bySuit[c.suit] || []).push(c);
  const reps = [];
  for (const suit in bySuit) {
    const cs = sortLowToHigh(bySuit[suit]);
    let prev = null;
    for (const c of cs) {
      if (prev) {
        let gap = false;
        for (let v = RANK_VALUES[prev.rank] + 1; v < RANK_VALUES[c.rank]; v++) {
          if (unseenKeys.has(suit + "|" + RANKS[v - 1])) { gap = true; break; }
        }
        if (!gap) { prev = c; continue; } // same as previous card for all purposes
      }
      reps.push(c); prev = c;
    }
  }
  return reps;
}

/**
 * Pick a card using simulation. Falls back to the plain heuristic when the
 * table info it needs isn't available.
 * gameContext needs: myId, seatOrder, handSizes, knownVoids (+ the usual fields)
 */
export function searchAICard(hand, currentTrick, trump, bid = 0, tricksWon = 0, gameContext = null, opts = {}) {
  const heuristic = selectAICard(hand, currentTrick, trump, bid, tricksWon, null, gameContext);
  try {
    const ctx = gameContext;
    if (!ctx?.myId || !Array.isArray(ctx.seatOrder) || !ctx.handSizes || !ctx.allBids) return heuristic;
    if (Object.keys(ctx.allBids).length !== ctx.seatOrder.length) return heuristic;

    const lead = currentTrick[0]?.card.suit;
    const follow = lead ? hand.filter(c => c.suit === lead) : [];
    const legal = follow.length ? follow : hand;
    if (legal.length <= 1) return legal[0] || heuristic;

    const rng = opts.rng || Math.random;
    const me = ctx.myId, order = ctx.seatOrder, n = order.length;
    const roundCards = ctx.cardsPerPlayer || hand.length;

    const seen = new Set(hand.map(c => c.suit + "|" + c.rank));
    const playedKeys = new Set();
    const played = [];
    for (const c of [...(ctx.playedThisRound || []), ...currentTrick.map(p => p.card)]) {
      const k = c.suit + "|" + c.rank;
      if (!playedKeys.has(k)) { playedKeys.add(k); played.push(c); }
    }
    const unseen = [];
    for (const suit of SUITS) for (const rank of RANKS) {
      const k = suit + "|" + rank;
      if (!seen.has(k) && !playedKeys.has(k)) unseen.push({ suit, rank });
    }
    const unseenKeys = new Set(unseen.map(c => c.suit + "|" + c.rank));

    const choices = distinctChoices(legal, unseenKeys);
    if (choices.length <= 1) return choices[0] || heuristic;

    const opps = order.filter(id => id !== me);
    const sizes = {};
    for (const o of opps) sizes[o] = ctx.handSizes[o] ?? 0;
    const voids = ctx.knownVoids || {};

    const remainingPlays = hand.length + opps.reduce((a, o) => a + sizes[o], 0);
    const budget = opts.budget ?? 20000;
    const samples = Math.max(12, Math.min(120, Math.floor(budget / (choices.length * remainingPlays))));

    const won0 = {};
    for (const id of order) won0[id] = ctx.allTricksWon?.[id] || 0;

    const drawDeal = () => {
      let deal = null;
      for (let tries = 0; tries < 8 && !deal; tries++) deal = sampleDeal(unseen, opps, sizes, voids, rng);
      return deal || sampleDeal(unseen, opps, sizes, voids, rng, true);
    };
    let deals = [];
    const playedBy = ctx.playedBy;
    if (playedBy && opts.readBids !== false && hasLearnedHabits(ctx.playerModels)) {
      // Original hand = what they've played this round + what we guess they hold
      const pool = [], logWs = [];
      for (let i = 0; i < samples * 3; i++) {
        const d = drawDeal();
        if (!d) continue;
        const orig = {};
        for (const o of opps) orig[o] = [...(playedBy[o] || []), ...d[o]];
        pool.push(d);
        logWs.push(bidFitWeight(orig, ctx.bidOrder || order, ctx.allBids, trump, roundCards, ctx.playerModels));
      }
      if (pool.length) deals = resampleByFit(pool, logWs, samples, rng);
    } else {
      for (let i = 0; i < samples; i++) { const d = drawDeal(); if (d) deals.push(d); }
    }

    const totals = choices.map(() => 0);
    let used = 0;
    for (const deal of deals) {
      used++;
      choices.forEach((card, i) => {
        const hands = {};
        for (const o of opps) hands[o] = deal[o].slice();
        hands[me] = hand.filter(c => c !== card);
        const trick = [...currentTrick, { playerId: me, card }];
        const won = rolloutFrom(hands, order, trick, ctx.allBids, won0, [...played, card], trump, roundCards);
        const t = won[me];
        totals[i] += t === bid ? 10 + t : t;
      });
    }
    if (used === 0) return heuristic;

    // Prefer the heuristic's card on (near) ties — it's a sensible default
    let best = 0, bestScore = -Infinity;
    choices.forEach((card, i) => {
      const same = card.suit === heuristic.suit && distinctChoices([card, heuristic], unseenKeys).length === 1;
      const sc = totals[i] / used + (same ? 0.05 : 0);
      if (sc > bestScore) { bestScore = sc; best = i; }
    });
    return choices[best];
  } catch (err) {
    console.error("searchAICard failed, using heuristic:", err?.message);
    return heuristic;
  }
}
