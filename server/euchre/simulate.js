/**
 * Headless Euchre self-play: pure engine, no sockets, thousands of games a
 * minute. Every completed hand feeds the bid-learning table, so the "hard"
 * bots' bidding sharpens with each batch (and keeps learning from real games).
 */
import { EuchreGame } from './engine.js';
import { chooseAction } from './bot.js';
import { handFeatures } from './learning.js';

export async function simulateGames(n, learning, { difficulty = 'hard', exploration = 0.25 } = {}) {
  let hands = 0, euchres = 0, marches = 0, calls = 0;
  const opts = { difficulty, learning, features: handFeatures };
  for (let g = 0; g < n; g++) {
    const game = new EuchreGame({});
    game.startHand();
    let pending = null;
    let guard = 0;
    while (game.phase !== 'game_over') {
      if (++guard > 5000) throw new Error('simulated game did not terminate');
      if (game.phase === 'hand_over') { game.startHand(); continue; }
      const seat = game.turn;
      const view = game.viewFor(seat);
      let action = chooseAction(view, seat, opts);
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
      for (const e of events) {
        if (e.type === 'trump_set') {
          // Hand snapshot at decision time (pre-pickup for the dealer).
          pending = {
            features: handFeatures(game.hands[e.maker], e.suit, e.maker, game.dealer, game.bidRound),
          };
          calls += 1;
        }
        if (e.type === 'hand_score' && pending) {
          learning.record(pending.features, e.result, e.points, false);
          hands += 1;
          if (e.result === 'euchred') euchres += 1;
          if (e.result === 'march' || e.result === 'alone_march') marches += 1;
          pending = null;
        }
      }
    }
  }
  await learning.flush();
  return { games: n, hands, calls, euchres, marches, buckets: learning.cache.size };
}
