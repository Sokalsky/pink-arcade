'use strict';
/* Euchre client. Renders everything from server state — the server is
 * authoritative; this file is presentation + input only. */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const SUIT_SYM = { S: '♠', H: '♥', C: '♣', D: '♦' };
const SUIT_NAME = { S: 'Spades', H: 'Hearts', C: 'Clubs', D: 'Diamonds' };
const RED = { H: true, D: true };
const TEAM_NAME = ['Blossom', 'Berry'];
const TEAM_EMOJI = ['\u{1F338}', '\u{1FAD0}'];

const state = {
  token: localStorage.getItem('arcade_token') || null,
  user: JSON.parse(localStorage.getItem('arcade_user') || 'null'),
  socket: null,
  room: null,       // latest room:update {lobby, game, mySeat}
  frozenTrick: null, // {plays, winner} shown briefly after trick completes
  frozenTimer: null,
  bidAlone: false,
  lastBids: {},
  animateDeal: false,
  shownTrick: new Set(),
  view: 'auth',
};

// ---------------- helpers ----------------
function show(view) {
  state.view = view;
  for (const v of ['auth', 'home', 'lobby', 'game', 'history']) {
    $('#view-' + v).classList.toggle('hidden', v !== view);
  }
  $('#topnav').classList.toggle('hidden', view === 'auth');
  document.body.classList.toggle('in-game', view === 'game');
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      state.token ? { Authorization: 'Bearer ' + state.token } : {}
    ),
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || ('Request failed (' + res.status + ')'));
  return body;
}

function emit(event, payload) {
  return new Promise((resolve) => state.socket.emit(event, payload, resolve));
}

function cardEl(card, opts = {}) {
  const el = document.createElement('div');
  if (!card) { // face-down
    el.className = 'card back' + (opts.size ? ' ' + opts.size : '');
    return el;
  }
  el.className = 'card ' + (RED[card.suit] ? 'red' : 'black') + (opts.size ? ' ' + opts.size : '');
  el.dataset.cardId = card.id;
  el.innerHTML =
    '<div class="corner">' + card.rank + '<small>' + SUIT_SYM[card.suit] + '</small></div>' +
    '<div class="pip">' + SUIT_SYM[card.suit] + '</div>';
  return el;
}

function seatName(seat) {
  const s = state.room && state.room.lobby.seats[seat];
  return s && s.kind !== 'open' ? s.name : 'Seat ' + (seat + 1);
}
function isMe(seat) { return state.room && state.room.mySeat === seat; }
function posOf(seat) {
  const my = state.room && state.room.mySeat != null ? state.room.mySeat : 0;
  return ['south', 'west', 'north', 'east'][(seat - my + 4) % 4];
}

// ---------------- auth ----------------
let authMode = 'login';
$$('.tabs .tab[data-tab]').forEach((tab) => tab.addEventListener('click', () => {
  authMode = tab.dataset.tab;
  $$('.tabs .tab[data-tab]').forEach((t) => t.classList.toggle('active', t === tab));
  $('#auth-submit').textContent = authMode === 'login' ? 'Log in' : 'Create account';
  $('#auth-password').autocomplete = authMode === 'login' ? 'current-password' : 'new-password';
}));

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#auth-error').textContent = '';
  try {
    const body = {
      username: $('#auth-username').value.trim(),
      password: $('#auth-password').value,
    };
    const data = await api('/api/' + (authMode === 'login' ? 'login' : 'register'), { method: 'POST', body });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('arcade_token', data.token);
    localStorage.setItem('arcade_user', JSON.stringify(data.user));
    enterApp();
  } catch (err) {
    $('#auth-error').textContent = err.message;
  }
});

function logout() {
  localStorage.removeItem('arcade_token');
  localStorage.removeItem('arcade_user');
  if (state.socket) state.socket.disconnect();
  state.token = null; state.user = null; state.socket = null; state.room = null;
  window.location.href = '/'; // back to the arcade hub
}
$('#nav-logout').addEventListener('click', logout);

// ---------------- socket ----------------
function connectSocket() {
  if (state.socket) state.socket.disconnect();
  const socket = io('/euchre', { auth: { token: state.token } });
  state.socket = socket;

  socket.on('connect_error', (err) => {
    if (/auth/i.test(err.message)) logout();
  });

  socket.on('connect', () => {
    // Deep link: /euchre/?join=CODE (from invites / resume buttons)
    const params = new URLSearchParams(window.location.search);
    const code = params.get('join');
    if (code) {
      history.replaceState(null, '', '/euchre/');
      socket.emit('lobby:join', { code: code.toUpperCase() }, (res) => {
        if (!res.ok) toast(res.error);
      });
    }
  });

  socket.on('invite:new', (inv) => {
    if (inv.game === 'euchre' && state.room && state.room.lobby.code === inv.roomCode) return;
    showInvitePop(inv);
  });

  socket.on('room:update', (update) => {
    state.room = update;
    renderRoom();
  });

  socket.on('game:events', (events) => handleEvents(events));

  socket.on('chat:message', (msg) => {
    const p = document.createElement('p');
    const from = document.createElement('span');
    from.className = 'from';
    from.textContent = msg.from + ': ';
    p.appendChild(from);
    p.appendChild(document.createTextNode(msg.text));
    $('#chat-messages').appendChild(p);
    $('#chat-messages').scrollTop = 1e9;
  });
}

