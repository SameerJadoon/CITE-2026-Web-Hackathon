const router = require('express').Router();
const { rateLimit } = require('express-rate-limit');
const { db } = require('../db');
const { authenticate, requireRole } = require('../auth');
const { HttpError } = require('../util');
const { MAX_CREDITS, REGISTER_LIMIT_PER_10S } = require('../config');
const reg = require('../services/registration');
const cache = require('../services/cache');

router.use(['/courses', '/registrations'], authenticate, requireRole('student'));

// courses of the student's semester (cached few seconds; light payload)
router.get('/courses', (req, res) => {
  const key = `courses:${req.user.semester}`;
  let list = cache.get(key);
  let cached = true;
  if (!list) {
    cached = false;
    list = cache.set(key, db.prepare('SELECT id, code, title, creditHours, totalSeats, enrolledCount FROM courses WHERE semester=? ORDER BY code').all(req.user.semester));
  }
  const mine = new Map(db.prepare("SELECT courseId, id, status FROM registrations WHERE studentId=? AND status!='dropped'").all(req.user.id).map((r) => [r.courseId, r]));
  const q = String(req.query.q || '').toLowerCase();
  const filtered = q ? list.filter((c) => c.code.toLowerCase().includes(q) || c.title.toLowerCase().includes(q)) : list;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1), limit = Math.min(100, parseInt(req.query.limit, 10) || 50);
  const items = filtered.slice((page - 1) * limit, page * limit).map((c) => {
    const m = mine.get(c.id);
    return { ...c, seatsLeft: c.totalSeats - c.enrolledCount, myStatus: m ? m.status : null, myRegistrationId: m ? m.id : null };
  });
  const ws = reg.windowState(req.user.semester);
  res.set('X-Cache', cached ? 'HIT' : 'MISS');
  res.json({ items, total: filtered.length, page, limit, windowOpen: ws.open, window: ws.window, slot: reg.slotState(req.user.rollNumber), maxCredits: MAX_CREDITS, credits: reg.creditsOf(req.user.id) });
});

// per-user key so 50 different students are never throttled together; one user spamming is
const registerLimiter = rateLimit({
  windowMs: 10_000, limit: REGISTER_LIMIT_PER_10S, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `u${req.user.id}`, validate: false,
  handler: (_req, _res, next) => next(new HttpError(429, 'SLOW_DOWN', 'You are sending requests too fast. Please wait a few seconds.')),
});

router.post('/registrations', registerLimiter, (req, res) => {
  const courseId = parseInt(req.body && req.body.courseId, 10);
  if (!courseId) throw new HttpError(400, 'MISSING_COURSE', 'courseId is required.');
  const r = reg.register(req.user, courseId, !!req.body.waitlist);
  res.status(201).json(r);
});

router.delete('/registrations/:id', (req, res) => {
  res.json(reg.drop(req.user, parseInt(req.params.id, 10)));
});

router.get('/registrations/my', (req, res) => {
  const rows = db.prepare(`SELECT r.id, r.status, r.createdAt, c.id courseId, c.code, c.title, c.creditHours FROM registrations r JOIN courses c ON c.id=r.courseId
    WHERE r.studentId=? AND r.status!='dropped' ORDER BY r.status, c.code`).all(req.user.id);
  const items = rows.map((r) => ({ ...r, waitlistPosition: r.status === 'waitlisted' ? reg.waitPosition(r.courseId, req.user.id) : null }));
  const totalCredits = items.filter((r) => r.status === 'registered').reduce((s, r) => s + r.creditHours, 0);
  res.json({ items, totalCredits, maxCredits: MAX_CREDITS, windowOpen: reg.windowState(req.user.semester).open });
});

module.exports = router;
