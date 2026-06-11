/**
 * Room manager: lobbies, seating, game lifecycle, bot turns, persistence,
 * reconnect handling. Server-authoritative — clients only ever send actions,
 * the engine validates everything.
 */
import { EuchreGame, teamOf } from './engine.js';
import { chooseAction, BOT_NAMES } from './bot.js';
import { handFeatures, playContext, discardContext } from './learning.js';

// Pacing (ms). EUCHRE_FAST=1 collapses delays — used by the automated tests.
const FAST = process.env.EUCHRE_FAST === '1';
const BOT_DELAY_MS = FAST ? 2 : 900;             // pacing between bot moves
const TRICK_PAUSE_MS = FAST ? 2 : 1600;          // let players see the completed trick
const HAND_PAUSE_MS = FAST ? 2 : 3500;           // pause between hands
const DISCONNECT_AUTOPLAY_MS = FAST ? 300 : 25000; // auto-play a disconnected player's turn
const ROOM_IDLE_SWEEP_MS = 60000;
const ROOM_ABANDON_MS = 5 * 60000;   // all humans gone this long -> abandon
const PAUSED_ABANDON_MS = 24 * 3600000; // paused games are kept for a day

function makeCode(existing) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 100; tries++) {
    let code = '';
    for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!existing.has(code)) return code;
  }
  throw new Error('Could not allocate room code');
}

class Room {
  constructor(code, host, manager) {
    this.code = code;
    this.manager = manager;
    this.status = 'waiting'; // waiting | playing | finished
    this.hostUserId = host.id;
    this.seats = [null, null, null, null]; // {kind:'human'|'bot', userId, name, connected}
    this.engine = null;
    this.gameId = null;
    this.eventSeq = 0;
    this.timers = new Set();
    this.allHumansGoneSince = null;
    this.chatLog = [];
    this.paused = false;
    this.botDifficulty = 'hard';
    this.pendingBid = null;     // maker's bid context, recorded at hand end
    this.pendingPlays = [];     // every card-play decision this hand
    this.pendingDiscard = null; // dealer's discard decision this hand
  }

  setDifficulty(userId, level) {
    if (userId !== this.hostUserId) throw new Error('Only the host can set bot difficulty');
    if (!['easy', 'medium', 'hard'].includes(level)) throw new Error('Bad difficulty');
    this.botDifficulty = level;
  }

  // ---------- seating ----------
  humanSeat(userId) {
    return this.seats.findIndex((s) => s && s.kind === 'human' && s.userId === userId);
  }
  firstOpenSeat() { return this.seats.findIndex((s) => s === null); }
  humans() { return this.seats.filter((s) => s && s.kind === 'human'); }

  addHuman(user) {
    if (this.humanSeat(user.id) !== -1) return; // already seated
    const seat = this.firstOpenSeat();
    if (seat === -1) throw new Error('Game is full');
    this.seats[seat] = { kind: 'human', userId: user.id, name: user.username, connected: true };
  }

  moveSeat(userId, targetSeat) {
    if (this.status !== 'waiting') throw new Error('Game already started');
    if (targetSeat < 0 || targetSeat > 3) throw new Error('Bad seat');
    const cur = this.humanSeat(userId);
    if (cur === -1) throw new Error('Not in this game');
    if (this.seats[targetSeat] !== null) throw new Error('Seat taken');
    this.seats[targetSeat] = this.seats[cur];
    this.seats[cur] = null;
  }

  addBot(seat) {
    if (this.status !== 'waiting') throw new Error('Game already started');
    if (this.seats[seat] !== null) throw new Error('Seat taken');
    const used = new Set(this.seats.filter(Boolean).map((s) => s.name.replace(' 🤖', '')));
    const name = BOT_NAMES.find((n) => !used.has(n)) || 'Bot ' + (seat + 1);
    this.seats[seat] = { kind: 'bot', userId: null, name: name + ' 🤖', connected: true };
  }

  removeFromSeat(seat) {
    if (this.status !== 'waiting') throw new Error('Game already started');
    this.seats[seat] = null;
  }