// ---------------- home ----------------
function enterApp() {
  $('#whoami').textContent = state.user.username;
  $$('.me-name').forEach((el) => (el.textContent = state.user.username));
  connectSocket();
  show('home');
  loadMyStats();
}

async function loadMyStats() {
  try {
    const data = await api('/api/euchre/games/mine');
    const finished = data.games.filter((g) => g.status === 'finished');
    const wins = finished.filter((g) => {
      const mine = g.players.find((p) => p.user_id === state.user.id);
      return mine && g.winning_team === mine.team;
    });
    $('#my-stats').textContent = finished.length
      ? 'Your record: ' + wins.length + ' wins / ' + finished.length + ' games'
      : 'No finished games yet — host one!';
  } catch { /* non-fatal */ }
}

$('#btn-create').addEventListener('click', async () => {
  $('#home-error').textContent = '';
  const res = await emit('lobby:create', {});
  if (!res.ok) $('#home-error').textContent = res.error;
});
$('#btn-join').addEventListener('click', joinByCode);
$('#join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinByCode(); });
async function joinByCode() {
  $('#home-error').textContent = '';
  const code = $('#join-code').value.trim().toUpperCase();
  if (!code) return;
  const res = await emit('lobby:join', { code });
  if (!res.ok) $('#home-error').textContent = res.error;
}

$('#nav-play').addEventListener('click', () => {
  if (state.room) renderRoom(); else show('home');
});
$('#brand-home').addEventListener('click', () => { window.location.href = '/'; });
$('#nav-history').addEventListener('click', () => { show('history'); loadHistory('recent'); });

function showInvitePop(inv) {
  let pop = $('#invite-pop');
  if (pop) pop.remove();
  pop = document.createElement('div');
  pop.id = 'invite-pop';
  const msg = document.createElement('div');
  msg.textContent = '📨 ' + inv.from + ' invited you to ' + (inv.game === 'euchre' ? 'Euchre' : 'Bugger Bridge');
  const actions = document.createElement('div');
  actions.className = 'actions';
  const join = document.createElement('button');
  join.className = 'btn primary small';
  join.textContent = 'Join';
  join.addEventListener('click', () => {
    window.location.href = '/' + (inv.game === 'euchre' ? 'euchre' : 'bugger') + '/?join=' + encodeURIComponent(inv.roomCode);
  });
  const later = document.createElement('button');
  later.className = 'btn small ghost';
  later.textContent = 'Later';
  later.addEventListener('click', () => pop.remove());
  actions.append(join, later);
  pop.append(msg, actions);
  document.body.appendChild(pop);
  setTimeout(() => pop.remove(), 30000);
}

// ---------------- lobby ----------------
function renderRoom() {
  const r = state.room;
  if (!r) { show('home'); return; }
  if (r.lobby.status === 'waiting') { renderLobby(); show('lobby'); }
  else { renderGame(); show('game'); }
}

function renderLobby() {
  const r = state.room;
  $('#lobby-code').textContent = r.lobby.code;
  const isHost = state.user.id === r.lobby.hostUserId;
  for (const team of [0, 1]) {
    const col = $('#team-col-' + team);
    col.querySelectorAll('.seat-card').forEach((el) => el.remove());
    for (const seat of r.lobby.seats.filter((s) => s.team === team)) {
      const div = document.createElement('div');
      div.className = 'seat-card' + (seat.kind === 'open' ? ' empty' : '') + (isMe(seat.seat) ? ' me' : '');
      const who = document.createElement('div');
      const nm = document.createElement('div'); nm.className = 'who';
      const sub = document.createElement('div'); sub.className = 'sub';
      if (seat.kind === 'open') {
        nm.textContent = 'Open seat';
        sub.textContent = 'bot joins on start';
      } else {
        nm.textContent = seat.name + (isMe(seat.seat) ? ' (you)' : '');
        sub.textContent = seat.kind === 'bot' ? 'Bot' :
          (seat.userId === r.lobby.hostUserId ? 'Host' : 'Player') + (seat.connected ? '' : ' · away');
      }
      who.appendChild(nm); who.appendChild(sub);
      div.appendChild(who);
      const actions = document.createElement('div');
      if (seat.kind === 'open') {
        if (!isMe(seat.seat)) {
          const sit = document.createElement('button');
          sit.className = 'btn small'; sit.textContent = 'Sit here';
          sit.addEventListener('click', async () => {
            const res = await emit('lobby:sit', { seat: seat.seat });
            if (!res.ok) $('#lobby-error').textContent = res.error;
          });
          actions.appendChild(sit);
        }
        if (isHost) {
          const add = document.createElement('button');
          add.className = 'btn small ghost'; add.textContent = '+ Bot';
          add.addEventListener('click', () => emit('lobby:add_bot', { seat: seat.seat }));
          actions.appendChild(add);
        }
      } else if (seat.kind === 'bot' && isHost) {
        const rm = document.createElement('button');
        rm.className = 'btn small ghost'; rm.textContent = 'Remove';
        rm.addEventListener('click', () => emit('lobby:remove_bot', { seat: seat.seat }));
        actions.appendChild(rm);
      }
      div.appendChild(actions);
      col.appendChild(div);
    }
  }
  $('#btn-start').classList.toggle('hidden', !isHost);
  $('#lobby-error').textContent = '';
  for (const chip of $$('.diff-chip')) {
    chip.classList.toggle('active', chip.dataset.diff === (r.lobby.botDifficulty || 'hard'));
    chip.disabled = !isHost;
  }
  loadLobbyFriends();
}

$$('.diff-chip').forEach((chip) => chip.addEventListener('click', async () => {
  const res = await emit('lobby:set_difficulty', { level: chip.dataset.diff });
  if (!res.ok) toast(res.error);
}));

let lobbyFriendsLoaded = null;
async function loadLobbyFriends() {
  const box = $('#lobby-friends');
  if (!box) return;
  const code = state.room && state.room.lobby.code;
  if (lobbyFriendsLoaded === code) return; // don't refetch on every update
  lobbyFriendsLoaded = code;
  try {
    const data = await api('/api/friends');
    box.innerHTML = '';
    if (!data.friends.length) {
      box.innerHTML = '<p class="hint">Add friends on the arcade home page to invite them here.</p>';
      return;
    }
    for (const f of data.friends) {
      const row = document.createElement('div');
      row.className = 'lobby-friend-row';
      const dot = document.createElement('span');
      dot.className = 'dot' + (f.online ? ' online' : '');
      const name = document.createElement('span');
      name.className = 'fname';
      name.textContent = f.username;
      const btn = document.createElement('button');
      btn.className = 'btn small';
      btn.textContent = 'Invite';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api('/api/invites', { method: 'POST', body: { toUserId: f.id, game: 'euchre', roomCode: code } });
          btn.textContent = f.online ? 'Invited ✓' : 'Invited (offline)';
        } catch (e) {
          btn.textContent = 'Failed';
          toast(e.message);
        }
      });
      row.append(dot, name, btn);
      box.appendChild(row);
    }
  } catch { /* non-fatal */ }
}

