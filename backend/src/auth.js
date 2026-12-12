const jwt = require('jsonwebtoken');
const { db } = require('./db');
const { JWT_SECRET, JWT_EXPIRES } = require('./config');
const { HttpError } = require('./util');

const signToken = (u) => jwt.sign({ id: u.id, role: u.role, tv: u.tokenVersion }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
const getUser = db.prepare('SELECT id, name, rollNumber, email, role, semester, department, program, feeDefaulter, tokenVersion FROM users WHERE id = ?');

function authenticate(req, _res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return next(new HttpError(401, 'NO_TOKEN', 'Please log in to continue.'));
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); } catch { return next(new HttpError(401, 'BAD_TOKEN', 'Your session has expired. Please log in again.')); }
  const user = getUser.get(payload.id);
  if (!user || user.tokenVersion !== payload.tv) return next(new HttpError(401, 'SESSION_ENDED', 'Your session has ended. Please log in again.'));
  req.user = user;
  next();
}
const requireRole = (...roles) => (req, _res, next) =>
  roles.includes(req.user.role) ? next() : next(new HttpError(403, 'FORBIDDEN', 'You do not have access to this resource.'));

module.exports = { signToken, authenticate, requireRole };
