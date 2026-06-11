/**
 * Euchre game engine — pure, server-authoritative, no I/O.
 *
 * Rules implemented (North American Euchre, verified against pagat.com & euchre.com):
 *  - 24-card deck: 9, 10, J, Q, K, A in each suit. 4 players, partners sit opposite
 *    (seats 0&2 = team 0, seats 1&3 = team 1).
 *  - Deal: 5 cards each in packets of 3-2 / 2-3, clockwise from dealer's left.
 *    Next card turned up; remaining 3 form the hidden kitty.
 *  - Bidding round 1 (starting left of dealer): order up the up-card suit or pass.
 *    If ordered up / picked up, dealer takes the up-card and discards one face down.
 *  - Bidding round 2: any suit EXCEPT the turned-down suit may be named.
 *    STICK THE DEALER: the dealer may not pass in round 2.
 *  - Going alone: the maker may declare alone when making trump. Their partner's
 *    hand is dead for the hand. If the maker is the dealer's partner and goes
 *    alone, the dealer sits out and does NOT pick up the up-card.
 *  - Bowers: right bower = jack of trump (highest); left bower = jack of the
 *    same-colour suit (second highest) and counts as TRUMP for following suit.
 *  - Play: left of dealer leads trick 1; if a player is alone, the player to the
 *    LONE PLAYER's left leads. Must follow effective suit. Highest trump wins,
 *    else highest card of suit led. Trick winner leads next.
 *  - Scoring: makers take 3-4 tricks = 1 pt; all 5 (march) = 2 pts; alone march
 *    = 4 pts; makers take < 3 = euchred, defenders score 2 pts. First to 10 wins.
 *  - Dealer rotates clockwise each hand.
 */

const SUITS = ['S', 'H', 'C', 'D'];
const RANKS = ['9', '10', 'J', 'Q', 'K', 'A'];
const SUIT_NAMES = { S: 'Spades', H: 'Hearts', C: 'Clubs', D: 'Diamonds' };
const SAME_COLOR = { S: 'C', C: 'S', H: 'D', D: 'H' };

// ---------- RNG (seedable for reproducible tests) ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- Cards ----------
function makeDeck() {
  const deck = [];
  for (const suit of SUITS) for (const rank of RANKS) deck.push({ rank, suit, id: rank + suit });
  return deck;
}

