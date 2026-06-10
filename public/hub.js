'use strict';
/* Pink Arcade hub: login + game picker + cross-game profile/leaderboards. */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const state = {
  token: localStorage.getItem('arcade_token') || null,
  user: JSON.parse(localStorage.getItem('arcade_user') || 'null'),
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
  state.token = null; state.user = null;
  show('auth');
});

// ---------------- menu ----------------
async function enterMenu() {
  $('#whoami').textContent = state.user.username;
  $$('.me-name').forEach((el) => (el.textContent = state.user.username));
  show('menu');
  loadGames();
  loadProfile();
  loadLeaderboard('euchre');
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
