/**
 * 🌸 Izzy's Game — one server for the whole game site.
 *   /            hub menu (login, game picker, profile, leaderboards)
 *   /euchre/     Euchre             (socket namespace /euchre)
 *   /bugger/     Bugger Bridge      (socket namespace /bugger)
 * One Postgres database: shared users, euchre_* tables, untouched BB tables.
 */
import path from 'path';
import http from 'http';
import { fileURLToPath } from 'url';
import express from 'express';
import { Server } from 'socket.io';
import { createStore } from './db.js';
import { registerRoutes as registerAuthRoutes, socketAuth, authRequired } from './auth.js';
import { registerHubRoutes } from './hub.js';
import { registerEuchreRoutes } from './euchre/routes.js';
import { RoomManager } from './euchre/rooms.js';
import { createLearning } from './euchre/learning.js';
import { simulateGames } from './euchre/simulate.js';
import { createPresence } from './presence.js';
import { mountBugger } from './bugger/bugger.js';
import { mountFilm } from './film/film.js';
import { mountEncore } from './encore/encore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function main(opts = {}) {
  const { store, pool } = await createStore(opts.pool);
  const app = express();
  app.use(express.json({ limit: '5mb' })); // movie-grid clue imports can be large
  app.use(express.static(path.join(__dirname, '..', 'public')));

  registerAuthRoutes(app, store);
  registerEuchreRoutes(app, store);
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  const io = new Server(server);
  const presence = createPresence(io);

  // ---------- Hub namespace (presence + notifications only) ----------
  const hubNsp = io.of('/hub');
  hubNsp.use(socketAuth());
  presence.register(hubNsp);

  // ---------- Euchre namespace ----------
  const euchreNsp = io.of('/euchre');
  euchreNsp.use(socketAuth());
  presence.register(euchreNsp);
  const learning = createLearning(store);
  await learning.load();
  const rooms = new RoomManager(euchreNsp, store, learning);
  await rooms.restoreAll();

  // Background self-play so the bots learn without anyone at the table.
  app.post('/api/euchre/simulate', authRequired, async (req, res) => {
    try {
      const games = Math.max(1, Math.min(2000, Number((req.body || {}).games) || 200));
      const result = await simulateGames(games, learning);
      res.json(result);
    } catch (e) {
      console.error('[euchre-ai] simulate failed', e);
      res.status(500).json({ error: 'Simulation failed' });
    }
  });
  app.get('/api/euchre/ai-stats', async (req, res) => {
    let trials = 0, points = 0, euchres = 0, playTrials = 0;
    for (const s of learning.cache.values()) { trials += s.trials; points += s.points; euchres += s.euchres; }
    for (const s of learning.plays.values()) { playTrials += s.trials; }
    res.json({
      bidBuckets: learning.cache.size, handsObserved: trials, euchres,
      avgMakerPoints: trials ? +(points / trials).toFixed(3) : null,
      playBuckets: learning.plays.size, playsObserved: playTrials,
      discardBuckets: learning.discards.size,
    });
  });

  euchreNsp.on('connection', (socket) => {
    const user = { id: socket.data.userId, username: socket.data.username };

    const existing = rooms.roomOf(user.id);
    if (existing) {
      socket.join('room:' + existing.code);
      existing.setConnected(user.id, true);
      existing.broadcastState();
    }

    const reply = (cb, fn) => {
      Promise.resolve()
        .then(fn)
        .then((data) => cb && cb(Object.assign({ ok: true }, data || {})))
        .catch((e) => cb && cb({ ok: false, error: e.message }));
    };

    socket.on('lobby:create', (payload, cb) => reply(cb, () => {
      const room = rooms.create(user);
      socket.join('room:' + room.code);
      room.broadcastState();
      return { code: room.code };
    }));

    socket.on('lobby:join', (payload, cb) => reply(cb, () => {
      const room = rooms.join(user, payload && payload.code);
      socket.join('room:' + room.code);
      room.broadcastState();
      return { code: room.code };
    }));

    socket.on('lobby:sit', (payload, cb) => reply(cb, () => {
      const room = mustRoom();
      room.moveSeat(user.id, Number(payload.seat));
      room.broadcastState();
    }));

    socket.on('lobby:add_bot', (payload, cb) => reply(cb, () => {
      const room = mustRoom();
      if (user.id !== room.hostUserId) throw new Error('Only the host can add bots');
      room.addBot(Number(payload.seat));
      room.broadcastState();
    }));

    socket.on('lobby:remove_bot', (payload, cb) => reply(cb, () => {
      const room = mustRoom();
      if (user.id !== room.hostUserId) throw new Error('Only the host can remove bots');
      const seat = Number(payload.seat);
      if (!room.seats[seat] || room.seats[seat].kind !== 'bot') throw new Error('No bot there');
      room.removeFromSeat(seat);
      room.broadcastState();
    }));

    socket.on('lobby:start', (payload, cb) => reply(cb, async () => {
      const room = mustRoom();
      if (user.id !== room.hostUserId) throw new Error('Only the host can start the game');
      await room.start();
    }));

    socket.on('lobby:leave', (payload, cb) => reply(cb, () => {
      const room = rooms.roomOf(user.id);
      if (room) socket.leave('room:' + room.code);
      rooms.leaveCurrent(user.id);
    }));

    socket.on('game:action', (payload, cb) => reply(cb, async () => {
      const room = mustRoom();
      await room.humanAction(user.id, payload && payload.action);
    }));

    socket.on('room:rematch', (payload, cb) => reply(cb, async () => {
      const room = mustRoom();
      await room.rematch(user.id);
    }));

    socket.on('lobby:set_difficulty', (payload, cb) => reply(cb, () => {
      const room = mustRoom();
      room.setDifficulty(user.id, String(payload && payload.level));
      room.broadcastState();
    }));

    socket.on('game:pause', (payload, cb) => reply(cb, () => {
      mustRoom().pause(user.id);
    }));

    socket.on('game:resume', (payload, cb) => reply(cb, () => {
      mustRoom().resume(user.id);
    }));

    socket.on('chat:send', (payload, cb) => reply(cb, () => {
      const room = mustRoom();
      const text = String((payload && payload.text) || '').slice(0, 300).trim();
      if (!text) return;
      const msg = { from: user.username, text, at: Date.now() };
      room.chatLog.push(msg);
      if (room.chatLog.length > 100) room.chatLog.shift();
      euchreNsp.to('room:' + room.code).emit('chat:message', msg);
    }));

    socket.on('disconnect', () => {
      const room = rooms.roomOf(user.id);
      if (!room) return;
      const channel = euchreNsp.adapter.rooms.get('room:' + room.code);
      let stillHere = false;
      if (channel) {
        for (const sid of channel) {
          const s = euchreNsp.sockets.get(sid);
          if (s && s.data.userId === user.id) { stillHere = true; break; }
        }
      }
      if (!stillHere) {
        if (room.status === 'waiting') {
          rooms.leaveCurrent(user.id);
        } else {
          room.setConnected(user.id, false);
          room.broadcastState();
        }
      }
    });

    function mustRoom() {
      const room = rooms.roomOf(user.id);
      if (!room) throw new Error('You are not in a game');
      return room;
    }
  });

  // ---------- Bugger Bridge namespace ----------
  const buggerNsp = io.of('/bugger');
  buggerNsp.use(socketAuth());
  presence.register(buggerNsp);
  await mountBugger({ hostApp: app, namespace: buggerNsp });

  // ---------- Ms. Wheeler's Movie Grid (solo, REST only) ----------
  mountFilm({ hostApp: app, pool });

  // ---------- Encore: mystery artist guesser (solo, REST only) ----------
  mountEncore({ hostApp: app, store, presence });

  registerHubRoutes(app, { store, presence, euchreRooms: rooms });

  // SPA-ish fallbacks so /euchre and /bugger (no trailing slash) work
  app.get('/euchre', (req, res) => res.redirect('/euchre/'));
  app.get('/bugger', (req, res) => res.redirect('/bugger/'));
  app.get('/film', (req, res) => res.redirect('/film/'));
  app.get('/artist', (req, res) => res.redirect('/artist/'));

  const port = opts.port != null ? opts.port : (process.env.PORT || 3000);
  server.listen(port, () => console.log("🌸 Izzy's Game listening on :" + port));
  return { app, server, io, store, pool, rooms };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