function shuffle(deck, rng) {
  const d = deck.slice();
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function isRightBower(card, trump) {
  return card.rank === 'J' && card.suit === trump;
}
function isLeftBower(card, trump) {
  return card.rank === 'J' && card.suit === SAME_COLOR[trump];
}
/** The suit a card counts as once trump is set (left bower counts as trump). */
function effectiveSuit(card, trump) {
  if (trump && isLeftBower(card, trump)) return trump;
  return card.suit;
}

const PLAIN_ORDER = { '9': 0, '10': 1, J: 2, Q: 3, K: 4, A: 5 };
const TRUMP_ORDER = { '9': 0, '10': 1, Q: 2, K: 3, A: 4 }; // J handled separately

/** Comparable value of a card within a trick. Higher wins. */
function trickValue(card, ledSuit, trump) {
  const eff = effectiveSuit(card, trump);
  if (eff === trump) {
    if (isRightBower(card, trump)) return 200 + 7;
    if (isLeftBower(card, trump)) return 200 + 6;
    return 200 + TRUMP_ORDER[card.rank];
  }
  if (eff === ledSuit) return 100 + PLAIN_ORDER[card.rank];
  return 0;
}

/** plays: [{seat, card}] in play order. Returns winning seat. */
function winnerOfTrick(plays, trump) {
  const ledSuit = effectiveSuit(plays[0].card, trump);
  let best = plays[0];
  let bestVal = trickValue(plays[0].card, ledSuit, trump);
  for (let i = 1; i < plays.length; i++) {
    const v = trickValue(plays[i].card, ledSuit, trump);
    if (v > bestVal) { best = plays[i]; bestVal = v; }
  }
  return best.seat;
}

/** Legal cards from hand given the current trick. Must follow effective suit. */
function legalPlays(hand, trick, trump) {
  if (trick.length === 0) return hand.slice();
  const ledSuit = effectiveSuit(trick[0].card, trump);
  const follow = hand.filter((c) => effectiveSuit(c, trump) === ledSuit);
  return follow.length > 0 ? follow : hand.slice();
}

function teamOf(seat) { return seat % 2; }

// ---------- Engine ----------
class EuchreGame {
  /**
   * @param {object} opts
   * @param {number} [opts.seed]      RNG seed for reproducible games (tests)
   * @param {number} [opts.firstDealer] seat 0-3, defaults random
   * @param {number} [opts.target]    points to win, default 10
   */
  constructor(opts = {}) {
    this.rng = mulberry32(opts.seed != null ? opts.seed : Math.floor(Math.random() * 2 ** 31));
    this.target = opts.target || 10;
    this.scores = [0, 0];
    this.handNumber = 0;
    this.dealer = opts.firstDealer != null ? opts.firstDealer : Math.floor(this.rng() * 4);
    this.phase = 'idle';
    this.hands = [[], [], [], []];
    this.upcard = null;
    this.kitty = [];
    this.turnedDownSuit = null;
    this.bidRound = 0;
    this.trump = null;
    this.maker = null;
    this.alone = false;
    this.inactiveSeat = null;
    this.turn = null;
    this.trick = [];
    this.trickLeader = null;
    this.trickCount = 0;
    this.tricksTeam = [0, 0];
    this.tricksSeat = [0, 0, 0, 0];
    this.lastTrick = null;
    this.lastHandResult = null;
  }

  /** Deal a new hand. Returns events. */
  startHand() {
    if (this.phase === 'game_over') throw new Error('Game is over');
    this.handNumber += 1;
    if (this.handNumber > 1) this.dealer = (this.dealer + 1) % 4;
    const deck = shuffle(makeDeck(), this.rng);
    // Deal in packets of 3-2 / 2-3, clockwise from dealer's left.
    this.hands = [[], [], [], []];
    const order = [1, 2, 3, 4].map((i) => (this.dealer + i) % 4);
    const packets = [3, 2, 3, 2, 2, 3, 2, 3]; // two rounds
    let idx = 0;
    for (let r = 0; r < 8; r++) {
      const seat = order[r % 4];
      for (let k = 0; k < packets[r]; k++) this.hands[seat].push(deck[idx++]);
    }
    this.upcard = deck[idx++];
    this.kitty = deck.slice(idx); // 3 hidden cards
    this.turnedDownSuit = null;
    this.bidRound = 1;
    this.trump = null;
    this.maker = null;
    this.alone = false;
    this.inactiveSeat = null;
    this.trick = [];
    this.trickLeader = null;
    this.trickCount = 0;
    this.tricksTeam = [0, 0];
    this.tricksSeat = [0, 0, 0, 0];
    this.lastTrick = null;
    this.lastHandResult = null;
    this.phase = 'bid1';
    this.turn = (this.dealer + 1) % 4;
    this.sortHands();
    return [{
      type: 'hand_start',
      handNumber: this.handNumber,
      dealer: this.dealer,
      upcard: this.upcard,
      hands: this.hands.map((h) => h.map((c) => c.id)),
    }];
  }

  sortHands() {
    const t = this.trump;
    const suitIdx = { S: 0, H: 1, C: 2, D: 3 };
    for (const hand of this.hands) {
      hand.sort((a, b) => {
        const ea = t ? effectiveSuit(a, t) : a.suit;
        const eb = t ? effectiveSuit(b, t) : b.suit;
        if (ea !== eb) {
          if (t && ea === t) return -1;
          if (t && eb === t) return 1;
          return suitIdx[ea] - suitIdx[eb];
        }
        const va = t ? trickValue(a, ea, t) : PLAIN_ORDER[a.rank];
        const vb = t ? trickValue(b, eb, t) : PLAIN_ORDER[b.rank];
        return vb - va;
      });
    }
  }

  nextActiveSeat(seat) {
    let s = (seat + 1) % 4;
    if (s === this.inactiveSeat) s = (s + 1) % 4;
    return s;
  }

  /** What seat may legally do right now. [] when not their turn. */
  availableActions(seat) {
    if (this.turn !== seat) return [];
    switch (this.phase) {
      case 'bid1': {
        const verb = seat === this.dealer ? 'pick_up' : 'order_up';
        return [
          { type: 'pass' },
          { type: verb, alone: false },
          { type: verb, alone: true },
        ];
      }
      case 'bid2': {
        const actions = [];
        if (seat !== this.dealer) actions.push({ type: 'pass' }); // stick the dealer
        for (const suit of SUITS) {
          if (suit === this.turnedDownSuit) continue;
          actions.push({ type: 'call_trump', suit, alone: false });
          actions.push({ type: 'call_trump', suit, alone: true });
        }
        return actions;
      }
      case 'discard':
        return this.hands[seat].map((c) => ({ type: 'discard', card: c.id }));
      case 'play':
        return legalPlays(this.hands[seat], this.trick, this.trump)
          .map((c) => ({ type: 'play_card', card: c.id }));
      default:
        return [];
    }
  }

  findCard(seat, cardId) {
    const i = this.hands[seat].findIndex((c) => c.id === cardId);
    if (i === -1) throw new Error('Card ' + cardId + ' not in hand');
    return i;
  }

  /**
   * Apply an action for a seat. Throws on illegal actions.
   * Returns an array of structured events describing what happened.
   */
  applyAction(seat, action) {
    if (seat !== this.turn) throw new Error('Not your turn');
    const events = [];
    switch (this.phase) {
      case 'bid1': this.actBid1(seat, action, events); break;
      case 'bid2': this.actBid2(seat, action, events); break;
      case 'discard': this.actDiscard(seat, action, events); break;
      case 'play': this.actPlay(seat, action, events); break;
      default: throw new Error('No actions allowed in phase ' + this.phase);
    }
    return events;
  }

  actBid1(seat, action, events) {
    if (action.type === 'pass') {
      events.push({ type: 'bid', seat, bidRound: 1, action: 'pass' });
      if (seat === this.dealer) {
        // Everyone passed round 1: turn it down, start round 2.
        this.turnedDownSuit = this.upcard.suit;
        this.bidRound = 2;
        this.phase = 'bid2';
        this.turn = (this.dealer + 1) % 4;
        events.push({ type: 'turn_down', suit: this.turnedDownSuit });
      } else {
        this.turn = (this.turn + 1) % 4;
      }
      return;
    }
    const expected = seat === this.dealer ? 'pick_up' : 'order_up';
    if (action.type !== expected) throw new Error('Invalid bid action ' + action.type);
    events.push({ type: 'bid', seat, bidRound: 1, action: expected, alone: !!action.alone });
    this.setTrump(this.upcard.suit, seat, !!action.alone, events);
    // Dealer picks up the up-card and discards — unless the dealer is sitting out
    // (maker is dealer's partner playing alone).
    if (this.inactiveSeat === this.dealer) {
      this.beginPlay(events);
    } else {
      this.hands[this.dealer].push(this.upcard);
      this.sortHands();
      this.phase = 'discard';
      this.turn = this.dealer;
      events.push({ type: 'await_discard', seat: this.dealer });
    }
  }

  actBid2(seat, action, events) {
    if (action.type === 'pass') {
      if (seat === this.dealer) throw new Error('Stick the dealer: dealer must call trump');
      events.push({ type: 'bid', seat, bidRound: 2, action: 'pass' });
      this.turn = (this.turn + 1) % 4;
      return;
    }
    if (action.type !== 'call_trump') throw new Error('Invalid bid action ' + action.type);
    if (!SUITS.includes(action.suit)) throw new Error('Invalid suit');
    if (action.suit === this.turnedDownSuit) throw new Error('Cannot call the turned-down suit');
    events.push({ type: 'bid', seat, bidRound: 2, action: 'call_trump', suit: action.suit, alone: !!action.alone });
    this.setTrump(action.suit, seat, !!action.alone, events);
    this.beginPlay(events);
  }

  setTrump(suit, maker, alone, events) {
    this.trump = suit;
    this.maker = maker;
    this.alone = alone;
    this.inactiveSeat = alone ? (maker + 2) % 4 : null;
    this.sortHands();
    events.push({
      type: 'trump_set', suit, suitName: SUIT_NAMES[suit], maker, alone,
      inactiveSeat: this.inactiveSeat,
    });
  }

  actDiscard(seat, action, events) {
    if (action.type !== 'discard') throw new Error('Must discard a card');
    if (seat !== this.dealer) throw new Error('Only the dealer discards');
    const i = this.findCard(seat, action.card);
    const card = this.hands[seat].splice(i, 1)[0];
    this.kitty.push(card);
    events.push({ type: 'discard', seat, card: card.id });
    this.beginPlay(events);
  }

  beginPlay(events) {
    this.phase = 'play';
    // Left of dealer leads; if someone is alone, left of the LONE player leads.
    let leader = this.alone ? (this.maker + 1) % 4 : (this.dealer + 1) % 4;
    if (leader === this.inactiveSeat) leader = this.nextActiveSeat(leader);
    this.trickLeader = leader;
    this.turn = leader;
    this.trick = [];
    events.push({ type: 'play_start', leader });
  }

  actPlay(seat, action, events) {
    if (action.type !== 'play_card') throw new Error('Must play a card');
    const legal = legalPlays(this.hands[seat], this.trick, this.trump);
    if (!legal.some((c) => c.id === action.card)) {
      throw new Error('Illegal play ' + action.card + ': must follow suit');
    }
    const i = this.findCard(seat, action.card);
    const card = this.hands[seat].splice(i, 1)[0];
    this.trick.push({ seat, card });
    events.push({ type: 'card_played', seat, card: card.id });

    const playersInTrick = this.alone ? 3 : 4;
    if (this.trick.length < playersInTrick) {
      this.turn = this.nextActiveSeat(seat);
      return;
    }
    // Trick complete
    const winner = winnerOfTrick(this.trick, this.trump);
    this.tricksTeam[teamOf(winner)] += 1;
    this.tricksSeat[winner] += 1;
    this.trickCount += 1;
    this.lastTrick = { plays: this.trick.map((p) => ({ seat: p.seat, card: p.card.id })), winner };
    events.push({
      type: 'trick_complete', winner, trickNumber: this.trickCount,
      plays: this.lastTrick.plays, tricksTeam: this.tricksTeam.slice(),
    });
    this.trick = [];
    if (this.trickCount === 5) {
      this.scoreHand(events);
    } else {
      this.trickLeader = winner;
      this.turn = winner;
    }
  }

  scoreHand(events) {
    const makerTeam = teamOf(this.maker);
    const defTeam = 1 - makerTeam;
    const makerTricks = this.tricksTeam[makerTeam];
    let scoringTeam, points, result;
    if (makerTricks < 3) {
      scoringTeam = defTeam; points = 2; result = 'euchred';
    } else if (makerTricks === 5) {
      scoringTeam = makerTeam;
      points = this.alone ? 4 : 2;
      result = this.alone ? 'alone_march' : 'march';
    } else {
      scoringTeam = makerTeam; points = 1; result = 'single';
    }
    this.scores[scoringTeam] += points;
    this.lastHandResult = {
      handNumber: this.handNumber, makerTeam, maker: this.maker, alone: this.alone,
      trump: this.trump, makerTricks, scoringTeam, points, result, scores: this.scores.slice(),
    };
    events.push(Object.assign({ type: 'hand_score' }, this.lastHandResult));
    if (this.scores[scoringTeam] >= this.target) {
      this.phase = 'game_over';
      this.turn = null;
      events.push({ type: 'game_over', winningTeam: scoringTeam, scores: this.scores.slice() });
    } else {
      this.phase = 'hand_over';
      this.turn = null;
    }
  }

  /** Full state snapshot redacted for one viewer seat (or null for spectator). */
  viewFor(seat) {
    return {
      phase: this.phase,
      handNumber: this.handNumber,
      target: this.target,
      dealer: this.dealer,
      turn: this.turn,
      bidRound: this.bidRound,
      upcard: this.phase === 'bid1' ? Object.assign({}, this.upcard) : null,
      turnedDownSuit: this.turnedDownSuit,
      trump: this.trump,
      trumpName: this.trump ? SUIT_NAMES[this.trump] : null,
      maker: this.maker,
      alone: this.alone,
      inactiveSeat: this.inactiveSeat,
      trick: this.trick.map((p) => ({ seat: p.seat, card: Object.assign({}, p.card) })),
      trickLeader: this.trickLeader,
      trickCount: this.trickCount,
      tricksTeam: this.tricksTeam.slice(),
      tricksSeat: this.tricksSeat.slice(),
      scores: this.scores.slice(),
      lastTrick: this.lastTrick,
      lastHandResult: this.lastHandResult,
      hand: seat != null ? this.hands[seat].map((c) => Object.assign({}, c)) : null,
      handCounts: this.hands.map((h) => h.length),
      myActions: seat != null ? this.availableActions(seat) : [],
    };
  }
}

export {
  EuchreGame, makeDeck, shuffle, mulberry32,
  isRightBower, isLeftBower, effectiveSuit, trickValue, winnerOfTrick, legalPlays,
  SUITS, RANKS, SUIT_NAMES, SAME_COLOR, teamOf,
};
