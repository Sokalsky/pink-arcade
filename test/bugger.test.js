/**
 * Bugger Bridge smoke test against the merged server:
 * register -> connect to /bugger namespace with JWT -> create room (identity
 * comes from the account, not the client) -> add 2 AI -> ready -> start round
 * -> bid -> play through the first trick. Also checks the BB REST API and
 * that BB rows landed in (pg-mem) Postgres.
 */
import test from 'node:test';
import assert from 'node:assert';
import { io as ioClient } from 'socket.io-client';
import { newDb } from 'pg-mem';
import { main } from '../server/index.js';

test('bugger bridge: lobby, bidding, first trick over /bugger namespace', { timeout: 90000 }, async (t) => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const { server, io, rooms } = await main({ pool, port: 0 });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  t.after(() => {
    for (const room of rooms.rooms.values()) room.destroyTimers();
    io.close(); server.close();
  });

  const reg = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bb_max', password: 'hunter22' }),
  }).then((r) => r.json());
  assert.ok(reg.token);
  const myId = 'user-' + reg.user.id;

  // No token -> namespace rejects
  await assert.rejects(new Promise((res, rej) => {
    const s = ioClient(base + '/bugger', { auth: { token: 'bad' }, transports: ['websocket'] });
    s.on('connect', res); s.on('connect_error', (e) => { s.close(); rej(e); });
  }));

  const s = ioClient(base + '/bugger', { auth: { token: reg.token }, transports: ['websocket'] });
  await new Promise((res, rej) => { s.on('connect', res); s.on('connect_error', rej); });

  const state = {
    room: null, hand: [], trick: [], currentBidder: null, currentPlayer: null,
    biddingComplete: false, playStarted: false, tricksComplete: 0, errors: [],
  };
  s.on('roomUpdate', (r) => { state.room = r; });
  s.on('errorMessage', (m) => { state.errors.push(m); });
  s.on('roundStarted', (d) => { if (d.hands && d.hands[myId]) state.hand = d.hands[myId]; });
  s.on('startBidding', (d) => { state.currentBidder = d.currentBidder; });
  s.on('biddingTurn', (d) => { state.currentBidder = d.currentBidder; });
  s.on('biddingComplete', () => { state.biddingComplete = true; state.currentBidder = null; });
  s.on('startPlay', (d) => { state.playStarted = true; state.currentPlayer = d.currentPlayer; });
  s.on('turnUpdate', (d) => { state.currentPlayer = d.currentPlayer; });
  s.on('cardPlayed', (d) => { state.trick = d.trick; });
  s.on('handUpdate', (h) => { if (h[myId]) state.hand = h[myId]; });
  s.on('trickComplete', () => { state.tricksComplete += 1; state.trick = []; });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(fn, what, ms = 20000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await sleep(40);
    }
    throw new Error('Timed out: ' + what + ' | errors=' + JSON.stringify(state.errors));
  }

  // ---------- lobby ----------
  s.emit('createRoom', { roomCode: 'TEST1' });
  await until(() => state.room && state.room.players.length === 1, 'room created');
  assert.strictEqual(state.room.players[0].name, 'bb_max', 'identity from account');
  assert.strictEqual(state.room.players[0].id, myId, 'stable user- id enforced by server');

  s.emit('addAI', { roomCode: 'TEST1' });
  s.emit('addAI', { roomCode: 'TEST1' });
  await until(() => state.room.players.length === 3, '2 AI added');
  assert.strictEqual(state.room.players.filter((p) => p.isAI).length, 2);

  s.emit('toggleReady', { roomCode: 'TEST1', playerId: myId, ready: true });
  await sleep(150);
  s.emit('startRound', { roomCode: 'TEST1' });

  // ---------- round start: 3 players -> 17 cards each ----------
  await until(() => state.hand.length > 0, 'received my hand');
  assert.strictEqual(state.hand.length, 17, '3-player game deals 17 cards');

  // ---------- bidding ----------
  await until(() => state.currentBidder !== null || state.biddingComplete, 'bidding starts');
  const bidDeadline = Date.now() + 30000;
  while (!state.biddingComplete) {
    if (Date.now() > bidDeadline) throw new Error('bidding never completed; errors=' + JSON.stringify(state.errors));
    if (state.currentBidder === myId) {
      s.emit('makeBid', { roomCode: 'TEST1', playerId: myId, bid: 1 });
      state.currentBidder = null; // wait for server echo
    }
    await sleep(60);
  }

  // ---------- play one full trick ----------
  await until(() => state.playStarted, 'play phase starts');
  const trickDeadline = Date.now() + 30000;
  while (state.tricksComplete < 1) {
    if (Date.now() > trickDeadline) throw new Error('first trick never completed; errors=' + JSON.stringify(state.errors));
    if (state.currentPlayer === myId && state.hand.length > 0) {
      // follow suit if possible
      const lead = state.trick.length > 0 ? state.trick[0].card.suit : null;
      const follow = lead ? state.hand.filter((c) => c.suit === lead) : state.hand;
      const card = (follow.length ? follow : state.hand)[0];
      s.emit('playCard', { roomCode: 'TEST1', playerId: myId, card });
      state.currentPlayer = null;
    }
    await sleep(60);
  }
  assert.strictEqual(state.tricksComplete, 1, 'one trick completed');
  assert.strictEqual(state.errors.length, 0, 'no server errors: ' + JSON.stringify(state.errors));

  // ---------- BB REST + database ----------
  const stats = await fetch(base + '/api/bugger/stats').then((r) => r.json());
  assert.ok(stats, 'stats endpoint responds');

  const players = await pool.query("SELECT id, name, is_ai FROM players ORDER BY id");
  const me = players.rows.find((p) => p.id === myId);
  assert.ok(me, 'my player row exists in BB players table');
  assert.strictEqual(me.name, 'bb_max');

  const games = await pool.query('SELECT id, room_code, player_count FROM games');
  assert.strictEqual(games.rows.length, 1, 'BB game logged');
  assert.strictEqual(games.rows[0].room_code, 'TEST1');

  const plays = await pool.query('SELECT COUNT(*) AS n FROM card_plays');
  assert.ok(Number(plays.rows[0].n) >= 3, 'card plays logged with context: ' + plays.rows[0].n);

  // Euchre tables coexist in the same database
  const eu = await pool.query('SELECT COUNT(*) AS n FROM euchre_games');
  assert.strictEqual(Number(eu.rows[0].n), 0);

  s.close();
});
