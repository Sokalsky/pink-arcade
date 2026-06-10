'use strict';
/* Pink Arcade hub: login + game picker + cross-game profile/leaderboards. */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const state = {
  token: localStorage.getItem('arcade_token') || null,
  user: JSON.parse(localStorage.getItem('arcade_user') || 'null'),
  socket: null,
};

function show(view) {
  $('#view-auth').classList.toggle('hidden', view !== 'auth');
  $('#view-menu').classList.toggle('hidden', view !== 'menu');
  $('#topnav').classList.toggle('hidden', view === 'auth');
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

// ---------------- theme ----------------
function applyTheme(t) {
  document.body.classList.toggle('dark', t === 'dark');
  localStorage.setItem('arcade_theme', t);
  $('#btn-theme').textContent = t === 'dark' ? '🌸' : '🌙';
}
$('#btn-theme').addEventListener('click', () => {
  applyTheme(document.body.classList.contains('dark') ? 'pink' : 'dark');
});
applyTheme(localStorage.getItem('arcade_theme') || 'pink');

// ---------------- auth ----------------
let authMode = 'login';
$$('.tab[data-tab]').forEach((tab) => tab.addEventListener('click', () => {
  authMode = tab.dataset.tab;
  $$('.tab[data-tab]').forEach((t) => t.classList.toggle('active', t === tab));
  $('#auth-submit').textContent = authMode === 'login' ? 'Log in' : 'Create account';
}));

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#auth-error').textContent = '';
  try {
    const data = await api('/api/' + (authMode === 'login' ? 'login' : 'register'), {
      method: 'POST',
      body: { username: $('#auth-username').value.trim(), password: $('#auth-password').value },
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('arcade_token', data.token);
    localStorage.setItem('arcade_user', JSON.stringify(data.user));
    enterMenu();
  } catch (err) {
    $('#auth-error').textContent = err.message;
  }
});

$('#btn-logout').addEventListener('click', () => {
  localStorage.removeItem('arcade_token');
  localStorage.removeItem('arcade_user');
  if (state.socket) state.socket.disconnect();
  state.token = null; state.user = null; state.socket = null;
  show('auth');
});

// ---------------- menu ----------------
async function enterMenu() {
  $('#whoami').textContent = state.user.username;
  $$('.me-name').forEach((el) => (el.textContent = state.user.username));
  show('menu');
  connectHubSocket();
  loadGames();
  loadProfile();
  loadLeaderboard('euchre');
  loadInvites();
  loadActiveGames();
  loadFriends();
}

function connectHubSocket() {
  if (state.socket) state.socket.disconnect();
  const s = io('/hub', { auth: { token: state.token } });
  state.socket = s;
  s.on('invite:new', (inv) => {
    showInvitePop(inv);
    loadInvites();
  });
  s.on('encore:challenge', (d) => {
    showInvitePop({ from: d.from, game: 'encore', roomCode: String(d.gameId) });
  });
  s.on('encore:result', (d) => {
    toast('🎤 ' + d.player + (d.won ? ' got your Encore artist in ' + d.guesses : ' missed your Encore artist'));
  });
  s.on('friend:request', (d) => { toast(d.username + ' sent you a friend request'); loadFriends(); });
  s.on('friend:accepted', (d) => { toast(d.username + ' accepted your friend request 🎉'); loadFriends(); });
}

function gameUrl(game, code) {
  if (game === 'encore') return '/artist/?challenge=' + encodeURIComponent(code);
  return '/' + (game === 'euchre' ? 'euchre' : 'bugger') + '/?join=' + encodeURIComponent(code);
}

function showInvitePop(inv) {
  let pop = $('#invite-pop');
  if (pop) pop.remove();
  pop = document.createElement('div');
  pop.id = 'invite-pop';
  const msg = document.createElement('div');
  msg.textContent = inv.game === 'encore'
    ? '🎯 ' + inv.from + ' challenged you in Encore!'
    : '📨 ' + inv.from + ' invited you to ' + (inv.game === 'euchre' ? 'Euchre' : 'Bugger Bridge');
  const actions = document.createElement('div');
  actions.className = 'actions';
  const join = document.createElement('button');
  join.className = 'btn primary small';
  join.textContent = 'Join';
  join.addEventListener('click', () => { window.location.href = gameUrl(inv.game, inv.roomCode); });
  const later = document.createElement('button');
  later.className = 'btn small ghost';
  later.textContent = 'Later';
  later.addEventListener('click', () => pop.remove());
  actions.append(join, later);
  pop.append(msg, actions);
  document.body.appendChild(pop);
  setTimeout(() => pop.remove(), 30000);
}

// ---------------- invites + active games ----------------
async function loadInvites() {
  try {
    const data = await api('/api/invites');
    const panel = $('#invites-panel');
    const body = $('#invites-body');
    panel.classList.toggle('hidden', data.invites.length === 0);
    body.innerHTML = '';
    for (const inv of data.invites) {
      const row = document.createElement('div');
      row.className = 'invite-row';
      const what = document.createElement('div');
      what.className = 'what';
      what.innerHTML = '<b>' + inv.from_username + '</b> → ' +
        (inv.game === 'euchre' ? '🃏 Euchre' : '🌉 Bugger Bridge') +
        ' <span class="row-sub">room ' + inv.room_code + '</span>';
      const join = document.createElement('button');
      join.className = 'btn primary small';
      join.textContent = 'Join';
      join.addEventListener('click', () => { window.location.href = gameUrl(inv.game, inv.room_code); });
      const dis = document.createElement('button');
      dis.className = 'btn small ghost';
      dis.textContent = '✕';
      dis.addEventListener('click', async () => {
        await api('/api/invites/' + inv.id + '/dismiss', { method: 'POST' });
        loadInvites();
      });
      row.append(what, join, dis);
      body.appendChild(row);
    }
  } catch { /* non-fatal */ }
}

async function loadActiveGames() {
  try {
    const data = await api('/api/active-games');
    const panel = $('#active-panel');
    const body = $('#active-body');
    panel.classList.toggle('hidden', data.active.length === 0);
    body.innerHTML = '';
    for (const g of data.active) {
      const row = document.createElement('div');
      row.className = 'active-row';
      const what = document.createElement('div');
      what.className = 'what';
      what.innerHTML = (g.game === 'euchre' ? '🃏 Euchre' : '🌉 Bugger Bridge') +
        ' <span class="row-sub">room ' + g.code + ' · ' + g.status + '</span>';
      const btn = document.createElement('button');
      btn.className = 'btn primary small';
      btn.textContent = g.status === 'paused' || g.status === 'resumable' ? 'Resume' : 'Rejoin';
      btn.addEventListener('click', () => { window.location.href = gameUrl(g.game, g.code); });
      row.append(what, btn);
      body.appendChild(row);
    }
  } catch { /* non-fatal */ }
}

// ---------------- friends ----------------
async function loadFriends() {
  try {
    const data = await api('/api/friends');
    const reqEl = $('#friend-requests');
    reqEl.innerHTML = '';
    for (const r of data.incoming) {
      const row = document.createElement('div');
      row.className = 'request-row';
      const who = document.createElement('div');
      who.className = 'who';
      who.innerHTML = '<b>' + r.username + '</b> <span class="row-sub">wants to be friends</span>';
      const yes = document.createElement('button');
      yes.className = 'btn primary small';
      yes.textContent = 'Accept';
      yes.addEventListener('click', async () => {
        await api('/api/friends/respond', { method: 'POST', body: { requestId: r.id, accept: true } });
        loadFriends();
      });
      const no = document.createElement('button');
      no.className = 'btn small ghost';
      no.textContent = 'Decline';
      no.addEventListener('click', async () => {
        await api('/api/friends/respond', { method: 'POST', body: { requestId: r.id, accept: false } });
        loadFriends();
      });
      row.append(who, yes, no);
      reqEl.appendChild(row);
    }
    for (const r of data.outgoing) {
      const row = document.createElement('div');
      row.className = 'request-row';
      row.innerHTML = '<div class="who"><b>' + r.username + '</b> <span class="row-sub">request sent…</span></div>';
      reqEl.appendChild(row);
    }
    const listEl = $('#friends-list');
    listEl.innerHTML = '';
    if (!data.friends.length && !data.incoming.length && !data.outgoing.length) {
      listEl.textContent = 'No friends yet — add someone by username.';
      return;
    }
    for (const f of data.friends) {
      const row = document.createElement('div');
      row.className = 'friend-row';
      const dot = document.createElement('span');
      dot.className = 'dot' + (f.online ? ' online' : '');
      dot.title = f.online ? 'Online' : 'Offline';
      const who = document.createElement('div');
      who.className = 'who';
      who.textContent = f.username;
      const rm = document.createElement('button');
      rm.className = 'btn small ghost';
      rm.textContent = '✕';
      rm.title = 'Unfriend';
      rm.addEventListener('click', async () => {
        if (!confirm('Remove ' + f.username + ' from your friends?')) return;
        await api('/api/friends/' + f.friendshipId, { method: 'DELETE' });
        loadFriends();
      });
      row.append(dot, who, rm);
      listEl.appendChild(row);
    }
  } catch (e) {
    $('#friends-list').textContent = e.message;
  }
}

$('#btn-add-friend').addEventListener('click', addFriend);
$('#friend-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addFriend(); } });
async function addFriend() {
  $('#friend-error').textContent = '';
  const username = $('#friend-name').value.trim();
  if (!username) return;
  try {
    const r = await api('/api/friends/request', { method: 'POST', body: { username } });
    $('#friend-name').value = '';
    toast(r.accepted ? 'You are now friends!' : 'Request sent');
    loadFriends();
  } catch (e) {
    $('#friend-error').textContent = e.message;
  }
}

async function loadGames() {
  const data = await api('/api/games-list');
  const grid = $('#game-grid');
  grid.innerHTML = '';
  for (const g of data.games) {
    const a = document.createElement('a');
    a.className = 'game-card';
    a.href = g.path;
    const emoji = document.createElement('div'); emoji.className = 'emoji'; emoji.textContent = g.emoji;
    const h = document.createElement('h3'); h.textContent = g.name;
    const pl = document.createElement('div'); pl.className = 'players'; pl.textContent = g.players;
    const p = document.createElement('p'); p.textContent = g.blurb;
    const play = document.createElement('span'); play.className = 'play'; play.textContent = 'Play →';
    a.append(emoji, h, pl, p, play);
    grid.appendChild(a);
  }
}

async function loadProfile() {
  try {
    const data = await api('/api/profile');
    const el = $('#profile-body');
    el.innerHTML = '';
    const row = document.createElement('div');
    row.className = 'stat-row';
    const eu = document.createElement('div');
    eu.className = 'stat';
    eu.innerHTML = '🃏 Euchre<b>' + data.euchre.wins + 'W / ' + data.euchre.games + 'G</b>';
    row.appendChild(eu);
    const bb = document.createElement('div');
    bb.className = 'stat';
    if (data.bugger) {
      const acc = data.bugger.bidsMade ? Math.round((100 * data.bugger.bidsMet) / data.bugger.bidsMade) : 0;
      bb.innerHTML = '🌉 Bugger Bridge<b>' + data.bugger.wins + 'W / ' + data.bugger.games + 'G</b>' +
        '<span style="font-size:.8rem">bid accuracy ' + acc + '%</span>';
    } else {
      bb.innerHTML = '🌉 Bugger Bridge<b>—</b><span style="font-size:.8rem">no games yet</span>';
    }
    row.appendChild(bb);
    el.appendChild(row);
  } catch (e) {
    $('#profile-body').textContent = e.message;
  }
}

let leaderboards = null;
$$('.tab[data-lb]').forEach((tab) => tab.addEventListener('click', () => {
  $$('.tab[data-lb]').forEach((t) => t.classList.toggle('active', t === tab));
  loadLeaderboard(tab.dataset.lb);
}));

async function loadLeaderboard(which) {
  const el = $('#leaderboard-body');
  try {
    if (!leaderboards) leaderboards = await api('/api/leaderboards');
    const rows = leaderboards[which] || [];
    if (!rows.length) { el.textContent = 'No finished games yet.'; return; }
    const t = document.createElement('table');
    t.className = 'data';
    t.innerHTML = '<thead><tr><th>#</th><th>Player</th><th>Wins</th><th>Games</th><th>Win %</th></tr></thead>';
    const tb = document.createElement('tbody');
    rows.forEach((u, i) => {
      const tr = document.createElement('tr');
      for (const cell of [String(i + 1), u.username, String(u.wins), String(u.games),
        u.games ? Math.round((100 * u.wins) / u.games) + '%' : '—']) {
        const td = document.createElement('td'); td.textContent = cell; tr.appendChild(td);
      }
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    el.innerHTML = '';
    el.appendChild(t);
  } catch (e) {
    el.textContent = e.message;
  }
}

// ---------------- boot ----------------
(async function boot() {
  if (state.token && state.user) {
    try {
      await api('/api/me');
      enterMenu();
      return;
    } catch { /* fall through to login */ }
  }
  show('auth');
})();