$('#btn-start').addEventListener('click', async () => {
  const res = await emit('lobby:start', {});
  if (!res.ok) $('#lobby-error').textContent = res.error;
});
$('#btn-leave-lobby').addEventListener('click', async () => {
  await emit('lobby:leave', {});
  state.room = null;
  show('home');
});

// ---------------- game events (log, banners, trick freeze) ----------------
function logLine(text, strong) {
  const p = document.createElement('p');
  if (strong) p.className = 'strong';
  p.textContent = text;
  $('#game-log').appendChild(p);
  $('#game-log').scrollTop = 1e9;
}

function banner(text, ms) {
  const b = $('#banner');
  b.textContent = text;
  b.classList.remove('hidden');
  clearTimeout(banner._t);
  banner._t = setTimeout(() => b.classList.add('hidden'), ms || 2600);
}

function handleEvents(events) {
  for (const e of events) {
    switch (e.type) {
      case 'hand_start':
        state.lastBids = {};
        state.animateDeal = true;
        state.shownTrick = new Set();
        $('#game-log').innerHTML = '';
        logLine('— Hand ' + e.handNumber + ' — ' + seatName(e.dealer) + ' deals. Up-card: ' +
          e.upcard.rank + SUIT_SYM[e.upcard.suit], true);
        break;
      case 'bid':
        if (e.action === 'pass') state.lastBids[e.seat] = 'Pass';
        else if (e.action === 'call_trump') state.lastBids[e.seat] = SUIT_SYM[e.suit] + (e.alone ? ' alone!' : '!');
        else state.lastBids[e.seat] = (e.alone ? 'Alone!' : 'Pick it up!');
        if (e.action === 'pass') logLine(seatName(e.seat) + ' passes');
        else if (e.action === 'order_up') logLine(seatName(e.seat) + ' orders it up' + (e.alone ? ' — ALONE!' : ''), true);
        else if (e.action === 'pick_up') logLine(seatName(e.seat) + ' picks it up' + (e.alone ? ' — ALONE!' : ''), true);
        else if (e.action === 'call_trump') logLine(seatName(e.seat) + ' calls ' + SUIT_NAME[e.suit] + (e.alone ? ' — ALONE!' : ''), true);
        break;
      case 'turn_down':
        state.lastBids = {};
        logLine('Everyone passed — ' + SUIT_NAME[e.suit] + ' turned down');
        break;
      case 'trump_set':
        logLine(SUIT_NAME[e.suit] + ' ' + SUIT_SYM[e.suit] + ' are trump. ' + seatName(e.maker) + ' is the maker' +
          (e.alone ? ' (going alone, ' + seatName(e.inactiveSeat) + ' sits out)' : ''), true);
        break;
      case 'discard':
        logLine(seatName(e.seat) + ' discards');
        break;
      case 'card_played':
        logLine(seatName(e.seat) + ' plays ' + e.card.slice(0, -1) + SUIT_SYM[e.card.slice(-1)]);
        break;
      case 'trick_complete': {
        logLine('Trick ' + e.trickNumber + ' → ' + seatName(e.winner), true);
        state.frozenTrick = { plays: e.plays, winner: e.winner };
        clearTimeout(state.frozenTimer);
        setTimeout(() => collectTrickToward(e.winner), 950);
        state.frozenTimer = setTimeout(() => {
          state.frozenTrick = null;
          state.shownTrick = new Set();
          if (state.room) renderGame();
        }, 1400);
        break;
      }
      case 'hand_score': {
        const team = TEAM_EMOJI[e.scoringTeam] + ' ' + TEAM_NAME[e.scoringTeam];
        const what = {
          euchred: 'EUCHRED! ' + team + ' +' + e.points,
          march: 'March! ' + team + ' +' + e.points,
          alone_march: 'Lone march! ' + team + ' +' + e.points,
          single: team + ' +' + e.points,
        }[e.result];
        logLine(what + ' (' + e.scores[0] + ' – ' + e.scores[1] + ')', true);
        banner(what, 3000);
        break;
      }
      case 'game_over':
        logLine('Game over — ' + TEAM_NAME[e.winningTeam] + ' wins ' + e.scores[0] + ' – ' + e.scores[1], true);
        break;
    }
  }
}

