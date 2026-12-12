const router = require('express').Router();
const { db } = require('../db');
const { authenticate, requireRole } = require('../auth');
const { HttpError, nowIso, toMs, examStartMs } = require('../util');
const ex = require('../services/exams');
const { paidChallan } = require('../services/registration');

router.use(authenticate, requireRole('student'));

// personalised date sheet: only published entries for courses the student is registered in
router.get('/datesheet/my', (req, res) => {
  const paid = !!paidChallan(req.user.id);
  const rows = db.prepare(`SELECT e.id, e.title, e.type, e.date, e.startTime, e.durationMinutes, e.room, e.totalMarks, e.isRevised, c.code courseCode, c.title courseTitle
    FROM exams e JOIN courses c ON c.id=e.courseId JOIN registrations r ON r.courseId=c.id AND r.studentId=? AND r.status='registered'
    WHERE e.kind='datesheet' AND e.isDateSheetPublished=1 ORDER BY e.date, e.startTime`).all(req.user.id);
  const published = db.prepare("SELECT COUNT(*) n FROM exams WHERE kind='datesheet' AND isDateSheetPublished=1").get().n > 0;
  res.json({ published, feePaid: paid, items: rows.map((r) => ({ ...r, isRevised: !!r.isRevised, blocked: !paid, blockedReason: paid ? null : 'Exam entry blocked: fee unpaid' })) });
});

// online exams of registered courses + their state for this student
router.get('/online/my', (req, res) => {
  const paid = !!paidChallan(req.user.id);
  const rows = db.prepare(`SELECT e.id, e.title, e.durationMinutes, e.totalMarks, e.opensAt, e.closesAt, c.code courseCode, c.title courseTitle,
      a.status attemptStatus, a.startedAt FROM exams e JOIN courses c ON c.id=e.courseId
      JOIN registrations r ON r.courseId=c.id AND r.studentId=? AND r.status='registered'
      LEFT JOIN examAttempts a ON a.examId=e.id AND a.studentId=? WHERE e.kind='online' ORDER BY e.opensAt`).all(req.user.id, req.user.id);
  const now = Date.now();
  res.json({ feePaid: paid, serverNow: nowIso(), items: rows.map((e) => {
    let state = 'upcoming';
    if (e.attemptStatus && e.attemptStatus !== 'in progress') state = 'attempted';
    else if (now > toMs(e.closesAt) && e.attemptStatus !== 'in progress') state = 'closed';
    else if (now >= toMs(e.opensAt)) state = e.attemptStatus === 'in progress' ? 'in progress' : 'open';
    const canTake = paid && (state === 'open' || state === 'in progress');
    return { ...e, state, canTake, blockedReason: !paid && (state === 'open' || state === 'in progress') ? 'Fee unpaid: exam entry blocked' : null };
  }) });
});

function loadExamForStudent(req) {
  const exam = db.prepare("SELECT * FROM exams WHERE id=? AND kind='online'").get(parseInt(req.params.id, 10));
  if (!exam) throw new HttpError(404, 'EXAM_NOT_FOUND', 'Exam not found.');
  const registered = db.prepare("SELECT 1 FROM registrations WHERE studentId=? AND courseId=? AND status='registered'").get(req.user.id, exam.courseId);
  if (!registered) throw new HttpError(403, 'NOT_REGISTERED', 'You are not registered in this course, so you cannot take its exam.');
  if (!paidChallan(req.user.id)) throw new HttpError(403, 'FEE_UNPAID', 'Exam entry blocked: your fee challan is unpaid.');
  return exam;
}

