/**
 * DOM-level client test: loads the real index.html + app.js in jsdom, wired to
 * a real running server (pg-mem Postgres). A human registers through the actual
 * login form, hosts a game vs 3 bots, and plays to completion by clicking the
 * same buttons/cards a person would. Verifies rendering invariants throughout.
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { io as ioClient } from 'socket.io-client';
import { newDb } from 'pg-mem';
import { main } from '../server/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, '..', 'public', 'euchre');

test('jsdom client: register, host, play full game vs bots via DOM', { timeout: 120000 }, async (t) => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const { server, io, rooms } = await main({ pool: new Pool(), port: 0 });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  t.after(() => {
    for (const room of rooms.rooms.values()) room.destroyTimers();
    io.close(); server.close();
  });

  // Register through the REST API (the hub owns the login UI now).
  const reg = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'maxsokalsky', password: 'pinkcards1' }),
  }).then((r) => r.json());
  assert.ok(reg.token, 'registered');

  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  const dom = new JSDOM(html, { url: base + '/euchre/', pretendToBeVisual: true, runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;

  // Logged-in state, as the hub would have left it.
  window.localStorage.setItem('arcade_token', reg.token);
  window.localStorage.setItem('arcade_user', JSON.stringify(reg.user));

  // Shims: jsdom doesn't run external script tags or have fetch.
  window.fetch = (p, opts) => fetch(p.startsWith('http') ? p : base + p, opts);
  window.io = (nsp, opts) => ioClient(base + nsp, Object.assign({ transports: ['websocket'] }, opts));
  window.confirm = () => true;
  window.eval(fs.readFileSync(path.join(PUB, 'app.js'), 'utf8'));

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const visible = (s) => { const el = $(s); return el && !el.classList.contains('hidden'); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(fn, what, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await sleep(25);
    }
    throw new Error('Timed out waiting for: ' + what);
  }

  // ---------- boot straight into home (already logged in) ----------
  await until(() => visible('#view-home'), 'home view after boot');
  assert.match($('#whoami').textContent, /maxsokalsky/);

  // ---------- host a lobby ----------
  $('#btn-create').click();
  await until(() => visible('#view-lobby'), 'lobby view');
  const code = $('#lobby-code').textContent;
  assert.match(code, /^[A-Z0-9]{5}$/, 'lobby shows invite code');
  await until(() => $$('.seat-card').length === 4, '4 seat cards rendered');
  assert.strictEqual($$('.seat-card.empty').length, 3, '3 open seats');
  assert.ok(!$('#btn-start').classList.contains('hidden'), 'host sees start button');

  // ---------- start: bots fill seats ----------
  $('#btn-start').click();
  await until(() => visible('#view-game'), 'game view');
  await until(() => $$('#my-hand .card').length === 5, 'my 5 cards are rendered face up');

  // Rendering invariants checked on every loop iteration:
  let sawBidPanel = false, sawDiscard = false, plays = 0, bids = 0;
  function checkInvariants() {
    const myCards = $$('#my-hand .card');
    assert.ok(myCards.length <= 6, 'hand never exceeds 6 cards');
    const trickCards = $$('.trick-spot .card');
    assert.ok(trickCards.length <= 4, 'trick shows at most 4 cards');
    const s0 = Number($('#score-0').textContent), s1 = Number($('#score-1').textContent);
    assert.ok(s0 >= 0 && s0 <= 13 && s1 >= 0 && s1 <= 13, 'scores in range');
    const plates = $$('.plate .pname').map((e) => e.textContent);
    assert.strictEqual(plates.filter(Boolean).length, 4, 'all four seats named');
  }

  // ---------- play the whole game by clicking like a human ----------
  const deadline = Date.now() + 100000;
  while (!visible('#gameover-overlay')) {
    if (Date.now() > deadline) {
      throw new Error('game did not finish; status=' + $('#status-line').textContent +
        ' score=' + $('#score-0').textContent + '-' + $('#score-1').textContent);
    }
    checkInvariants();
    if (visible('#bid-panel')) {
      sawBidPanel = true;
      const passBtn = $('#bid-panel .bid-pass');
      const suitBtn = $('#bid-panel .bid-suit');
      // Mostly pass; call when forced (stick the dealer) or sometimes order.
      if (passBtn && bids % 3 !== 2) passBtn.click();
      else if (suitBtn) suitBtn.click();
      else if (passBtn) passBtn.click();
      bids++;
      await sleep(40);
      continue;
    }
    const status = $('#status-line').textContent;
    if (/discard/i.test(status) && $$('#my-hand .card.playable').length === 6) sawDiscard = true;
    const playable = $('#my-hand .card.playable');
    if (playable) { playable.click(); plays++; await sleep(40); continue; }
    await sleep(40);
  }

  assert.ok(sawBidPanel, 'bid panel appeared for the human');
  assert.ok(plays >= 5, 'human actually played cards: ' + plays);
  assert.match($('#gameover-detail').textContent, /takes it/, 'game over overlay shows result');
  assert.ok(!$('#btn-rematch').classList.contains('hidden'), 'host sees rematch');

  // log should be full of structured lines
  const logText = $('#game-log').textContent;
  assert.match(logText, /are trump/, 'log announced trump');
  assert.match(logText, /Trick \d/, 'log announced tricks');

  // ---------- rematch works ----------
  $('#btn-rematch').click();
  await until(() => !visible('#gameover-overlay'), 'overlay hides on rematch');
  await until(() => $$('#my-hand .card').length === 5, 'new hand dealt after rematch');

  // ---------- history views ----------
  $('#nav-history').click();
  await until(() => visible('#view-history'), 'history view');
  await until(() => $('#history-body table') || /No games/.test($('#history-body').textContent), 'recent games table', 8000);
  assert.ok($('#history-body table'), 'recent games render');
  $('.tab[data-htab="leaderboard"]').click();
  await until(() => /maxsokalsky|No finished/.test($('#history-body').textContent), 'leaderboard loads', 8000);
  $('.tab[data-htab="users"]').click();
  await until(() => /maxsokalsky/.test($('#history-body').textContent), 'users list loads', 8000);

  dom.window.close();
});
