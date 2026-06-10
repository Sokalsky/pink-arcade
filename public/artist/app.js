'use strict';
/* Encore client: autocomplete guesses, attribute chips, server-held answer. */
const $ = (s) => document.querySelector(s);
const token = localStorage.getItem('arcade_token');

const FLAGS = { US:'🇺🇸',GB:'🇬🇧',CA:'🇨🇦',AU:'🇦🇺',KR:'🇰🇷',SE:'🇸🇪',FR:'🇫🇷',DE:'🇩🇪',NO:'🇳🇴',NL:'🇳🇱',IE:'🇮🇪',IS:'🇮🇸',NZ:'🇳🇿',JM:'🇯🇲',CO:'🇨🇴',PR:'🇵🇷',ES:'🇪🇸',MX:'🇲🇽',TT:'🇹🇹',BB:'🇧🇧' };
const state = { artists: [], gameId: null, guesses: 0, max: 10, over: false, guessed: new Set() };

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2400);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { location.href = '/'; throw new Error('login'); }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ---------------- theme ----------------
function applyTheme(t) {
  document.body.classList.toggle('dark', t === 'dark');
  localStorage.setItem('arcade_theme', t);
  $('#btn-theme').textContent = t === 'dark' ? '🌸' : '🌙';
}
$('#btn-theme').addEventListener('click', () =>
  applyTheme(document.body.classList.contains('dark') ? 'pink' : 'dark'));
applyTheme(localStorage.getItem('arcade_theme') || 'pink');

// ---------------- rendering ----------------
function chip(label, fb, format) {
  const dir = fb.dir === 'up' ? ' ↑' : fb.dir === 'down' ? ' ↓' : '';
  return '<div class="chip ' + fb.state + '"><span class="lbl">' + label +
    '</span><span class="val">' + format(fb.value) + dir + '</span></div>';
}

function renderGuess(fb) {
  const row = document.createElement('div');
  row.className = 'guess-row';
  row.innerHTML = '<div class="guess-name">' + fb.name + '</div><div class="chips">' +
    chip('Debut', fb.debut, (v) => v) +
    chip('Members', fb.members, (v) => v) +
    chip('Popularity', fb.popularity, (v) => '#' + v) +
    chip('Gender', fb.gender, (v) => v[0].toUpperCase() + v.slice(1)) +
    chip('Genre', fb.genre, (v) => v) +
    chip('Country', fb.country, (v) => (FLAGS[v] || '') + ' ' + v) +
    '</div>';
  $('#board').prepend(row);
}

function updateCount() {
  $('#guess-count').textContent = state.over ? '' :
    'Guess ' + (state.guesses + 1) + ' of ' + state.max;
}

function endGame(won, target, usedGuesses) {
  state.over = true;
  $('#guess-input').disabled = true;
  $('#endgame').classList.remove('hidden');
  $('#end-title').textContent = won ? '🎉 Got it in ' + usedGuesses + '!' : '😅 Out of guesses!';
  $('#end-target').textContent = 'The artist was ' + target.name + ' — ' + target.genre +
    ', debut ' + target.debut + ', ' + (FLAGS[target.country] || target.country) +
    ', popularity #' + target.popularity + '.';
  updateCount();
  loadStats();
}

// ---------------- game flow ----------------
async function newGame() {
  const d = await api('/api/encore/new', {});
  state.gameId = d.gameId;
  state.max = d.maxGuesses;
  state.guesses = 0;
  state.over = false;
  state.guessed = new Set();
  $('#board').innerHTML = '';
  $('#endgame').classList.add('hidden');
  $('#guess-input').disabled = false;
  $('#guess-input').value = '';
  updateCount();
}

async function resumeOrStart() {
  const d = await api('/api/encore/current');
  if (d.game) {
    state.gameId = d.game.gameId;
    state.max = d.game.maxGuesses;
    state.guesses = d.game.guesses.length;
    for (const fb of d.game.guesses) { renderGuess(fb); state.guessed.add(fb.name.toLowerCase()); }
    updateCount();
  } else {
    await newGame();
  }
}

async function submitGuess(name) {
  if (state.over || !name) return;
  if (state.guessed.has(name.toLowerCase())) { toast('Already guessed that one.'); return; }
  try {
    const d = await api('/api/encore/guess', { gameId: state.gameId, name });
    state.guesses = d.guessNumber;
    state.guessed.add(name.toLowerCase());
    renderGuess(d.feedback);
    $('#guess-input').value = '';
    hideSuggestions();
    updateCount();
    if (d.gameOver) endGame(d.won, d.target, d.guessNumber);
  } catch (e) {
    toast(e.message);
  }
}

// ---------------- autocomplete ----------------
const input = $('#guess-input');
const sug = $('#suggestions');
let activeIdx = -1;

function hideSuggestions() { sug.classList.add('hidden'); sug.innerHTML = ''; activeIdx = -1; }

input.addEventListener('input', () => {
  const q = input.value.trim().toLowerCase();
  if (q.length < 1) { hideSuggestions(); return; }
  const matches = state.artists
    .filter((a) => a.toLowerCase().includes(q) && !state.guessed.has(a.toLowerCase()))
    .slice(0, 8);
  if (!matches.length) { hideSuggestions(); return; }
  sug.innerHTML = '';
  matches.forEach((m) => {
    const div = document.createElement('div');
    div.textContent = m;
    div.addEventListener('mousedown', (e) => { e.preventDefault(); submitGuess(m); });
    sug.appendChild(div);
  });
  sug.classList.remove('hidden');
  activeIdx = -1;
});

input.addEventListener('keydown', (e) => {
  const items = Array.from(sug.children);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!items.length) return;
    activeIdx = e.key === 'ArrowDown'
      ? (activeIdx + 1) % items.length
      : (activeIdx - 1 + items.length) % items.length;
    items.forEach((el, i) => el.classList.toggle('active', i === activeIdx));
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (activeIdx >= 0 && items[activeIdx]) submitGuess(items[activeIdx].textContent);
    else if (items.length === 1) submitGuess(items[0].textContent);
    else {
      const exact = state.artists.find((a) => a.toLowerCase() === input.value.trim().toLowerCase());
      if (exact) submitGuess(exact);
    }
  } else if (e.key === 'Escape') {
    hideSuggestions();
  }
});
document.addEventListener('click', (e) => { if (!e.target.closest('.guess-box')) hideSuggestions(); });

$('#btn-again').addEventListener('click', () => newGame());

async function loadStats() {
  try {
    const s = await api('/api/encore/stats');
    $('#stats-chip').textContent = s.games ? s.wins + 'W / ' + s.games + 'G' : '';
  } catch { /* non-fatal */ }
}

// ---------------- boot ----------------
(async function boot() {
  try {
    const d = await api('/api/encore/artists');
    state.artists = d.artists;
    state.max = d.maxGuesses;
    await resumeOrStart();
    loadStats();
  } catch (e) {
    toast(e.message);
  }
})();
