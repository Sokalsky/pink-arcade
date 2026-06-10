/**
 * End-to-end test: boots the real server with a pg-mem Postgres (exercising the
 * exact SQL used in production), registers two users over HTTP, connects two
 * Socket.IO clients, creates a lobby, seats both humans + 2 bots, and plays a
 * complete game to 10 points with humans acting through the socket API.
 */
import test from 'node:test';
import assert from 'node:assert';
import { io as ioClient } from 'socket.io-client';
import { newDb } from 'pg-mem';
import { main } from '../server/index.js';
import { chooseAction } from '../server/euchre/bot.js';

function post(base, path, body, token) {
  return fetch(base + path, {
    method: 'POST',
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      token ? { Authorization: 'Bearer ' + token } : {}
    ),
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
function get(base, path, token) {
  return fetch(base + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}

test('full multiplayer game over HTTP + websockets with Postgres SQL', { timeout: 120000 }, async (t) => {
  // Speed up room pacing for the test.
  process.env.NODE_ENV = 'test';
  
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const { server, io, rooms } = await main({ pool: new Pool(), port: 0 });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  t.after(() => {
    for (const room of rooms.rooms.values()) room.destroyTimers();
    io.close(); server.close();
  });

  // ---------- auth ----------
  const bad = await post(base, '/api/register', { username: 'x', password: 'short' });
  assert.strictEqual(bad.status, 400);

  const r1 = await post(base, '/api/register', { username: 'max', password: 'hunter22' });
  assert.strictEqual(r1.status, 200);
  assert.ok(r1.body.token);

  const dup = await post(base, '/api/register', { username: 'max', password: 'hunter22' });
  assert.strictEqual(dup.status, 409);

  const r2 = await post(base, '/api/register', { username: 'gigi', password: 'hunter22' });
  assert.strictEqual(r2.status, 200);

  const badLogin = await post(base, '/api/login', { username: 'max', password: 'wrong' });
  assert.strictEqual(badLogin.status, 401);
  const goodLogin = await post(base, '/api/login', { username: 'max', password: 'hunter22' });
  assert.strictEqual(goodLogin.status, 200);

  const me = await get(base, '/api/me', r1.body.token);
  assert.strictEqual(me.body.user.username, 'max');

  // ---------- sockets ----------
  function connect(token) {
    return new Promise((resolve, reject) => {
      const s = ioClient(base + '/euchre', { auth: { token }, transports: ['websocket'] });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
  }
  const emit = (s, ev, payload) => new Promise((resolve) => s.emit(ev, payload, resolve));

  // No token -> rejected
  await assert.rejects(connect('nope'));

  const sMax = await connect(r1.body.token);
  const sGigi = await connect(r2.body.token);

  const states = { max: null, gigi: null };
  const gameOverSeen = { max: false, gigi: false };
  let illegalStateSeen = null;
  for (const [name, s] of [['max', sMax], ['gigi', sGigi]]) {
    s.on('room:update', (u) => {
      states[name] = u;
      if (u.game) {
        // Redaction invariant: clients must never receive other players' hands.
        if (u.game.hands !== undefined || u.game.kitty !== undefined) {
          illegalStateSeen = 'leaked hands/kitty';
        }
        if (u.game.phase === 'game_over') gameOverSeen[name] = true;
      }
    });
    s.on('game:events', (events) => {
      for (const e of events) {
        if (e.type === 'hand_start' && e.hands) illegalStateSeen = 'hand_start leaked all hands';
      }
    });
  }

  const created = await emit(sMax, 'lobby:create', {});
  assert.ok(created.ok, created.error);
  const code = created.code;
  assert.match(code, /^[A-Z0-9]{5}$/);

  const joinBad = await emit(sGigi, 'lobby:join', { code: 'ZZZZZ' });
  assert.strictEqual(joinBad.ok, false);

  const joined = await emit(sGigi, 'lobby:join', { code });
  assert.ok(joined.ok, joined.error);

  // Gigi moves to seat 2 so max+gigi are partners (teams: 0&2 vs 1&3)
  const sat = await emit(sGigi, 'lobby:sit', { seat: 2 });
  assert.ok(sat.ok, sat.error);

  // Non-host cannot start or add bots
  const notHost = await emit(sGigi, 'lobby:start', {});
  assert.strictEqual(notHost.ok, false);

  const started = await emit(sMax, 'lobby:start', {});
  assert.ok(started.ok, started.error);

  // ---------- play the game ----------
  // Humans act whenever it's their turn, using the bot brain to pick moves.
  async function pump(name, socket) {
    const u = states[name];
    if (!u || !u.game || u.mySeat == null) return false;
    const g = u.game;
    if (g.turn !== u.mySeat || g.myActions.length === 0) return false;
    const action = chooseAction(g, u.mySeat);
    const res = await emit(socket, 'game:action', { action });
    if (!res.ok) {
      // Acceptable race: state changed under us; retry on next loop.
      return false;
    }
    return true;
  }

  const deadline = Date.now() + 110000;
  while (!(gameOverSeen.max && gameOverSeen.gigi)) {
    if (Date.now() > deadline) {
      const g = states.max && states.max.game;
      throw new Error('Game did not finish in time; phase=' + (g && g.phase) +
        ' turn=' + (g && g.turn) + ' scores=' + (g && JSON.stringify(g.scores)));
    }
    if (illegalStateSeen) throw new Error(illegalStateSeen);
    await pump('max', sMax);
    await pump('gigi', sGigi);
    await new Promise((r) => setTimeout(r, 60));
  }

  const finalScores = states.max.game.scores;
  assert.ok(Math.max(...finalScores) >= 10, 'someone reached 10: ' + finalScores);
  assert.ok(Math.min(...finalScores) < 10);

  // Turn order was enforced by the server: trying to act now (game over) fails.
  const lateAction = await emit(sMax, 'game:action', { action: { type: 'pass' } });
  assert.strictEqual(lateAction.ok, false);

  // ---------- DB assertions: users and games are logged ----------
  const users = await get(base, '/api/euchre/users', r1.body.token);
  assert.deepStrictEqual(users.body.users.map((u) => u.username).sort(), ['gigi', 'max']);

  const recent = await get(base, '/api/euchre/games/recent');
  assert.strictEqual(recent.body.games.length, 1);
  const game = recent.body.games[0];
  assert.strictEqual(game.status, 'finished');
  assert.strictEqual(game.players.length, 4);
  assert.strictEqual(game.players.filter((p) => p.is_bot).length, 2);
  assert.ok(game.winning_team === 0 || game.winning_team === 1);
  assert.ok(Math.max(game.team0_score, game.team1_score) >= 10);
  assert.ok(game.hands_played >= 5, 'a game to 10 takes at least 5 hands');

  const mine = await get(base, '/api/euchre/games/mine', r2.body.token);
  assert.strictEqual(mine.body.games.length, 1);

  const detail = await get(base, '/api/euchre/games/' + game.id, r1.body.token);
  const events = detail.body.game.events;
  assert.ok(events.length > 50, 'full event log persisted: ' + events.length);
  const types = new Set(events.map((e) => e.event_type));
  for (const required of ['hand_start', 'bid', 'trump_set', 'card_played', 'trick_complete', 'hand_score', 'game_over']) {
    assert.ok(types.has(required), 'event log contains ' + required);
  }
  // Event log hand_start DOES contain full hands (server-side audit log).
  const hs = events.find((e) => e.event_type === 'hand_start');
  const payload = typeof hs.payload === 'string' ? JSON.parse(hs.payload) : hs.payload;
  assert.ok(Array.isArray(payload.hands) && payload.hands.length === 4);

  const lb = await get(base, '/api/euchre/leaderboard');
  assert.strictEqual(lb.body.leaderboard.length, 2);
  const winners = lb.body.leaderboard.filter((u) => u.wins === 1);
  // max & gigi were partners: both won or both lost together
  assert.ok(winners.length === 0 || winners.length === 2);

  sMax.close();
  sGigi.close();
});

test('disconnect: bot auto-plays for absent player; reconnect restores state', { timeout: 60000 }, async (t) => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const { server, io, rooms } = await main({ pool: new Pool(), port: 0 });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  t.after(() => {
    for (const room of rooms.rooms.values()) room.destroyTimers();
    io.close(); server.close();
  });

  const a = await post(base, '/api/register', { username: 'hosty', password: 'hunter22' });
  const b = await post(base, '/api/register', { username: 'flaky', password: 'hunter22' });

  function connect(token) {
    return new Promise((resolve, reject) => {
      const s = ioClient(base + '/euchre', { auth: { token }, transports: ['websocket'] });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
  }
  const emit = (s, ev, payload) => new Promise((resolve) => s.emit(ev, payload, resolve));

  const sA = await connect(a.body.token);
  let sB = await connect(b.body.token);
  let stateA = null;
  sA.on('room:update', (u) => { stateA = u; });

  const created = await emit(sA, 'lobby:create', {});
  await emit(sB, 'lobby:join', { code: created.code });
  const started = await emit(sA, 'lobby:start', {});
  assert.ok(started.ok, started.error);

  // B vanishes mid-game.
  sB.close();

  // A plays along (with the bot brain); the server must auto-play B's turns
  // (EUCHRE_FAST shrinks the disconnect-autoplay timer to 300ms).
  const targetHand = 3;
  const deadline = Date.now() + 50000;
  while (!(stateA && stateA.game && (stateA.game.handNumber >= targetHand || stateA.game.phase === 'game_over'))) {
    if (Date.now() > deadline) {
      throw new Error('stalled: ' + JSON.stringify(stateA && stateA.game && {
        phase: stateA.game.phase, turn: stateA.game.turn, hand: stateA.game.handNumber,
      }));
    }
    if (stateA && stateA.game && stateA.game.turn === stateA.mySeat && stateA.game.myActions.length) {
      await emit(sA, 'game:action', { action: chooseAction(stateA.game, stateA.mySeat) });
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  // B's seat should be flagged disconnected but still in the game.
  const bSeat = stateA.lobby.seats.find((s) => s.name === 'flaky');
  assert.ok(bSeat, 'flaky still seated');
  assert.strictEqual(bSeat.connected, false, 'flaky marked away');

  // B reconnects: lands straight back in the game with their seat and hand.
  // (Listener attached before connecting — same as the real client.)
  let stateB = null;
  sB = ioClient(base + '/euchre', { auth: { token: b.body.token }, transports: ['websocket'] });
  sB.on('room:update', (u) => { stateB = u; });
  await new Promise((resolve, reject) => { sB.on('connect', resolve); sB.on('connect_error', reject); });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(stateB && stateB.game, 'reconnect delivered game state');
  assert.strictEqual(stateB.mySeat, bSeat.seat, 'same seat after reconnect');
  assert.ok(Array.isArray(stateB.game.hand), 'sees own hand again');
  const bSeatNow = stateB.lobby.seats.find((s) => s.name === 'flaky');
  assert.strictEqual(bSeatNow.connected, true, 'marked connected again');

  sA.close(); sB.close();
});