// ---------------- game rendering ----------------
function myTeam() {
  return state.room && state.room.mySeat != null ? state.room.mySeat % 2 : 0;
}

// ---------------- animations ----------------
// Container rotation per screen position (matches the CSS fan rotations).
const POS_ANGLE = { south: 0, north: 180, west: 90, east: -90 };

function tableCenter() {
  const r = $('#table-area').getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height * 0.47 };
}

/** Rotate a screen-space vector into a container rotated by `deg`. */
function unrotate(dx, dy, deg) {
  const rad = (deg * Math.PI) / 180;
  return {
    x: dx * Math.cos(rad) + dy * Math.sin(rad),
    y: -dx * Math.sin(rad) + dy * Math.cos(rad),
  };
}

/** FLIP: start `el` offset by (screen dx,dy), then settle into `finalTransform`. */
function flyIn(el, dxScreen, dyScreen, containerAngle, finalTransform, delayMs, durMs) {
  if (!el.animate) return; // jsdom / old browsers: skip animation
  const v = unrotate(dxScreen, dyScreen, containerAngle);
  if (!isFinite(v.x) || !isFinite(v.y) || (v.x === 0 && v.y === 0)) return;
  el.animate(
    [
      { transform: 'translate(' + v.x + 'px, ' + v.y + 'px) scale(.55) ' + (finalTransform ? '' : 'rotate(8deg)'), opacity: .35 },
      { transform: finalTransform || 'none', opacity: 1 },
    ],
    { duration: durMs || 320, delay: delayMs || 0, easing: 'cubic-bezier(.2,.8,.3,1)', fill: 'backwards' }
  );
}

/** Animate every card in hands/fans as if dealt from the table center. */
function animateDealNow(g) {
  const center = tableCenter();
  const seatOrder = [1, 2, 3, 4].map((i) => (g.dealer + i) % 4); // deal order
  for (let seat = 0; seat < 4; seat++) {
    const pos = posOf(seat);
    const container = pos === 'south' ? $('#my-hand') : $('#seat-' + pos + ' .seat-cards');
    if (!container) continue;
    const cards = Array.from(container.querySelectorAll('.card'));
    const orderIdx = seatOrder.indexOf(seat);
    cards.forEach((el, i) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width) return;
      const dx = center.x - (rect.left + rect.width / 2);
      const dy = center.y - (rect.top + rect.height / 2);
      flyIn(el, dx, dy, POS_ANGLE[pos], el.dataset.fanTransform || 'none', orderIdx * 70 + i * 90, 340);
    });
  }
  const up = $('#upcard-spot .card');
  if (up && up.animate) {
    up.animate(
      [{ transform: 'scale(.4) rotate(540deg)', opacity: 0 }, { transform: 'none', opacity: 1 }],
      { duration: 420, delay: 4 * 70 + 5 * 90, easing: 'ease-out', fill: 'backwards' }
    );
  }
}

/** Slide a newly played card from its player's seat into the trick spot. */
function animateTrickCard(el, seat) {
  const seatEl = $('#seat-' + posOf(seat) + ' .plate');
  const target = el.getBoundingClientRect();
  if (!seatEl || !target.width) return;
  const from = seatEl.getBoundingClientRect();
  const dx = (from.left + from.width / 2) - (target.left + target.width / 2);
  const dy = (from.top + from.height / 2) - (target.top + target.height / 2);
  flyIn(el, dx, dy, 0, null, 0, 260);
}

