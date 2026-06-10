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
function chip(label, fb, format, extraHtml) {
  const dir = fb.dir === 'up' ? ' <span class="dir">▴</span>' : fb.dir === 'down' ? ' <span class="dir">▾</span>' : '';
  return '<div class="chip ' + fb.state + '"><span class="lbl">' + label + '</span>' +
    (extraHtml || '') +
    '<span class="val">' + format(fb.value) + dir + '</span></div>';
}

function flagImg(code) {
  const cc = String(code || '').toLowerCase();
  return '<img class="chip-flag" src="https://flagcdn.com/w40/' + cc + '.png" alt="" ' +
    'onerror="this.style.display=\'none\'">';
}

function avatarHtml(fb) {
  if (fb.imageUrl) return '<img class="gava" src="' + fb.imageUrl + '" alt="">';
  return '<span class="gava gava-fallback">' + fb.name.charAt(0).toUpperCase() + '</span>';
}

function renderGuess(fb) {
  const row = document.createElement('div');
  row.className = 'guess-row';
  row.innerHTML =
    '<div class="ghead">' + avatarHtml(fb) + '<span class="guess-name">' + fb.name + '</span></div>' +
    '<div class="chips">' +
    chip('Debut', fb.debut, (v) => v) +
    chip('Members', fb.members, (v) => v) +
    chip('Popularity', fb.popularity, (v) => '#' + v) +
    chip('Gender', fb.gender, (v) => v[0].toUpperCase() + v.slice(1)) +
    chip('Genre', fb.genre, (v) => v) +
    chip('Country', fb.country, (v) => v, flagImg(fb.country.value)) +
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
  $('#end-target').innerHTML =
    (target.imageUrl ? '<img class="end-ava" src="' + target.imageUrl + '" alt="">' : '') +
    '<div>The artist was <b>' + target.name + '</b> — ' + target.genre +
    ', debut ' + target.debut + ', ' + target.country +
    ', popularity #' + target.popularity + '.</div>';
  updateCount();
  loadStats();
  loadChallenges();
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
  activeChallenge = false;
  $('#challenge-banner').classList.add('hidden');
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

// ---------------- challenges ----------------
const user = JSON.parse(localStorage.getItem('arcade_user') || 'null');
let chFriend = null;
let chArtist = null;
let activeChallenge = false;

async function loadChallenges() {
  try {
    const d = await api('/api/encore/challenges');
    const box = $('#challenges');
    box.innerHTML = '';
    box.classList.toggle('hidden', d.challenges.length === 0);
    for (const ch of d.challenges) {
      const card = document.createElement('div');
      card.className = 'challenge-card';
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = '🎯 ' + ch.from + ' challenged you' + (ch.guessCount ? ' (' + ch.guessCount + ' guesses in)' : '');
      const play = document.createElement('button');
      play.className = 'btn primary';
      play.textContent = ch.guessCount ? 'Resume' : 'Play';
      play.addEventListener('click', () => loadGameById(ch.gameId, ch.from));
      card.append(who, play);
      box.appendChild(card);
    }
  } catch { /* non-fatal */ }
}

async function loadGameById(gameId, fromName) {
  try {
    const d = await api('/api/encore/game/' + gameId);
    state.gameId = d.game.gameId;
    state.max = d.game.maxGuesses;
    state.guesses = d.game.guesses.length;
    state.over = d.game.status !== 'playing';
    state.guessed = new Set();
    activeChallenge = true;
    $('#board').innerHTML = '';
    $('#endgame').classList.add('hidden');
    $('#guess-input').disabled = state.over;
    $('#challenge-banner').textContent = '🎯 Challenge from ' + (fromName || 'a friend');
    $('#challenge-banner').classList.remove('hidden');
    for (const fb of d.game.guesses) { renderGuess(fb); state.guessed.add(fb.name.toLowerCase()); }
    updateCount();
    window.scrollTo({ top: 0 });
  } catch (e) { toast(e.message); }
}

function openModal() {
  $('#challenge-modal').classList.remove('hidden');
  $('#ch-error').textContent = '';
  chFriend = null; chArtist = null;
  $('#ch-artist').value = '';
  updateSend();
  api('/api/friends').then((d) => {
    const box = $('#ch-friends');
    box.innerHTML = '';
    if (!d.friends.length) { box.textContent = 'No friends yet — add some on the home page.'; return; }
    for (const f of d.friends) {
      const b = document.createElement('button');
      b.className = 'ch-friend';
      const dot = document.createElement('span');
      dot.className = 'dot' + (f.online ? ' online' : '');
      b.append(dot, document.createTextNode(f.username));
      b.addEventListener('click', () => {
        chFriend = f;
        for (const el of document.querySelectorAll('.ch-friend')) el.classList.remove('active');
        b.classList.add('active');
        updateSend();
      });
      box.appendChild(b);
    }
  }).catch((e) => { $('#ch-error').textContent = e.message; });
}
function updateSend() { $('#ch-send').disabled = !(chFriend && chArtist); }

$('#btn-challenge').addEventListener('click', openModal);
$('#ch-cancel').addEventListener('click', () => $('#challenge-modal').classList.add('hidden'));
$('#ch-send').addEventListener('click', async () => {
  $('#ch-error').textContent = '';
  try {
    const r = await api('/api/encore/challenge', { toUserId: chFriend.id, artistName: chArtist });
    $('#challenge-modal').classList.add('hidden');
    toast('Challenge sent to ' + chFriend.username + (r.online ? ' (online now!)' : ''));
  } catch (e) { $('#ch-error').textContent = e.message; }
});

// challenge artist autocomplete (separate from the guess box)
const chInput = $('#ch-artist');
const chSug = $('#ch-suggestions');
chInput.addEventListener('input', () => {
  chArtist = null; updateSend();
  const q = chInput.value.trim().toLowerCase();
  if (!q) { chSug.classList.add('hidden'); return; }
  const matches = state.artists.filter((a) => a.toLowerCase().includes(q)).slice(0, 8);
  chSug.innerHTML = '';
  for (const m of matches) {
    const div = document.createElement('div');
    div.textContent = m;
    div.addEventListener('mousedown', (e) => {
      e.preventDefault();
      chArtist = m; chInput.value = m;
      chSug.classList.add('hidden');
      updateSend();
    });
    chSug.appendChild(div);
  }
  chSug.classList.toggle('hidden', matches.length === 0);
});

// live notifications (hub namespace socket)
function showPop(text, onJoin, joinLabel) {
  let pop = document.querySelector('#invite-pop');
  if (pop) pop.remove();
  pop = document.createElement('div');
  pop.id = 'invite-pop';
  const msg = document.createElement('div');
  msg.textContent = text;
  pop.appendChild(msg);
  const actions = document.createElement('div');
  actions.className = 'actions';
  if (onJoin) {
    const join = document.createElement('button');
    join.className = 'btn primary';
    join.textContent = joinLabel || 'Play';
    join.addEventListener('click', () => { pop.remove(); onJoin(); });
    actions.appendChild(join);
  }
  const later = document.createElement('button');
  later.className = 'btn';
  later.textContent = 'Dismiss';
  later.addEventListener('click', () => pop.remove());
  actions.appendChild(later);
  pop.appendChild(actions);
  document.body.appendChild(pop);
  setTimeout(() => pop.remove(), 30000);
}

if (window.io) {
  const sock = window.io('/hub', { auth: { token } });
  sock.on('encore:challenge', (d) => {
    loadChallenges();
    showPop('🎯 ' + d.from + ' challenged you!', () => loadGameById(d.gameId, d.from));
  });
  sock.on('encore:result', (d) => {
    showPop('🎤 ' + d.player + (d.won ? ' got ' : ' missed ') + d.artist +
      (d.won ? ' in ' + d.guesses + '!' : ' — out of guesses!'));
  });
  sock.on('invite:new', (inv) => {
    showPop('📨 ' + inv.from + ' invited you to ' + (inv.game === 'euchre' ? 'Euchre' : 'Bugger Bridge'),
      () => { window.location.href = '/' + (inv.game === 'euchre' ? 'euchre' : 'bugger') + '/?join=' + encodeURIComponent(inv.roomCode); }, 'Join');
  });
}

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
    const params = new URLSearchParams(window.location.search);
    const chId = params.get('challenge');
    if (chId) {
      history.replaceState(null, '', '/artist/');
      await loadGameById(Number(chId));
    } else {
      await resumeOrStart();
    }
    loadStats();
    loadChallenges();
  } catch (e) {
    toast(e.message);
  }
})();