router.post('/:id/start', (req, res) => {
  const exam = loadExamForStudent(req);
  let attempt = db.prepare('SELECT * FROM examAttempts WHERE examId=? AND studentId=?').get(exam.id, req.user.id);
  if (attempt && attempt.status === 'in progress' && Date.now() > ex.deadlineMs(exam, attempt)) attempt = ex.finalize(exam, attempt, 'auto-submitted');
  if (attempt && attempt.status !== 'in progress') throw new HttpError(409, 'ALREADY_ATTEMPTED', 'You have already taken this exam. It can be taken only once.');
  if (!attempt) {
    const now = Date.now();
    if (now < toMs(exam.opensAt)) throw new HttpError(403, 'NOT_OPEN_YET', `This exam opens at ${exam.opensAt}.`);
    if (now > toMs(exam.closesAt)) throw new HttpError(403, 'EXAM_CLOSED', 'The window for this exam has closed.');
    try {
      db.prepare("INSERT INTO examAttempts (examId, studentId, answers, startedAt, status) VALUES (?,?,?,?,'in progress')").run(exam.id, req.user.id, JSON.stringify(Array(JSON.parse(exam.questions).length).fill(null)), nowIso());
    } catch { /* UNIQUE(examId, studentId): a parallel/double start just resumes the same attempt */ }
    attempt = db.prepare('SELECT * FROM examAttempts WHERE examId=? AND studentId=?').get(exam.id, req.user.id);
  }
  res.json({
    examId: exam.id, title: exam.title, startedAt: attempt.startedAt, deadline: new Date(ex.deadlineMs(exam, attempt)).toISOString(), serverNow: nowIso(),
    durationMinutes: exam.durationMinutes, questions: ex.publicQuestions(exam), answers: JSON.parse(attempt.answers),
  });
});

// save one answer as the student goes
router.post('/:id/answer', (req, res) => {
  const exam = loadExamForStudent(req);
  const attempt = db.prepare("SELECT * FROM examAttempts WHERE examId=? AND studentId=? AND status='in progress'").get(exam.id, req.user.id);
  if (!attempt) throw new HttpError(409, 'NO_ACTIVE_ATTEMPT', 'No active attempt for this exam.');
  if (Date.now() > ex.deadlineMs(exam, attempt)) { ex.finalize(exam, attempt, 'auto-submitted'); throw new HttpError(409, 'DEADLINE_PASSED', 'Time is up. Your saved answers have been submitted.'); }
  const { index, choice } = req.body || {};
  const qs = JSON.parse(exam.questions);
  if (!Number.isInteger(index) || index < 0 || index >= qs.length || (choice !== null && (!Number.isInteger(choice) || choice < 0 || choice >= qs[index].options.length))) throw new HttpError(400, 'BAD_ANSWER', 'Invalid answer.');
  const answers = JSON.parse(attempt.answers); answers[index] = choice;
  db.prepare('UPDATE examAttempts SET answers=? WHERE id=?').run(JSON.stringify(answers), attempt.id);
  res.json({ saved: true });
});

router.post('/:id/submit', (req, res) => {
  const exam = loadExamForStudent(req);
  const attempt = db.prepare('SELECT * FROM examAttempts WHERE examId=? AND studentId=?').get(exam.id, req.user.id);
  if (!attempt) throw new HttpError(409, 'NO_ACTIVE_ATTEMPT', 'You have not started this exam.');
  if (attempt.status !== 'in progress') throw new HttpError(409, 'ALREADY_SUBMITTED', 'This exam was already submitted.');
  if (Date.now() > ex.deadlineMs(exam, attempt)) {
    // late: the posted answers are ignored; only what was saved before the deadline is graded
    ex.finalize(exam, attempt, 'auto-submitted');
    throw new HttpError(409, 'DEADLINE_PASSED', 'Your submission arrived after the deadline and was rejected. Answers saved before time ran out were submitted automatically.');
  }
  const qs = JSON.parse(exam.questions);
  if (Array.isArray(req.body && req.body.answers)) {
    const merged = req.body.answers.slice(0, qs.length).map((a, i) => (Number.isInteger(a) && a >= 0 && a < qs[i].options.length ? a : null));
    while (merged.length < qs.length) merged.push(null);
    db.prepare('UPDATE examAttempts SET answers=? WHERE id=?').run(JSON.stringify(merged), attempt.id);
    attempt.answers = JSON.stringify(merged);
  }
  ex.finalize(exam, attempt, 'submitted');
  res.json({ message: 'Exam submitted. Your result will appear after the administration publishes it.' });
});

module.exports = router;
