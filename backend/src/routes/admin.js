const router = require('express').Router();
const { db } = require('../db');
const { authenticate, requireRole } = require('../auth');
const { HttpError, nowIso, toMs, gradeFor, round, paginate, pageMeta, toCsv } = require('../util');
const reg = require('../services/registration');
const ex = require('../services/exams');
const fees = require('../services/fees');
const cache = require('../services/cache');
const { notify } = require('../services/notify');
const fixture = require('../services/loadfixture');

router.use(authenticate);
const admin = requireRole('admin');
const staff = requireRole('admin', 'teacher');   // teachers: create exams and enter marks

// ---------- dashboard ----------
router.get('/stats', admin, (_req, res) => {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const day = new Date(); day.setHours(0, 0, 0, 0);
  res.json({
    totalStudents: one("SELECT COUNT(*) n FROM users WHERE role='student'").n,
    challans: {
      paid: one("SELECT COUNT(*) n FROM challans WHERE status='paid'").n,
      unpaid: one("SELECT COUNT(*) n FROM challans WHERE status='generated'").n,
      rejected: one("SELECT COUNT(*) n FROM challans WHERE status='rejected'").n,
    },
    registrationsToday: one("SELECT COUNT(*) n FROM registrations WHERE status!='dropped' AND createdAt >= ?", day.toISOString()).n,
    totalRegistrations: one("SELECT COUNT(*) n FROM registrations WHERE status='registered'").n,
    nearlyFull: db.prepare("SELECT id, code, title, totalSeats, enrolledCount FROM courses WHERE totalSeats > 0 AND enrolledCount * 100 >= totalSeats * 80 ORDER BY (enrolledCount * 1.0 / totalSeats) DESC").all(),
  });
});

// ---------- students (search + pagination) ----------
router.get('/students', admin, (req, res) => {
  const { page, limit, offset } = paginate(req);
  const q = `%${String(req.query.q || '').trim()}%`;
  const sem = parseInt(req.query.semester, 10);
  const where = "u.role='student' AND (u.name LIKE ? OR u.rollNumber LIKE ?)" + (sem ? ' AND u.semester=?' : '');
  const args = sem ? [q, q, sem] : [q, q];
  const total = db.prepare(`SELECT COUNT(*) n FROM users u WHERE ${where}`).get(...args).n;
  const items = db.prepare(`SELECT u.id, u.name, u.rollNumber, u.email, u.semester, u.program, u.feeDefaulter,
      (SELECT status FROM challans c WHERE c.studentId=u.id ORDER BY c.id DESC LIMIT 1) challanStatus
      FROM users u WHERE ${where} ORDER BY u.rollNumber LIMIT ? OFFSET ?`).all(...args, limit, offset);
  res.json({ items: items.map((i) => ({ ...i, feeDefaulter: !!i.feeDefaulter })), ...pageMeta(page, limit, total) });
});

