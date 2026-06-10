import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET ||
  (process.env.NODE_ENV === 'production' ? null : 'dev-secret-do-not-use-in-production');
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required in production');
}

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/; // 16 max: BB caps display names at 16

export function signToken(user) {
  return jwt.sign({ uid: user.id, username: user.username }, JWT_SECRET, { expiresIn: '30d' });
}

export function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET); } catch { return null; }
}

export function registerRoutes(app, store) {
  app.post('/api/register', async (req, res) => {
    try {
      const { username, password } = req.body || {};
      if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        return res.status(400).json({ error: 'Username must be 3-16 characters: letters, numbers, underscore.' });
      }
      if (typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      }
      const hash = await bcrypt.hash(password, 10);
      let user;
      try {
        user = await store.createUser(username, hash);
      } catch (e) {
        if (e.code === '23505' || /duplicate|unique/i.test(e.message)) {
          return res.status(409).json({ error: 'That username is taken.' });
        }
        throw e;
      }
      res.json({ token: signToken(user), user: { id: user.id, username: user.username } });
    } catch (e) {
      console.error('[auth] register failed', e);
      res.status(500).json({ error: 'Registration failed.' });
    }
  });

  app.post('/api/login', async (req, res) => {
    try {
      const { username, password } = req.body || {};
      const user = await store.getUserByUsername(String(username || ''));
      if (!user || !(await bcrypt.compare(String(password || ''), user.password_hash))) {
        return res.status(401).json({ error: 'Wrong username or password.' });
      }
      await store.touchLogin(user.id);
      res.json({ token: signToken(user), user: { id: user.id, username: user.username } });
    } catch (e) {
      console.error('[auth] login failed', e);
      res.status(500).json({ error: 'Login failed.' });
    }
  });

  app.get('/api/me', authRequired, async (req, res) => {
    const user = await store.getUserById(req.auth.uid);
    if (!user) return res.status(401).json({ error: 'Unknown user' });
    res.json({ user });
  });
}

export function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const payload = token && verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'Not logged in.' });
  req.auth = payload;
  next();
}

/** Socket.IO middleware factory: token -> socket.data.{userId,username}. */
export function socketAuth() {
  return (socket, next) => {
    const payload = verifyToken(socket.handshake.auth && socket.handshake.auth.token);
    if (!payload) return next(new Error('auth required'));
    socket.data.userId = payload.uid;
    socket.data.username = payload.username;
    next();
  };
}
