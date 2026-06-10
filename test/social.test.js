/**
 * Friends, invites, presence, pause/resume, and restart-persistence.
 */
import test from 'node:test';
import assert from 'node:assert';
import { io as ioClient } from 'socket.io-client';
import { newDb } from 'pg-mem';
import { main } from '../server/index.js';
import { chooseAction } from '../server/euchre/bot.js';

function connect(base, nsp, token) {
  return new Promise((resolve, reject) => {
    const s = ioClient(base + nsp, { auth: { token }, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
const emit = (s, ev, payload) => new Promise((r) => s.emit(ev, payload, r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function register(base, username) {
  const r = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'hunter22' }),
  }).then((x) => x.json());
  assert.ok(r.token, 'registered ' + username);
  return r;
}
function api(base, path, token, opts = {}) {
  return fetch(base + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}

test('friends, invites, presence, pause/resume, restart persistence', { timeout: 120000 }, async (t) => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const srv1 = await main({ pool, port: 0 });
  const base = 'http://127.0.0.1:' + srv1.server.address().port;
  const cleanup1 = () => {
    srv1.rooms.shutdown();
    srv1.io.close(); srv1.server.close();
  };

  const max = await register(base, 'max');
  const gigi = await register(base, 'gigi');
  const randa = await register(base, 'rando');

  // ---------- friends: request + accept ----------
  let r = await api(base, '/api/friends/request', max.token, { method: 'POST', body: { username: 'nobody' } });
  assert.strictEqual(r.status, 404);
  r = await api(base, '/api/friends/request', max.token, { method: 'POST', body: { username: 'max' } });
  assert.strictEqual(r.status, 400, 'cannot friend yourself');
  r = await api(base, '/api/friends/request', max.token, { method: 'POST', body: { username: 'gigi' } });
  assert.strictEqual(r.status, 200);
  r = await api(base, '/api/friends/request', max.token, { method: 'POST', body: { username: 'gigi' } });
  assert.strictEqual(r.status, 409, 'duplicate request rejected');

  r = await api(base, '/api/friends', gigi.token);
  assert.strictEqual(r.body.incoming.length, 1);
  assert.strictEqual(r.body.incoming[0].username, 'max');
  await api(base, '/api/friends/respond', gigi.token, {
    method: 'POST', body: { requestId: r.body.incoming[0].id, accept: true },
  });
  r = await api(base, '/api/friends', max.token);
  assert.strictEqual(r.body.friends.length, 1);
  assert.strictEqual(r.body.friends[0].username, 'gigi');
  assert.strictEqual(r.body.friends[0].online, false, 'gigi has no sockets yet');

  // Reciprocal request auto-accepts
  await api(base, '/api/friends/request', randa.token, { method: 'POST', body: { username: 'max' } });
  r = await api(base, '/api/friends/request', max.token, { method: 'POST', body: { username: 'rando' } });
  assert.strictEqual(r.body.accepted, true, 'reciprocal request auto-accepted');

  // ---------- presence ----------
  const gigiHub = await connect(base, '/hub', gigi.token);
  await sleep(100);
  r = await api(base, '/api/friends', max.token);
  assert.strictEqual(r.body.friends.find((f) => f.username === 'gigi').online, true, 'gigi now online');

  // ---------- invites ----------
  const sMax = await connect(base, '/euchre', max.token);
  const created = await emit(sMax, 'lobby:create', {});
  assert.ok(created.ok);
  const code = created.code;

  // Inviting a non-friend fails (rando unfriends first)
  r = await api(base, '/api/friends', randa.token);
  await api(base, '/api/friends/' + r.body.friends[0].friendshipId, randa.token, { method: 'DELETE' });
  r = await api(base, '/api/invites', max.token, {
    method: 'POST', body: { toUserId: randa.user.id, game: 'euchre', roomCode: code },
  });
  assert.strictEqual(r.status, 403, 'cannot invite non-friend');

  // Friend invite: gigi gets a live push on her hub socket
  const livePush = new Promise((resolve) => gigiHub.once('invite:new', resolve));
  r = await api(base, '/api/invites', max.token, {
    method: 'POST', body: { toUserId: gigi.user.id, game: 'euchre', roomCode: code },
  });
  assert.strictEqual(r.status, 200);
  const inv = await livePush;
  assert.strictEqual(inv.from, 'max');
  assert.strictEqual(inv.roomCode, code);

  r = await api(base, '/api/invites', gigi.token);
  assert.strictEqual(r.body.invites.length, 1);

  // Bad room rejected
  r = await api(base, '/api/invites', max.token, {
    method: 'POST', body: { toUserId: gigi.user.id, game: 'euchre', roomCode: 'XXXXX' },
  });
  assert.strictEqual(r.status, 404);

  // Gigi joins via the invite code
  const sGigi = await connect(base, '/euchre', gigi.token);
  const joined = await emit(sGigi, 'lobby:join', { code });
  assert.ok(joined.ok);
  await api(base, '/api/invites/' + (await api(base, '/api/invites', gigi.token)).body.invites[0].id + '/dismiss',
    gigi.token, { method: 'POST' });
  r = await api(base, '/api/invites', gigi.token);
  assert.strictEqual(r.body.invites.length, 0, 'invite dismissed');

  // ---------- start game; pause freezes the bots ----------
  let stateMax = null;
  let stateGigi = null;
  sMax.on('room:update', (u) => { stateMax = u; });
  sGigi.on('room:update', (u) => { stateGigi = u; });
  async function pumpHumans() {
    if (stateMax && stateMax.game && stateMax.game.turn === stateMax.mySeat && stateMax.game.myActions.length) {
      await emit(sMax, 'game:action', { action: chooseAction(stateMax.game, stateMax.mySeat) });
    }
    if (stateGigi && stateGigi.game && stateGigi.game.turn === stateGigi.mySeat && stateGigi.game.myActions.length) {
      await emit(sGigi, 'game:action', { action: chooseAction(stateGigi.game, stateGigi.mySeat) });
    }
  }
  await emit(sMax, 'lobby:start', {});
  await sleep(300);
  assert.ok(stateMax.game, 'game started');

  const pauseRes = await emit(sMax, 'game:pause', {});
  assert.ok(pauseRes.ok, pauseRes.error);
  await sleep(100);
  assert.strictEqual(stateMax.lobby.paused, true, 'state shows paused');
  const frozenHand = stateMax.game.handNumber;
  const frozenTurn = stateMax.game.turn;
  const frozenCounts = JSON.stringify(stateMax.game.handCounts);
  await sleep(600); // EUCHRE_FAST bots act in ~2ms — long enough to prove frozen
  assert.strictEqual(JSON.stringify(stateMax.game.handCounts), frozenCounts, 'no cards moved while paused');
  assert.strictEqual(stateMax.game.turn, frozenTurn, 'turn did not advance while paused');

  // Actions rejected while paused
  if (stateMax.mySeat === stateMax.game.turn && stateMax.game.myActions.length) {
    const res = await emit(sMax, 'game:action', { action: stateMax.game.myActions[0] });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /paused/i);
  }

  // active-games shows it paused
  r = await api(base, '/api/active-games', max.token);
  const mine = r.body.active.find((g) => g.game === 'euchre' && g.code === code);
  assert.ok(mine, 'active game listed');
  assert.strictEqual(mine.status, 'paused');

  // ---------- resume: game moves again ----------
  await emit(sMax, 'game:resume', {});
  const moveDeadline = Date.now() + 10000;
  while (JSON.stringify(stateMax.game.handCounts) === frozenCounts && stateMax.game.handNumber === frozenHand) {
    if (Date.now() > moveDeadline) throw new Error('game did not move after resume');
    await pumpHumans();
    await sleep(50);
  }

  // ---------- restart persistence: new server on the same DB ----------
  await sleep(300); // let the last state save land
  sMax.close(); sGigi.close(); gigiHub.close();
  cleanup1();
  await sleep(200);

  const srv2 = await main({ pool, port: 0 });
  const base2 = 'http://127.0.0.1:' + srv2.server.address().port;
  t.after(() => {
    srv2.rooms.shutdown();
    srv2.io.close(); srv2.server.close();
  });

  assert.ok(srv2.rooms.rooms.has(code), 'room restored after restart');
  const restored = srv2.rooms.rooms.get(code);
  assert.strictEqual(restored.paused, true, 'restored game is paused');
  assert.strictEqual(restored.status, 'playing');

  // Max reconnects on the new server, sees his game, resumes, and it finishes.
  // (Listener attached before connecting, like the real client.)
  let s2state = null;
  const sMax2 = ioClient(base2 + '/euchre', { auth: { token: max.token }, transports: ['websocket'] });
  sMax2.on('room:update', (u) => { s2state = u; });
  await new Promise((res, rej) => { sMax2.on('connect', res); sMax2.on('connect_error', rej); });
  await sleep(200);
  assert.ok(s2state && s2state.game, 'rejoined restored game');
  assert.ok(Array.isArray(s2state.game.hand), 'sees own hand after restore');

  await emit(sMax2, 'game:resume', {});
  const endDeadline = Date.now() + 60000;
  while (!(s2state.game && s2state.game.phase === 'game_over')) {
    if (Date.now() > endDeadline) {
      throw new Error('restored game did not finish; phase=' + s2state.game.phase +
        ' turn=' + s2state.game.turn + ' scores=' + JSON.stringify(s2state.game.scores));
    }
    if (s2state.game.turn === s2state.mySeat && s2state.game.myActions.length) {
      await emit(sMax2, 'game:action', { action: chooseAction(s2state.game, s2state.mySeat) });
    }
    await sleep(40);
  }
  assert.ok(Math.max(...s2state.game.scores) >= 10, 'restored game played to completion');

  // Finished game cleared its saved state
  await sleep(300);
  const saved = await pool.query('SELECT room_code FROM euchre_game_state');
  assert.ok(!saved.rows.some((row) => row.room_code === code), 'saved state cleaned up after finish');

  sMax2.close();
});