/** Sweep the completed trick toward the winner's seat, fading out. */
function collectTrickToward(winner) {
  const dest = $('#seat-' + posOf(winner) + ' .plate');
  if (!dest) return;
  const dRect = dest.getBoundingClientRect();
  for (const el of $$('.trick-spot .card')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !el.animate) continue;
    const dx = (dRect.left + dRect.width / 2) - (r.left + r.width / 2);
    const dy = (dRect.top + dRect.height / 2) - (r.top + r.height / 2);
    el.animate(
      [{ transform: 'none', opacity: 1 }, { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(.4)', opacity: 0 }],
      { duration: 380, easing: 'ease-in', fill: 'forwards' }
    );
  }
}

function fanCards(container, els, spreadDeg, arcPx) {
  // Lay out cards in an overlapping arc (Trickster-style fan).
  const n = els.length;
  for (let i = 0; i < n; i++) {
    const slot = document.createElement('div');
    slot.className = 'fan-slot';
    const t = i - (n - 1) / 2;
    const tf = 'rotate(' + (t * spreadDeg) + 'deg) translateY(' + (t * t * arcPx) + 'px)';
    els[i].style.transform = tf;
    els[i].dataset.fanTransform = tf;
    slot.appendChild(els[i]);
    container.appendChild(slot);
  }
}

function renderGame() {
  const r = state.room;
  const g = r.game;
  if (!g) return;
  const lobbySeats = r.lobby.seats;
  const us = myTeam();
  const them = 1 - us;

  // corner score (Us / Them relative to the viewer)
  $('#game-subtitle').textContent = 'Euchre · code ' + r.lobby.code + ' · play to ' + g.target;
  $('#score-0').textContent = g.scores[us];
  $('#score-1').textContent = g.scores[them];
  $('#tricks-0').textContent = g.tricksTeam[us] ? '●'.repeat(g.tricksTeam[us]) : '';
  $('#tricks-1').textContent = g.tricksTeam[them] ? '●'.repeat(g.tricksTeam[them]) : '';
  const banner = $('#trump-banner');
  if (g.trump) {
    banner.innerHTML = '<span class="tb-suit ' + (RED[g.trump] ? 'red' : 'black') + '">' + SUIT_SYM[g.trump] + '</span> ' +
      SUIT_NAME[g.trump] + ' · called by <b>' + seatName(g.maker) + '</b>' + (g.alone ? ' (alone)' : '');
    banner.classList.remove('hidden');
    $('#trump-display').innerHTML = 'Trump: <span class="' + (RED[g.trump] ? 'red' : '') + '">' +
      SUIT_SYM[g.trump] + '</span> ' + SUIT_NAME[g.trump];
    $('#hand-info').textContent = seatName(g.maker) + (g.alone ? ' · alone' : ' · maker');
  } else {
    banner.classList.add('hidden');
    $('#trump-display').textContent = '';
    $('#hand-info').textContent = 'Hand ' + g.handNumber + ' · ' + seatName(g.dealer) + ' deals';
  }

  // seats
  const bidding = g.phase === 'bid1' || g.phase === 'bid2';
  for (let seat = 0; seat < 4; seat++) {
    const pos = posOf(seat);
    const seatEl = $('#seat-' + pos);
    const plate = seatEl.querySelector('.plate');
    const info = lobbySeats[seat];
    plate.innerHTML = '';
    const dot = document.createElement('span');
    dot.className = 'team-dot t' + (seat % 2 === us ? 0 : 1);
    plate.appendChild(dot);
    const pname = document.createElement('span');
    pname.className = 'pname';
    pname.textContent = (info.kind === 'bot' ? '🤖 ' : '') + info.name.replace(' 🤖', '') + (isMe(seat) ? ' (you)' : '');
    pname.title = info.name;
    plate.appendChild(pname);
    if (seat === g.dealer) {
      const chip = document.createElement('span');
      chip.className = 'chip dealer-badge';
      chip.textContent = 'D';
      chip.title = 'Dealer';
      plate.appendChild(chip);
    }
    if (g.trump && seat === g.maker) {
      const chip = document.createElement('span');
      chip.className = 'chip maker-badge ' + (RED[g.trump] ? 'red' : 'black');
      chip.textContent = SUIT_SYM[g.trump];
      chip.title = 'Called ' + SUIT_NAME[g.trump] + (g.alone ? ' — going alone' : '');
      plate.appendChild(chip);
    }
    if (g.alone && seat === g.maker) {
      const chip = document.createElement('span'); chip.className = 'chip alone'; chip.textContent = 'ALONE';
      plate.appendChild(chip);
    }
    if (info.kind === 'human' && !info.connected) {
      const chip = document.createElement('span'); chip.className = 'chip away'; chip.textContent = 'AWAY';
      plate.appendChild(chip);
    }
    if (g.trump && g.tricksSeat && g.inactiveSeat !== seat) {
      const tb = document.createElement('span');
      tb.className = 'chip trick-count' + (g.tricksSeat[seat] > 0 ? ' has' : '');
      tb.textContent = g.tricksSeat[seat];
      tb.title = 'Tricks won this hand';
      plate.appendChild(tb);
    }
    if (bidding && state.lastBids[seat]) {
      const chip = document.createElement('span'); chip.className = 'bid-chip';
      chip.textContent = state.lastBids[seat];
      plate.appendChild(chip);
    }
    plate.classList.toggle('turn', g.turn === seat && g.phase !== 'hand_over' && g.phase !== 'game_over');
    plate.classList.toggle('out', g.inactiveSeat === seat);

    // opponents' card-back fans
    if (pos !== 'south') {
      const cardsEl = seatEl.querySelector('.seat-cards');
      cardsEl.innerHTML = '';
      const n = g.inactiveSeat === seat ? 0 : g.handCounts[seat];
      const backs = [];
      for (let i = 0; i < n; i++) backs.push(cardEl(null, { size: 'mini' }));
      fanCards(cardsEl, backs, 10, 2.5);
    }
  }

  // trick
  const plays = state.frozenTrick ? state.frozenTrick.plays
    : g.trick.map((p) => ({ seat: p.seat, card: p.card.id }));
  for (const pos of ['north', 'south', 'east', 'west']) $('#trick-' + pos).innerHTML = '';
  for (const p of plays) {
    const card = typeof p.card === 'string'
      ? { id: p.card, rank: p.card.slice(0, -1), suit: p.card.slice(-1) } : p.card;
    const el = cardEl(card, { size: 'small' });
    if (state.frozenTrick && p.seat === state.frozenTrick.winner) el.classList.add('winner');
    $('#trick-' + posOf(p.seat)).appendChild(el);
    const key = p.seat + ':' + card.id;
    if (!state.shownTrick.has(key)) {
      state.shownTrick.add(key);
      animateTrickCard(el, p.seat);
    }
  }

  // up-card sits in front of the DEALER (their trick spot is free during bidding)
  $('#upcard-spot').innerHTML = '';
  const dealerSpot = $('#trick-' + posOf(g.dealer));
  if (state.frozenTrick) {
    // previous trick still on display — the up-card waits for the next render
  } else if (g.phase === 'bid1' && g.upcard) {
    const wrap = document.createElement('div');
    wrap.className = 'upcard-wrap';
    wrap.appendChild(cardEl(g.upcard, { size: 'small' }));
    const cap = document.createElement('div');
    cap.className = 'upcard-tag';
    cap.textContent = 'up-card';
    wrap.appendChild(cap);
    dealerSpot.appendChild(wrap);
  } else if (g.phase === 'bid2') {
    const wrap = document.createElement('div');
    wrap.className = 'upcard-wrap';
    const back = cardEl(null, { size: 'small' });
    back.style.opacity = '0.8';
    wrap.appendChild(back);
    const cap = document.createElement('div');
    cap.className = 'upcard-tag';
    cap.textContent = SUIT_NAME[g.turnedDownSuit] + ' turned down';
    wrap.appendChild(cap);
    dealerSpot.appendChild(wrap);
  }


  renderMyHand(g);
  renderBidPanel(g);
  renderStatus(g);
  renderPause();
  renderGameOver(g);

  if (state.animateDeal) {
    state.animateDeal = false;
    requestAnimationFrame(() => animateDealNow(g));
  }
}

function renderMyHand(g) {
  const handEl = $('#my-hand');
  handEl.innerHTML = '';
  if (!g.hand) return;
  const myTurn = g.turn === state.room.mySeat;
  const playableIds = new Set(
    (g.myActions || [])
      .filter((a) => a.type === 'play_card' || a.type === 'discard')
      .map((a) => a.card)
  );
  const discarding = g.phase === 'discard' && myTurn;
  const els = [];
  for (const card of g.hand) {
    const el = cardEl(card);
    const canUse = myTurn && playableIds.has(card.id);
    if (canUse) {
      el.classList.add('playable');
      el.addEventListener('click', async () => {
        const action = discarding ? { type: 'discard', card: card.id } : { type: 'play_card', card: card.id };
        const res = await emit('game:action', { action });
        if (!res.ok) toast(res.error);
      });
    } else if (myTurn && g.phase === 'play') {
      el.classList.add('disabled');
      el.title = 'You must follow suit';
    }
    if (state.room.mySeat === g.inactiveSeat) el.classList.add('disabled');
    els.push(el);
  }
  fanCards(handEl, els, 5, 4);
}

function renderBidPanel(g) {
  const panel = $('#bid-panel');
  const myTurn = g.turn === state.room.mySeat;
  const bidding = myTurn && (g.phase === 'bid1' || g.phase === 'bid2');
  panel.classList.toggle('hidden', !bidding);
  if (!bidding) { state.bidAlone = false; return; }
  panel.innerHTML = '';

  const send = async (action) => {
    const res = await emit('game:action', { action });
    if (!res.ok) toast(res.error);
    state.bidAlone = false;
  };

  const suitBtn = (suit, onClick, label) => {
    const b = document.createElement('button');
    b.className = 'bid-suit ' + (RED[suit] ? 'red' : 'black');
    b.style.color = RED[suit] ? 'var(--red-suit)' : 'var(--black-suit)';
    b.textContent = label || SUIT_SYM[suit];
    b.title = SUIT_NAME[suit];
    b.addEventListener('click', onClick);
    return b;
  };
  const passBtn = () => {
    const b = document.createElement('button');
    b.className = 'bid-pass';
    b.textContent = 'Pass';
    b.addEventListener('click', () => send({ type: 'pass' }));
    return b;
  };

  if (g.phase === 'bid1') {
    const amDealer = state.room.mySeat === g.dealer;
    const verb = amDealer ? 'pick_up' : 'order_up';
    const suit = g.upcard.suit;
    panel.appendChild(suitBtn(suit, () => send({ type: verb, alone: false })));
    const alone = document.createElement('button');
    alone.className = 'bid-alone';
    alone.innerHTML = '<span style="color:' + (RED[suit] ? 'var(--red-suit)' : 'var(--black-suit)') + '">' +
      SUIT_SYM[suit] + '</span> alone';
    alone.addEventListener('click', () => send({ type: verb, alone: true }));
    panel.appendChild(alone);
    panel.appendChild(passBtn());
  } else {
    const canPass = (g.myActions || []).some((a) => a.type === 'pass');
    const suits = [];
    for (const a of g.myActions || []) {
      if (a.type === 'call_trump' && !suits.includes(a.suit)) suits.push(a.suit);
    }
    for (const suit of suits) {
      panel.appendChild(suitBtn(suit, () => send({ type: 'call_trump', suit, alone: state.bidAlone })));
    }
    const alone = document.createElement('button');
    alone.className = 'bid-alone' + (state.bidAlone ? ' armed' : '');
    alone.textContent = 'alone';
    alone.title = 'Arm "go alone", then pick a suit';
    alone.addEventListener('click', () => {
      state.bidAlone = !state.bidAlone;
      alone.classList.toggle('armed', state.bidAlone);
    });
    panel.appendChild(alone);
    if (canPass) panel.appendChild(passBtn());
  }
}

function renderPause() {
  const r = state.room;
  const paused = r.lobby.paused && r.lobby.status === 'playing';
  const overlay = $('#pause-overlay');
  overlay.classList.toggle('hidden', !paused);
  const btn = $('#btn-pause');
  const seated = r.mySeat != null;
  btn.classList.toggle('hidden', !seated || r.lobby.status !== 'playing');
  btn.textContent = paused ? '▶ Resume' : '⏸ Pause';
}

$('#btn-pause').addEventListener('click', async () => {
  const paused = state.room && state.room.lobby.paused;
  const res = await emit(paused ? 'game:resume' : 'game:pause', {});
  if (!res.ok) toast(res.error);
});
$('#btn-resume-overlay').addEventListener('click', async () => {
  const res = await emit('game:resume', {});
  if (!res.ok) toast(res.error);
});

function renderStatus(g) {
  const el = $('#status-line');
  const me = state.room.mySeat;
  let text = '';
  let mine = false;
  if (g.phase === 'bid1' || g.phase === 'bid2') {
    mine = g.turn === me;
    text = mine
      ? (g.phase === 'bid2' && !(g.myActions || []).some((a) => a.type === 'pass')
          ? 'Stick the dealer — name trump!' : 'Your turn to bid')
      : seatName(g.turn) + ' is bidding…';
  } else if (g.phase === 'discard') {
    mine = g.turn === me;
    text = mine ? 'Choose a card to discard' : seatName(g.dealer) + ' is discarding…';
  } else if (g.phase === 'play') {
    mine = g.turn === me;
    text = mine ? 'Your turn' : '';
  } else if (g.phase === 'hand_over') {
    text = 'Next hand coming up…';
  }
  el.textContent = text;
  el.classList.toggle('mine', mine);
}

function renderGameOver(g) {
  const overlay = $('#gameover-overlay');
  const isOver = g.phase === 'game_over';
  overlay.classList.toggle('hidden', !isOver);
  if (!isOver) return;
  const winners = g.scores[0] >= g.target ? 0 : 1;
  const myTeam = state.room.mySeat != null ? state.room.mySeat % 2 : null;
  $('#gameover-title').textContent = myTeam === null
    ? TEAM_NAME[winners] + ' wins!'
    : (myTeam === winners ? '\u{1F338} You win! \u{1F338}' : 'You lost this one…');
  $('#gameover-detail').textContent =
    TEAM_EMOJI[winners] + ' Team ' + TEAM_NAME[winners] + ' takes it ' + g.scores[winners] + ' – ' + g.scores[1 - winners];
  $('#btn-rematch').classList.toggle('hidden', state.user.id !== state.room.lobby.hostUserId);
}

$('#btn-rematch').addEventListener('click', async () => {
  const res = await emit('room:rematch', {});
  if (!res.ok) toast(res.error);
});
$('#btn-back-home').addEventListener('click', async () => {
  await emit('lobby:leave', {});
  state.room = null;
  show('home');
  loadMyStats();
});
$('#btn-leave-game').addEventListener('click', async () => {
  if (!confirm('Leave this game? A bot will play for you.')) return;
  await emit('lobby:leave', {});
  state.room = null;
  show('home');
});

// drawer
$('#btn-chat-toggle').addEventListener('click', () => $('#side-panel').classList.toggle('open'));
$('#btn-close-drawer').addEventListener('click', () => $('#side-panel').classList.remove('open'));

// side tabs
$$('.side-tab').forEach((tab) => tab.addEventListener('click', () => {
  $$('.side-tab').forEach((t) => t.classList.toggle('active', t === tab));
  $('#game-log').classList.toggle('hidden', tab.dataset.side !== 'log');
  $('#chat-box').classList.toggle('hidden', tab.dataset.side !== 'chat');
}));
$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#chat-input').value.trim();
  if (!text) return;
  emit('chat:send', { text });
  $('#chat-input').value = '';
});