  removeHuman(userId) {
    const seat = this.humanSeat(userId);
    if (seat === -1) return;
    if (this.status === 'waiting') {
      this.seats[seat] = null;
      if (this.hostUserId === userId) {
        const nextHost = this.humans()[0];
        this.hostUserId = nextHost ? nextHost.userId : null;
      }
    } else {
      // Mid-game: mark disconnected; bot plays for them.
      this.seats[seat].connected = false;
      this.checkAutoplay();
    }
    this.touchHumanPresence();
  }

  setConnected(userId, connected) {
    const seat = this.humanSeat(userId);
    if (seat !== -1) {
      this.seats[seat].connected = connected;
      if (connected) this.allHumansGoneSince = null;
      else this.touchHumanPresence();
      if (!connected) this.checkAutoplay();
    }
  }

  touchHumanPresence() {
    const anyConnected = this.seats.some((s) => s && s.kind === 'human' && s.connected);
    this.allHumansGoneSince = anyConnected ? null : Date.now();
  }

  // ---------- game lifecycle ----------
  async start() {
    if (this.status !== 'waiting') throw new Error('Already started');
    if (this.humans().length < 1) throw new Error('Need at least one player');
    for (let s = 0; s < 4; s++) if (this.seats[s] === null) this.addBot(s);
    this.status = 'playing';
    this.engine = new EuchreGame({});
    this.gameId = await this.manager.store.createGame(this.code);
    await this.manager.store.addGamePlayers(this.gameId, this.seats.map((p, seat) => ({
      seat, team: teamOf(seat), userId: p.userId, name: p.name, isBot: p.kind === 'bot',
    })));
    const events = this.engine.startHand();
    await this.persistEvents(events);
    this.persistState();
    this.broadcast(events);
    this.scheduleNext();
  }

  async rematch(userId) {
    if (this.status !== 'finished') throw new Error('Game is not over');
    if (userId !== this.hostUserId) throw new Error('Only the host can start a rematch');
    this.status = 'waiting';
    this.engine = null;
    this.gameId = null;
    this.eventSeq = 0;
    await this.start();
  }

  /** Any seated human may pause; everything freezes until resume. */
  pause(userId) {
    if (this.status !== 'playing') throw new Error('Game is not in progress');
    if (this.humanSeat(userId) === -1) throw new Error('You are not seated in this game');
    if (this.paused) return;
    this.paused = true;
    this.destroyTimers(); // stop pending bot moves / hand advances
    this.persistState();
    this.broadcastState();
  }

  resume(userId) {
    if (this.status !== 'playing') throw new Error('Game is not in progress');
    if (this.humanSeat(userId) === -1) throw new Error('You are not seated in this game');
    if (!this.paused) return;
    this.paused = false;
    this.persistState();
    this.broadcastState();
    // Re-kick whatever was in flight when we froze.
    if (this.engine.phase === 'hand_over') {
      this.after(HAND_PAUSE_MS, () => this.advanceHand());
    } else {
      this.scheduleNext();
    }
  }

  /** A human action arriving from a socket. */
  async humanAction(userId, action) {
    if (this.status !== 'playing') throw new Error('Game is not in progress');
    if (this.paused) throw new Error('Game is paused');
    const seat = this.humanSeat(userId);
    if (seat === -1) throw new Error('You are not seated in this game');
    await this.applyEngineAction(seat, action);
  }

