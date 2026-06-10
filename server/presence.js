/**
 * Site-wide presence: which user ids have at least one open socket on any
 * namespace. Every authed socket also joins a per-user room ('user:<id>') so
 * notifications can be pushed to a specific person on whatever page they're on.
 */
export const NAMESPACES = ['/hub', '/euchre', '/bugger'];

export function createPresence(io) {
  const counts = new Map(); // userId -> open socket count

  function register(nsp) {
    nsp.on('connection', (socket) => {
      const uid = socket.data.userId;
      if (uid == null) return;
      socket.join('user:' + uid);
      counts.set(uid, (counts.get(uid) || 0) + 1);
      socket.on('disconnect', () => {
        const n = (counts.get(uid) || 1) - 1;
        if (n <= 0) counts.delete(uid); else counts.set(uid, n);
      });
    });
  }

  function isOnline(uid) { return counts.has(uid); }

  /** Push an event to one user on every namespace they might be connected to. */
  function notify(uid, event, payload) {
    for (const n of NAMESPACES) {
      io.of(n).to('user:' + uid).emit(event, payload);
    }
  }

  return { register, isOnline, notify };
}