// ---------------- history ----------------
$$('.tab[data-htab]').forEach((tab) => tab.addEventListener('click', () => {
  $$('.tab[data-htab]').forEach((t) => t.classList.toggle('active', t === tab));
  loadHistory(tab.dataset.htab);
}));
$('#btn-history-back').addEventListener('click', () => renderRoom());

async function loadHistory(which) {
  const body = $('#history-body');
  body.textContent = 'Loading…';
  try {
    if (which === 'leaderboard') {
      const data = await api('/api/euchre/leaderboard');
      body.innerHTML = '';
      body.appendChild(table(
        ['#', 'Player', 'Wins', 'Games', 'Win %'],
        data.leaderboard.map((u, i) => [
          String(i + 1), u.username, String(u.wins), String(u.games),
          u.games ? Math.round((100 * u.wins) / u.games) + '%' : '—',
        ])
      ));
      if (!data.leaderboard.length) body.textContent = 'No finished games yet.';
    } else if (which === 'users') {
      const data = await api('/api/euchre/users');
      body.innerHTML = '';
      body.appendChild(table(
        ['#', 'Player', 'Joined', 'Last seen'],
        data.users.map((u) => [
          String(u.id), u.username, fmtDate(u.created_at), u.last_login_at ? fmtDate(u.last_login_at) : '—',
        ])
      ));
    } else {
      const data = await api(which === 'mine' ? '/api/euchre/games/mine' : '/api/euchre/games/recent');
      body.innerHTML = '';
      if (!data.games.length) { body.textContent = 'No games yet.'; return; }
      const rows = data.games.map((g) => {
        const t0 = g.players.filter((p) => p.team === 0).map((p) => p.display_name).join(' & ');
        const t1 = g.players.filter((p) => p.team === 1).map((p) => p.display_name).join(' & ');
        const score = g.team0_score + ' – ' + g.team1_score;
        const status = g.status === 'finished'
          ? pill('t' + g.winning_team, TEAM_NAME[g.winning_team] + ' won')
          : pill('gray', g.status);
        return [String(g.id), fmtDate(g.started_at), t0, t1, score, String(g.hands_played), status];
      });
      body.appendChild(table(['Game', 'Date', '\u{1F338} Blossom', '\u{1FAD0} Berry', 'Score', 'Hands', 'Result'], rows));
    }
  } catch (e) {
    body.textContent = e.message;
  }
}