  async applyEngineAction(seat, action) {
    // Capture decision context BEFORE the engine mutates state.
    let playCtx = null, discardCtx = null;
    if (this.manager.learning && this.engine.phase === 'play' && action && action.type === 'play_card') {
      const card = this.engine.hands[seat].find((c) => c.id === action.card);
      if (card) playCtx = { seat, bucket: playContext(this.engine, seat, card), trickWin: false };
    } else if (this.manager.learning && this.engine.phase === 'discard' && action && action.type === 'discard') {
      const card = this.engine.hands[seat].find((c) => c.id === action.card);
      if (card) discardCtx = { seat, bucket: discardContext(this.engine.hands[seat], card, this.engine.trump) };
    }
    const events = this.engine.applyAction(seat, action); // throws if illegal
    if (playCtx) this.pendingPlays.push(playCtx);
    if (discardCtx) this.pendingDiscard = discardCtx;
    for (const e of events) {
      if (e.type === 'trump_set') {
        this.pendingBid = {
          features: handFeatures(this.engine.hands[e.maker], e.suit, e.maker, this.engine.dealer, this.engine.bidRound),
        };
      }
      if (e.type === 'trick_complete') {
        const trickPlays = this.pendingPlays.slice(-e.plays.length);
        for (const pl of trickPlays) {
          if (pl.seat % 2 === e.winner % 2) pl.trickWin = true;
        }
      }
      if (e.type === 'hand_score' && this.manager.learning) {
        if (this.pendingBid) {
          this.manager.learning.record(this.pendingBid.features, e.result, e.points, true, e.alone);
          this.pendingBid = null;
        }
        for (const pl of this.pendingPlays) {
          const delta = pl.seat % 2 === e.scoringTeam ? e.points : -e.points;
          this.manager.learning.recordPlay(pl.bucket, pl.trickWin, delta);
        }
        if (this.pendingDiscard) {
          const delta = this.pendingDiscard.seat % 2 === e.scoringTeam ? e.points : -e.points;
          this.manager.learning.recordDiscard(this.pendingDiscard.bucket, delta);
        }
        this.pendingPlays = [];
        this.pendingDiscard = null;
      }
    }
    await this.persistEvents(events);
    this.broadcast(events);
    const sawTrick = events.some((e) => e.type === 'trick_complete');
    const handOver = this.engine.phase === 'hand_over';
    const gameOver = this.engine.phase === 'game_over';
    if (gameOver) {
      await this.finishGame(events);
      return;
    }
    this.persistState();
    if (handOver) {
      this.after(HAND_PAUSE_MS, () => this.advanceHand());
      return;
    }
    this.scheduleNext(sawTrick ? TRICK_PAUSE_MS : undefined);
  }

  async advanceHand() {
    if (this.status !== 'playing' || this.paused || this.engine.phase !== 'hand_over') return;
    const ev = this.engine.startHand();
    await this.persistEvents(ev);
    this.persistState();
    this.broadcast(ev);
    this.scheduleNext();
  }

  async finishGame(events) {
    this.status = 'finished';
    const over = events.find((e) => e.type === 'game_over');
    await this.manager.store.finishGame(
      this.gameId, over.winningTeam, this.engine.scores[0], this.engine.scores[1],
      this.engine.handNumber
    );
    await this.clearSavedState();
    this.broadcastState();
  }

  /** If it's a bot's turn (or a disconnected human's), schedule the move. */
  scheduleNext(delay) {
    if (this.status !== 'playing' || this.paused) return;
    const seat = this.engine.turn;
    if (seat == null) return;
    const player = this.seats[seat];
    if (player.kind === 'bot') {
      this.after(delay != null ? delay : BOT_DELAY_MS, () => this.playBotTurn(seat));
    } else if (!player.connected) {
      this.after(DISCONNECT_AUTOPLAY_MS, () => this.playBotTurn(seat, true));
    }
    // Connected humans act on their own time.
  }

  checkAutoplay() {
    // Called when someone disconnects: if it's now effectively a stalled turn, arm the timer.
    if (this.status !== 'playing' || this.paused || this.engine == null) return;
    const seat = this.engine.turn;
    if (seat == null) return;
    const p = this.seats[seat];
    if (p.kind === 'human' && !p.connected) {
      this.after(DISCONNECT_AUTOPLAY_MS, () => this.playBotTurn(seat, true));
    }
  }

  async playBotTurn(seat, requireStillDisconnected) {
    try {
      if (this.status !== 'playing' || this.paused || this.engine.turn !== seat) return;
      const p = this.seats[seat];
      if (requireStillDisconnected && (p.kind !== 'human' || p.connected)) return;
      const view = this.engine.viewFor(seat);
      const action = chooseAction(view, seat, {
        difficulty: this.botDifficulty,
        learning: this.manager.learning,
        features: handFeatures,
      });
      if (!action) return;
      await this.applyEngineAction(seat, action);
    } catch (e) {
      console.error('[room ' + this.code + '] bot turn failed', e);
    }
  }