// ---------- courses ----------
router.get('/courses', staff, (req, res) => {
  const { page, limit, offset } = paginate(req, 50);
  const q = `%${String(req.query.q || '').trim()}%`;
  const total = db.prepare('SELECT COUNT(*) n FROM courses WHERE code LIKE ? OR title LIKE ?').get(q, q).n;
  const items = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM registrations r WHERE r.courseId=c.id AND r.status='waitlisted') waitlisted
    FROM courses c WHERE code LIKE ? OR title LIKE ? ORDER BY semester, code LIMIT ? OFFSET ?`).all(q, q, limit, offset);
  res.json({ items, ...pageMeta(page, limit, total) });
});

function courseFields(b, partial) {
  const out = {};
  const need = (k, ok, msg) => { if (b[k] !== undefined) { if (!ok(b[k])) throw new HttpError(400, 'BAD_FIELD', msg); out[k] = b[k]; } else if (!partial) throw new HttpError(400, 'MISSING_FIELD', msg); };
  need('code', (v) => /^[A-Za-z0-9-]{3,12}$/.test(v), 'Course code must be 3-12 letters/digits.');
  need('title', (v) => String(v).trim().length > 2, 'Title is required.');
  need('creditHours', (v) => Number.isInteger(+v) && v >= 1 && v <= 6, 'Credit hours must be 1-6.');
  need('semester', (v) => Number.isInteger(+v) && v >= 1 && v <= 8, 'Semester must be 1-8.');
  need('totalSeats', (v) => Number.isInteger(+v) && v >= 0 && v <= 1000, 'Seats must be 0-1000.');
  if (b.department !== undefined) out.department = String(b.department);
  return out;
}
router.post('/courses', admin, (req, res) => {
  const f = courseFields(req.body || {}, false);
  try {
    const id = db.prepare('INSERT INTO courses (code,title,creditHours,semester,department,totalSeats,enrolledCount) VALUES (?,?,?,?,?,?,0)')
      .run(String(f.code).toUpperCase(), f.title, +f.creditHours, +f.semester, f.department || 'Computing', +f.totalSeats).lastInsertRowid;
    cache.clear();
    res.status(201).json({ id: Number(id), message: 'Course added.' });
  } catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'DUPLICATE_CODE', 'A course with this code already exists.'); throw e; }
});
router.patch('/courses/:id', admin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const c = db.prepare('SELECT * FROM courses WHERE id=?').get(id);
  if (!c) throw new HttpError(404, 'COURSE_NOT_FOUND', 'Course not found.');
  const f = courseFields(req.body || {}, true);
  if (f.totalSeats !== undefined && +f.totalSeats < c.enrolledCount) throw new HttpError(409, 'SEATS_BELOW_ENROLLED', `Cannot set seats below the ${c.enrolledCount} students already enrolled.`);
  const next = { ...c, ...f, code: f.code ? String(f.code).toUpperCase() : c.code };
  db.transaction(() => {
    db.prepare('UPDATE courses SET code=?, title=?, creditHours=?, semester=?, department=?, totalSeats=? WHERE id=?').run(next.code, next.title, +next.creditHours, +next.semester, next.department, +next.totalSeats, id);
    if (+next.totalSeats > c.totalSeats) reg.promoteWaitlist(id);   // new seats go to the waitlist first
  }).immediate();
  cache.clear();
  res.json({ message: 'Course updated.' });
});

router.get('/courses/:id/registrations', admin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const course = db.prepare('SELECT code, title FROM courses WHERE id=?').get(id);
  if (!course) throw new HttpError(404, 'COURSE_NOT_FOUND', 'Course not found.');
  const status = ['registered', 'waitlisted', 'dropped'].includes(req.query.status) ? req.query.status : null;
  const rows = db.prepare(`SELECT u.rollNumber, u.name, u.semester, u.program, r.status, r.createdAt FROM registrations r JOIN users u ON u.id=r.studentId
    WHERE r.courseId=? ${status ? 'AND r.status=?' : "AND r.status!='dropped'"} ORDER BY r.status, r.createdAt`).all(...(status ? [id, status] : [id]));
  if (req.query.format === 'csv') {
    res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="registrations_${course.code}.csv"` });
    return res.send(toCsv(rows, ['rollNumber', 'name', 'semester', 'program', 'status', 'createdAt']));
  }
  res.json({ course, items: rows });
});

