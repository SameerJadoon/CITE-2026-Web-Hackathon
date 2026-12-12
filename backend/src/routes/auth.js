const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const { db } = require('../db');
const { signToken, authenticate } = require('../auth');
const { LOGIN_LIMIT_PER_MIN } = require('../config');
const { HttpError } = require('../util');
const { slotState } = require('../services/registration');

const loginLimiter = rateLimit({
  windowMs: 60_000, limit: LOGIN_LIMIT_PER_MIN, standardHeaders: true, legacyHeaders: false,
  handler: (_req, _res, next) => next(new HttpError(429, 'TOO_MANY_LOGINS', 'Too many login attempts. Please wait a minute and try again.')),
});
const DUMMY = bcrypt.hashSync('not-a-real-password', 8);

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { identifier, password } = req.body || {};
    if (!identifier || !password) throw new HttpError(400, 'MISSING_FIELDS', 'Enter your roll number (or email) and password.');
    const u = db.prepare('SELECT * FROM users WHERE rollNumber = ? OR email = ?').get(String(identifier).trim(), String(identifier).trim());
    const ok = await bcrypt.compare(String(password), u ? u.passwordHash : DUMMY);   // same work whether user exists or not
    if (!u || !ok) throw new HttpError(401, 'BAD_CREDENTIALS', 'Wrong roll number/email or password.');
    res.json({ token: signToken(u), user: pub(u) });
  } catch (e) { next(e); }
});

const pub = (u) => ({ id: u.id, name: u.name, rollNumber: u.rollNumber, email: u.email, role: u.role, semester: u.semester, department: u.department, program: u.program, feeDefaulter: !!u.feeDefaulter });

router.get('/me', authenticate, (req, res) => {
  const user = pub(req.user);
  if (user.role === 'student') user.slot = slotState(user.rollNumber);
  res.json({ user });
});

// Logout invalidates the token on the server too (token version bump)
router.post('/logout', authenticate, (req, res) => {
  db.prepare('UPDATE users SET tokenVersion = tokenVersion + 1 WHERE id = ?').run(req.user.id);
  res.json({ message: 'Logged out.' });
});

module.exports = router;