  after(ms, fn) {
    if (this.manager.closed) return; // manager shut down (tests / graceful stop)
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  destroyTimers() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); }

  // ---------- persistence ----------
  /** JSON-safe snapshot of the room + engine, for pause/resume and restarts. */
  serialize() {
    const e = this.engine;
    return {
      code: this.code,
      hostUserId: this.hostUserId,
      status: this.status,
      paused: this.paused,
      eventSeq: this.eventSeq,
      gameId: this.gameId,
      chatLog: this.chatLog.slice(-50),
      seats: this.seats.map((s) => s ? { kind: s.kind, userId: s.userId, name: s.name } : null),
      engine: e ? {
        target: e.target, scores: e.scores, handNumber: e.handNumber, dealer: e.dealer,
        phase: e.phase, hands: e.hands, upcard: e.upcard, kitty: e.kitty,
        turnedDownSuit: e.turnedDownSuit, bidRound: e.bidRound, trump: e.trump,
        maker: e.maker, alone: e.alone, inactiveSeat: e.inactiveSeat, turn: e.turn,
        trick: e.trick, trickLeader: e.trickLeader, trickCount: e.trickCount,
        tricksTeam: e.tricksTeam, tricksSeat: e.tricksSeat, lastTrick: e.lastTrick, lastHandResult: e.lastHandResult,
      } : null,
    };
  }

  /** Fire-and-forget save of live games (only while playing). Saves are
   *  chained so they can't land out of order or after the finish-time delete. */
  persistState() {
    if (this.status !== 'playing' || !this.gameId) return;
    const snapshot = this.serialize();
    this.lastSave = (this.lastSave || Promise.resolve())
      .then(() => this.manager.store.saveEuchreState(this.code, this.gameId, snapshot))
      .catch((e) => console.error('[euchre ' + this.code + '] state save failed', e.message));
  }

  async clearSavedState() {
    await (this.lastSave || Promise.resolve()).catch(() => {});
    await this.manager.store.deleteEuchreState(this.code).catch(() => {});
  }

  async persistEvents(events) {
    const rows = events.map((e) => ({
      handNumber: this.engine.handNumber,
      seq: ++this.eventSeq,
      type: e.type,
      payload: e,
    }));
    try {
      await this.manager.store.recordEvents(this.gameId, rows);
    } catch (err) {
      console.error('[room ' + this.code + '] failed to persist events', err);
    }
  }

  // ---------- broadcasting ----------
  /** Public lobby/room descriptor. */
  lobbyState() {
    return {
      code: this.code,
      status: this.status,
      paused: this.paused,
      botDifficulty: this.botDifficulty,
      hostUserId: this.hostUserId,
      seats: this.seats.map((s, i) => s ? {
        seat: i, team: teamOf(i), kind: s.kind, name: s.name,
        userId: s.userId, connected: s.connected,
      } : { seat: i, team: teamOf(i), kind: 'open' }),
    };
  }

  /** Redact engine events for clients (hand_start carries all hands). */
  redactEvents(events) {
    return events.map((e) => {
      if (e.type === 'hand_start') {
        return { type: 'hand_start', handNumber: e.handNumber, dealer: e.dealer, upcard: e.upcard };
      }
      return e;
    });
  }

  broadcast(events) {
    if (events && events.length) {
      this.manager.io.to('room:' + this.code).emit('game:events', this.redactEvents(events));
    }
    this.broadcastState();
  }

  broadcastState() {
    const lobby = this.lobbyState();
    const channel = this.manager.io.adapter.rooms.get('room:' + this.code);
    if (!channel) return;
    for (const socketId of channel) {
      const socket = this.manager.io.sockets.get(socketId);
      if (!socket) continue;
      const seat = socket.data.userId != null ? this.humanSeat(socket.data.userId) : -1;
      socket.emit('room:update', {
        lobby,
        game: this.engine ? this.engine.viewFor(seat === -1 ? null : seat) : null,
        mySeat: seat === -1 ? null : seat,
      });
    }
  }
}