// ---------- registration window + settings ----------
router.get('/window', admin, (_req, res) => {
  const items = db.prepare('SELECT * FROM registrationWindows ORDER BY semester').all().map((w) => ({ ...w, isOpen: !!w.isOpen, effectivelyOpen: reg.windowState(w.semester).open }));
  res.json({ items });
});
router.patch('/window', admin, (req, res) => {
  const { semester, isOpen, startTime, endTime } = req.body || {};
  const w = db.prepare('SELECT * FROM registrationWindows WHERE semester=?').get(semester);
  if (!w) throw new HttpError(404, 'WINDOW_NOT_FOUND', 'No window exists for that semester.');
  let s = startTime ? new Date(startTime) : new Date(w.startTime), e = endTime ? new Date(endTime) : new Date(w.endTime);
  if (isNaN(s) || isNaN(e) || e <= s) throw new HttpError(400, 'BAD_TIMES', 'Invalid start/end time.');
  const open = isOpen === undefined ? !!w.isOpen : !!isOpen;
  if (open && isOpen !== undefined && !startTime && !endTime) {   // plain "Open now": make sure the time range really covers now
    const now = new Date();
    if (s > now) s = now;
    if (e < now) e = new Date(now.getTime() + 7 * 864e5);
  }
  db.prepare('UPDATE registrationWindows SET isOpen=?, startTime=?, endTime=? WHERE semester=?').run(open ? 1 : 0, s.toISOString(), e.toISOString(), semester);
  res.json({ message: `Registration for semester ${semester} is now ${open ? 'OPEN' : 'CLOSED'}.` });
});
router.get('/settings', admin, (_req, res) => res.json({ enforceSlots: reg.getSetting('enforceSlots', '0') === '1' }));
router.patch('/settings', admin, (req, res) => {
  if (req.body && req.body.enforceSlots !== undefined) db.prepare("INSERT INTO settings (key,value) VALUES ('enforceSlots',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(req.body.enforceSlots ? '1' : '0');
  res.json({ enforceSlots: reg.getSetting('enforceSlots', '0') === '1' });
});

// ---------- challans ----------
router.get('/challans', admin, (req, res) => {
  const { page, limit, offset } = paginate(req);
  const status = ['generated', 'paid', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const q = `%${String(req.query.q || '').trim()}%`;
  const where = `(c.challanNumber LIKE ? OR u.rollNumber LIKE ? OR u.name LIKE ?)${status ? ' AND c.status=?' : ''}`;
  const args = status ? [q, q, q, status] : [q, q, q];
  const total = db.prepare(`SELECT COUNT(*) n FROM challans c JOIN users u ON u.id=c.studentId WHERE ${where}`).get(...args).n;
  const items = db.prepare(`SELECT c.id, c.challanNumber, c.amount, c.status, c.dueDate, c.paidAt, u.rollNumber, u.name FROM challans c JOIN users u ON u.id=c.studentId
    WHERE ${where} ORDER BY c.challanNumber LIMIT ? OFFSET ?`).all(...args, limit, offset);
  res.json({ items, ...pageMeta(page, limit, total) });
});
router.patch('/challans/:id/reject', admin, (req, res) => {
  const r = db.prepare("UPDATE challans SET status='rejected' WHERE id=? AND status!='rejected'").run(parseInt(req.params.id, 10));
  if (!r.changes) throw new HttpError(404, 'NOT_FOUND_OR_REJECTED', 'Challan not found or already rejected.');
  res.json({ message: 'Challan marked as rejected.' });
});
router.get('/ledger/verify', admin, (_req, res) => res.json(fees.verifyLedger()));

// ---------- exams / date sheet ----------
router.get('/exams', staff, (req, res) => {
  const kind = req.query.kind === 'online' ? 'online' : req.query.kind === 'datesheet' ? 'datesheet' : null;
  const rows = db.prepare(`SELECT e.id, e.kind, e.title, e.type, e.date, e.startTime, e.durationMinutes, e.room, e.totalMarks, e.opensAt, e.closesAt, e.isDateSheetPublished, e.isResultPublished, e.isRevised,
      c.code courseCode, c.semester, (SELECT COUNT(*) FROM results r WHERE r.examId=e.id) resultCount,
      (SELECT COUNT(*) FROM examAttempts a WHERE a.examId=e.id AND a.status!='in progress') attemptCount
      FROM exams e JOIN courses c ON c.id=e.courseId ${kind ? 'WHERE e.kind=?' : ''} ORDER BY e.date, e.startTime, e.id`).all(...(kind ? [kind] : []));
  const clashes = ex.allClashes();
  res.json({ items: rows.map((r) => ({ ...r, isDateSheetPublished: !!r.isDateSheetPublished, isResultPublished: !!r.isResultPublished, isRevised: !!r.isRevised, hasClash: clashes.some((c) => c.examIds.includes(r.id)) })), clashes });
});
router.get('/datesheet/clashes', admin, (_req, res) => res.json({ clashes: ex.allClashes() }));

const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d), timeOk = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

router.post('/exams', staff, (req, res) => {
  const b = req.body || {};
  const course = db.prepare('SELECT * FROM courses WHERE code=? OR id=?').get(String(b.courseCode || ''), parseInt(b.courseId, 10) || -1);
  if (!course) throw new HttpError(404, 'COURSE_NOT_FOUND', 'Course not found. Check the course code.');
  const dur = parseInt(b.durationMinutes, 10);
  if (!(dur > 0 && dur <= 600)) throw new HttpError(400, 'BAD_DURATION', 'Duration must be 1-600 minutes.');
  const isOnline = Array.isArray(b.questions);
  if (isOnline) {
    ex.validateQuestions(b.questions);
    if (!b.opensAt || !b.closesAt || isNaN(Date.parse(b.opensAt)) || isNaN(Date.parse(b.closesAt)) || Date.parse(b.closesAt) <= Date.parse(b.opensAt)) throw new HttpError(400, 'BAD_WINDOW', 'Set a valid open and close time for the exam.');
    const total = b.questions.reduce((s, q) => s + Number(q.marks), 0);
    const id = db.prepare("INSERT INTO exams (courseId,kind,title,type,durationMinutes,totalMarks,questions,opensAt,closesAt,createdBy) VALUES (?, 'online', ?, 'quiz', ?,?,?,?,?,?)")
      .run(course.id, b.title || `${course.code} Online Exam`, dur, total, JSON.stringify(b.questions), new Date(b.opensAt).toISOString(), new Date(b.closesAt).toISOString(), req.user.id).lastInsertRowid;
    return res.status(201).json({ id: Number(id), message: 'Online exam created.' });
  }
  if (req.user.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', 'Only the admin can edit the date sheet.');
  if (!dateOk(b.date) || !timeOk(b.startTime)) throw new HttpError(400, 'BAD_DATETIME', 'Use date YYYY-MM-DD and start time HH:MM.');
  if (!['midterm', 'final'].includes(b.type)) throw new HttpError(400, 'BAD_TYPE', 'Exam type must be midterm or final.');
  if (!b.room || !String(b.room).trim()) throw new HttpError(400, 'BAD_ROOM', 'Room is required.');
  const entry = { courseId: course.id, courseCode: course.code, courseSemester: course.semester, date: b.date, startTime: b.startTime, durationMinutes: dur, room: String(b.room).trim() };
  const clashes = ex.clashesForEntry(entry, null);
  if (clashes.length) throw new HttpError(409, 'CLASH', clashes.map((c) => c.message).join(' '), { clashes });
  const published = db.prepare("SELECT COUNT(*) n FROM exams WHERE kind='datesheet' AND isDateSheetPublished=1").get().n > 0 ? 1 : 0;
  const id = db.prepare("INSERT INTO exams (courseId,kind,title,type,date,startTime,room,durationMinutes,totalMarks,isDateSheetPublished,createdBy) VALUES (?, 'datesheet',?,?,?,?,?,?,?,?,?)")
    .run(course.id, b.title || `${b.type === 'final' ? 'Final' : 'Midterm'} Exam - ${course.title}`, b.type, b.date, b.startTime, entry.room, dur, parseInt(b.totalMarks, 10) || 100, published, req.user.id).lastInsertRowid;
  res.status(201).json({ id: Number(id), message: 'Date sheet entry added.' });
});

router.patch('/exams/:id', admin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const e = db.prepare("SELECT e.*, c.code courseCode, c.semester courseSemester FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.id=? AND e.kind='datesheet'").get(id);
  if (!e) throw new HttpError(404, 'EXAM_NOT_FOUND', 'Date sheet entry not found.');
  const b = req.body || {};
  const next = { ...e, date: b.date ?? e.date, startTime: b.startTime ?? e.startTime, room: b.room ? String(b.room).trim() : e.room, durationMinutes: b.durationMinutes ? parseInt(b.durationMinutes, 10) : e.durationMinutes };
  if (!dateOk(next.date) || !timeOk(next.startTime) || !(next.durationMinutes > 0)) throw new HttpError(400, 'BAD_DATETIME', 'Invalid date, time or duration.');
  const clashes = ex.clashesForEntry(next, id);
  if (clashes.length) throw new HttpError(409, 'CLASH', clashes.map((c) => c.message).join(' '), { clashes });
  const changed = next.date !== e.date || next.startTime !== e.startTime || next.room !== e.room || next.durationMinutes !== e.durationMinutes;
  const revised = changed && e.isDateSheetPublished ? 1 : e.isRevised;
  db.prepare('UPDATE exams SET date=?, startTime=?, room=?, durationMinutes=?, isRevised=? WHERE id=?').run(next.date, next.startTime, next.room, next.durationMinutes, revised, id);
  let notified = 0;
  if (changed && e.isDateSheetPublished) notified = ex.notifyCourseStudents(e.courseId, `Date sheet REVISED: ${e.courseCode} exam is now on ${next.date} at ${next.startTime} in ${next.room}.`);
  res.json({ message: `Entry updated${revised ? ' and marked Revised' : ''}${notified ? `; ${notified} students notified` : ''}.` });
});

// publish: blocked while clashes exist
router.patch('/datesheet/publish', admin, (_req, res) => {
  const clashes = ex.allClashes();
  if (clashes.length) throw new HttpError(409, 'CLASHES_EXIST', `Cannot publish: ${clashes.length} clash(es) must be resolved first.`, { clashes });
  const r = db.prepare("UPDATE exams SET isDateSheetPublished=1 WHERE kind='datesheet' AND isDateSheetPublished=0").run();
  const courses = db.prepare("SELECT DISTINCT courseId FROM exams WHERE kind='datesheet'").all();
  courses.forEach((c) => ex.notifyCourseStudents(c.courseId, 'The exam date sheet has been published. Check "My Date Sheet".'));
  res.json({ message: `Date sheet published (${r.changes} entries).`, published: r.changes });
});

// ---------- results ----------
const examOr404 = (id) => { const e = db.prepare('SELECT e.*, c.code courseCode, c.title courseTitle, c.creditHours, c.semester courseSemester FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.id=?').get(id); if (!e) throw new HttpError(404, 'EXAM_NOT_FOUND', 'Exam not found.'); return e; };

router.get('/exams/:id/results', staff, (req, res) => {
  const e = examOr404(parseInt(req.params.id, 10));
  ex.sweepExpired();
  const rows = db.prepare(`SELECT u.id studentId, u.rollNumber, u.name, a.score attemptScore, a.status attemptStatus, r.id resultId, r.marks, r.isPublished
    FROM users u LEFT JOIN examAttempts a ON a.examId=? AND a.studentId=u.id LEFT JOIN results r ON r.examId=? AND r.studentId=u.id
    WHERE u.id IN (SELECT studentId FROM registrations WHERE courseId=? AND status='registered' UNION SELECT studentId FROM examAttempts WHERE examId=? UNION SELECT studentId FROM results WHERE examId=?)
    ORDER BY u.rollNumber`).all(e.id, e.id, e.courseId, e.id, e.id);
  res.json({ exam: { id: e.id, title: e.title, kind: e.kind, courseCode: e.courseCode, totalMarks: e.totalMarks, isResultPublished: !!e.isResultPublished }, items: rows.map((r) => ({ ...r, isPublished: !!r.isPublished })) });
});

function upsertResult(e, studentId, marks, publish) {
  const ex1 = db.prepare('SELECT id FROM results WHERE examId=? AND studentId=?').get(e.id, studentId);
  if (ex1) { db.prepare('UPDATE results SET marks=? WHERE id=?').run(marks, ex1.id); return ex1.id; }
  return db.prepare('INSERT INTO results (studentId,examId,courseCode,courseTitle,examTitle,creditHours,semester,marks,totalMarks,isPublished,publishedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(studentId, e.id, e.courseCode, e.courseTitle, e.title, e.creditHours, e.courseSemester, marks, e.totalMarks, publish ? 1 : 0, publish ? nowIso() : null).lastInsertRowid;
}
router.put('/exams/:id/marks', staff, (req, res) => {
  const e = examOr404(parseInt(req.params.id, 10));
  const { rollNumber, marks } = req.body || {};
  const u = db.prepare("SELECT id FROM users WHERE rollNumber=? AND role='student'").get(String(rollNumber || ''));
  if (!u) throw new HttpError(404, 'STUDENT_NOT_FOUND', 'No student with that roll number.');
  const m = Number(marks);
  if (!Number.isFinite(m) || m < 0 || m > e.totalMarks) throw new HttpError(400, 'BAD_MARKS', `Marks must be between 0 and ${e.totalMarks}.`);
  upsertResult(e, u.id, m, e.isResultPublished);   // if already published, the correction shows (and CGPA updates) immediately
  res.json({ message: e.isResultPublished ? 'Marks corrected. GPA/CGPA updated automatically.' : 'Marks saved (not visible to students until published).' });
});
router.patch('/results/publish', admin, (req, res) => {
  const e = examOr404(parseInt(req.body && req.body.examId, 10));
  const out = db.transaction(() => {
    if (e.kind === 'online') {
      ex.sweepExpired();
      const attempts = db.prepare("SELECT studentId, score FROM examAttempts WHERE examId=? AND status!='in progress'").all(e.id);
      attempts.forEach((a) => { if (!db.prepare('SELECT 1 FROM results WHERE examId=? AND studentId=?').get(e.id, a.studentId)) upsertResult(e, a.studentId, a.score, 0); });
    }
    const n = db.prepare('SELECT COUNT(*) n FROM results WHERE examId=?').get(e.id).n;
    if (!n) throw new HttpError(409, 'NO_MARKS', 'There are no marks to publish for this exam yet.');
    db.prepare('UPDATE results SET isPublished=1, publishedAt=? WHERE examId=? AND isPublished=0').run(nowIso(), e.id);
    db.prepare('UPDATE exams SET isResultPublished=1 WHERE id=?').run(e.id);
    db.prepare('SELECT studentId FROM results WHERE examId=?').all(e.id).forEach((r) => notify(r.studentId, `Result published: ${e.courseCode} - ${e.title}.`));
    return n;
  }).immediate();
  res.json({ message: `Results published for ${out} students.`, published: out });
});

router.get('/results/course/:code', staff, (req, res) => {
  const rows = db.prepare(`SELECT u.rollNumber, u.name, r.examTitle, r.marks, r.totalMarks, r.isPublished FROM results r JOIN users u ON u.id=r.studentId WHERE r.courseCode=? AND r.examId IS NOT NULL ORDER BY u.rollNumber`).all(req.params.code);
  const withGrade = rows.map((r) => { const pct = r.totalMarks ? (r.marks / r.totalMarks) * 100 : 0; return { ...r, percentage: round(pct), grade: gradeFor(pct).grade, isPublished: r.isPublished ? 'yes' : 'no' }; });
  if (req.query.format === 'csv') {
    res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="results_${req.params.code}.csv"` });
    return res.send(toCsv(withGrade, ['rollNumber', 'name', 'examTitle', 'marks', 'totalMarks', 'percentage', 'grade', 'isPublished']));
  }
  const pcts = withGrade.map((r) => r.percentage);
  res.json({ count: rows.length, average: pcts.length ? round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null, highest: pcts.length ? Math.max(...pcts) : null, lowest: pcts.length ? Math.min(...pcts) : null, items: withGrade });
});

// ---------- "Chaos simulator": N students hit a small course at once ----------
router.post('/chaos', admin, async (req, res) => {
  const requests = Math.min(200, Math.max(2, parseInt(req.body && req.body.requests, 10) || 50));
  const seats = Math.min(20, Math.max(1, parseInt(req.body && req.body.seats, 10) || 5));
  if (!reg.windowState(6).open) throw new HttpError(409, 'WINDOW_CLOSED', 'Open the semester 6 registration window first.');
  const fx = fixture.create({ students: requests, seats, semester: 6 });
  try {
    const users = fx.studentIds.map((id) => db.prepare('SELECT * FROM users WHERE id=?').get(id));
    const outcomes = await Promise.all(users.map((u, i) => Promise.resolve().then(() => {
      try { return { n: i + 1, ok: reg.register(u, fx.courseId, false).status === 'registered' }; } catch (err) { return { n: i + 1, ok: false, code: err.code }; }
    })));
    const succeeded = outcomes.filter((o) => o.ok).length;
    const finalSeats = db.prepare('SELECT enrolledCount, totalSeats FROM courses WHERE id=?').get(fx.courseId);
    res.json({ requests, seats, succeeded, rejected: requests - succeeded, enrolledCount: finalSeats.enrolledCount, correct: succeeded === seats && finalSeats.enrolledCount === seats, outcomes });
  } finally { fixture.cleanup(fx); cache.clear(); }
});

module.exports = router;