function table(headers, rows) {
  const t = document.createElement('table');
  t.className = 'data';
  const thead = document.createElement('thead');
  const tr = document.createElement('tr');
  for (const h of headers) { const th = document.createElement('th'); th.textContent = h; tr.appendChild(th); }
  thead.appendChild(tr); t.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const row of rows) {
    const tr2 = document.createElement('tr');
    for (const cell of row) {
      const td = document.createElement('td');
      if (cell instanceof Node) td.appendChild(cell); else td.textContent = cell;
      tr2.appendChild(td);
    }
    tbody.appendChild(tr2);
  }
  t.appendChild(tbody);
  return t;
}
function pill(cls, text) {
  const s = document.createElement('span');
  s.className = 'pill ' + cls;
  s.textContent = text;
  return s;
}
function fmtDate(d) {
  const date = new Date(d);
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
    date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// ---------------- theme ----------------
function applyTheme(t) {
  document.body.classList.toggle('dark', t === 'dark');
  localStorage.setItem('arcade_theme', t);
  const icon = t === 'dark' ? '🌸' : '🌙';
  const b1 = $('#btn-theme'); if (b1) { b1.textContent = icon; b1.title = t === 'dark' ? 'Back to pink mode' : 'Dark mode'; }
  const b2 = $('#btn-theme-game'); if (b2) { b2.textContent = icon; b2.title = b1 ? b1.title : ''; }
}
function toggleTheme() {
  applyTheme(document.body.classList.contains('dark') ? 'pink' : 'dark');
}
$('#btn-theme').addEventListener('click', toggleTheme);
$('#btn-theme-game').addEventListener('click', toggleTheme);
applyTheme(localStorage.getItem('arcade_theme') || 'pink');

// ---------------- boot ----------------
(async function boot() {
  if (state.token && state.user) {
    try {
      await api('/api/me');
      enterApp();
      return;
    } catch { logout(); return; }
  }
  window.location.href = '/'; // not logged in -> hub handles login
})();
