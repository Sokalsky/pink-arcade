/**
 * Headless Euchre self-play: pure engine, no sockets, thousands of games a
 * minute. Every completed hand feeds the bid-learning table, so the "hard"
 * bots' bidding sharpens with each batch (and keeps learning from real games).
 */
import { EuchreGame, teamOf as teamOfSeat } from './engine.js';
import { chooseAction } from './bot.js';
import { handFeatures, playContext, discardContext } from './learning.js';

export async function simulateGames(n, learning, { difficulty = 'hard', exploration = 0.25 } = {}) {
  let hands = 0, euchres = 0, marches = 0, calls = 0;
  const opts = { difficulty, learning, features: handFeatures };
  for (let g = 0; g < n; g++) {
    const game = new EuchreGame({});
    game.startHand();
    let pending = null;
    let pendingPlays = []; // {seat, bucket, trickWin}
    let pendingDiscard = null;
    let guard = 0;
    while (game.phase !== 'game_over') {
      if (++guard > 5000) throw new Error('simulated game did not terminate');
      if (game.phase === 'hand_over') { game.startHand(); continue; }
      const seat = game.turn;
      const view = game.viewFor(seat);
      let action = chooseAction(view, seat, opts);
      // Capture decision context BEFORE the engine mutates state.
      let playCtx = null, discardCtx = null;
      if (action && action.type === 'play_card') {
        const card = game.hands[seat].find((c) => c.id === action.card);
        playCtx = { seat, bucket: playContext(game, seat, card), trickWin: false };
      } else if (action && action.type === 'discard') {
        const card = game.hands[seat].find((c) => c.id === action.card);
        discardCtx = { seat, bucket: discardContext(game.hands[seat], card, game.trump) };
      }
      // Exploration: sometimes force a call the policy wouldn't make, so the
      // table learns what BAD calls cost instead of only seeing cherry-picked
      // ones (that selection bias is what made early bots overconfident).
      if (exploration > 0 && action && action.type === 'pass' && Math.random() < exploration) {
        if (view.phase === 'bid1') {
          action = { type: seat === view.dealer ? 'pick_up' : 'order_up', alone: false };
        } else if (view.phase === 'bid2') {
          const callable = view.myActions.filter((a) => a.type === 'call_trump' && !a.alone);
          if (callable.length) action = callable[Math.floor(Math.random() * callable.length)];
        }
      }
      const events = game.applyAction(seat, action);
      if (playCtx) pendingPlays.push(playCtx);
      if (discardCtx) pendingDiscard = discardCtx;
      for (const e of events) {
        if (e.type === 'trick_complete') {
          const trickPlays = pendingPlays.slice(-e.plays.length);
          for (const pl of trickPlays) {
            if (teamOfSeat(pl.seat) === teamOfSeat(e.winner)) pl.trickWin = true;
          }
        }
        if (e.type === 'trump_set') {
          // Hand snapshot at decision time (pre-pickup for the dealer).
          pending = {
            features: handFeatures(game.hands[e.maker], e.suit, e.maker, game.dealer, game.bidRound),
          };
          calls += 1;
        }
        if (e.type === 'hand_score') {
          if (pending) {
            learning.record(pending.features, e.result, e.points, false, e.alone);
            pending = null;
          }
          for (const pl of pendingPlays) {
            const team = teamOfSeat(pl.seat);
            const delta = team === e.scoringTeam ? e.points : -e.points;
            learning.recordPlay(pl.bucket, pl.trickWin, delta, false);
          }
          if (pendingDiscard) {
            const team = teamOfSeat(pendingDiscard.seat);
            const delta = team === e.scoringTeam ? e.points : -e.points;
            learning.recordDiscard(pendingDiscard.bucket, delta, false);
          }
          pendingPlays = [];
          pendingDiscard = null;
          hands += 1;
          if (e.result === 'euchred') euchres += 1;
          if (e.result === 'march' || e.result === 'alone_march') marches += 1;
        }
      }
    }
  }
  await learning.flush();
  return { games: n, hands, calls, euchres, marches, buckets: learning.cache.size };
}