class RoomManager {
  constructor(io, store, learning) {
    this.io = io;
    this.store = store;
    this.learning = learning || null;
    this.rooms = new Map();      // code -> Room
    this.userRoom = new Map();   // userId -> code
    setInterval(() => this.sweep(), ROOM_IDLE_SWEEP_MS).unref();
  }

  /** Rebuild rooms saved in the DB (server restart). Restored games come back PAUSED. */
  async restoreAll() {
    let rows = [];
    try { rows = await this.store.loadEuchreStates(); } catch (e) {
      console.error('[euchre] could not load saved games', e.message);
      return 0;
    }
    let count = 0;
    for (const row of rows) {
      try {
        const snap = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
        if (!snap || snap.status !== 'playing' || !snap.engine) continue;
        const room = new Room(snap.code, { id: snap.hostUserId, username: 'restored' }, this);
        room.seats = snap.seats.map((s) => s ? {
          kind: s.kind, userId: s.userId, name: s.name,
          connected: s.kind === 'bot', // humans must reconnect
        } : null);
        room.hostUserId = snap.hostUserId;
        room.status = 'playing';
        room.paused = true; // wait for a human before anything moves
        room.eventSeq = snap.eventSeq;
        room.gameId = snap.gameId;
        room.chatLog = snap.chatLog || [];
        const engine = new EuchreGame({});
        Object.assign(engine, snap.engine);
        if (!Array.isArray(engine.tricksSeat)) engine.tricksSeat = [0, 0, 0, 0];
        room.engine = engine;
        room.touchHumanPresence();
        this.rooms.set(snap.code, room);
        for (const s of room.seats) {
          if (s && s.kind === 'human' && s.userId != null) this.userRoom.set(s.userId, snap.code);
        }
        count += 1;
      } catch (e) {
        console.error('[euchre] failed to restore room', row.room_code, e.message);
      }
    }
    if (count) console.log('[euchre] restored ' + count + ' saved game(s) (paused)');
    return count;
  }

  /** Stop all timers and refuse new ones. Used by tests and graceful stops. */
  shutdown() {
    this.closed = true;
    for (const room of this.rooms.values()) room.destroyTimers();
  }

  roomOf(userId) {
    const code = this.userRoom.get(userId);
    return code ? this.rooms.get(code) : null;
  }

  create(user) {
    this.leaveCurrent(user.id);
    const code = makeCode(this.rooms);
    const room = new Room(code, user, this);
    room.addHuman(user);
    this.rooms.set(code, room);
    this.userRoom.set(user.id, code);
    return room;
  }

  join(user, code) {
    const room = this.rooms.get(String(code || '').toUpperCase().trim());
    if (!room) throw new Error('No game found with that code');
    const existing = this.roomOf(user.id);
    if (existing && existing !== room) this.leaveCurrent(user.id);
    if (room.humanSeat(user.id) !== -1) {
      // rejoining
      room.setConnected(user.id, true);
    } else {
      if (room.status !== 'waiting') throw new Error('That game already started');
      room.addHuman(user);
    }
    this.userRoom.set(user.id, room.code);
    return room;
  }

  leaveCurrent(userId) {
    const room = this.roomOf(userId);
    if (!room) return;
    room.removeHuman(userId);
    this.userRoom.delete(userId);
    if (room.status === 'waiting' && room.humans().length === 0) {
      room.destroyTimers();
      this.rooms.delete(room.code);
    } else {
      room.broadcastState();
    }
  }

  async sweep() {
    for (const [code, room] of this.rooms) {
      const window = room.paused ? PAUSED_ABANDON_MS : ROOM_ABANDON_MS;
      if (room.allHumansGoneSince && Date.now() - room.allHumansGoneSince > window) {
        try {
          if (room.status === 'playing' && room.gameId) {
            await this.store.abandonGame(
              room.gameId, room.engine.scores[0], room.engine.scores[1], room.engine.handNumber
            );
            await room.clearSavedState();
          }
        } catch (e) { console.error('abandon failed', e); }
        room.destroyTimers();
        for (const s of room.seats) {
          if (s && s.kind === 'human') this.userRoom.delete(s.userId);
        }
        this.rooms.delete(code);
        console.log('[rooms] swept abandoned room ' + code);
      }
    }
  }
}

export { RoomManager, Room };
