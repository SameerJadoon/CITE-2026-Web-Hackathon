const { db } = require('../db');
const { HttpError, nowIso, toMs, examStartMs } = require('../util');
const { notify } = require('./notify');

const listJoined = () => db.prepare(`SELECT e.*, c.code courseCode, c.title courseTitle, c.semester courseSemester FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.kind='datesheet'`).all();

const span = (e) => { const s = examStartMs(e.date, e.startTime); return [s, s + e.durationMinutes * 60000]; };

function pairClashes(a, b) {
  const [as, ae] = span(a), [bs, be] = span(b);
  if (!(as < be && bs < ae)) return [];
  const out = [];
  if (a.room && b.room && a.room.trim().toLowerCase() === b.room.trim().toLowerCase()) {
    out.push({ type: 'ROOM', message: `Room clash: ${a.courseCode} and ${b.courseCode} both use ${a.room} at overlapping times.` });
  }
  const shared = db.prepare(`SELECT COUNT(*) n FROM registrations r1 JOIN registrations r2 ON r1.studentId=r2.studentId
    WHERE r1.courseId=? AND r2.courseId=? AND r1.status='registered' AND r2.status='registered'`).get(a.courseId, b.courseId).n;
  if (a.courseSemester === b.courseSemester || shared > 0) {
    out.push({ type: 'STUDENT', message: `Student clash: ${a.courseCode} and ${b.courseCode} overlap and the same students take both${shared ? ` (${shared} registered in both)` : ' (same semester)'}.` });
  }
  return out;
}

function clashesForEntry(entry, excludeId) {
  const others = listJoined().filter((o) => o.id !== excludeId && o.date === entry.date);
  const res = [];
  for (const o of others) for (const c of pairClashes(entry, o)) res.push({ ...c, withExamId: o.id });
  return res;
}

function allClashes() {
  const list = listJoined();
  const res = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    if (list[i].date !== list[j].date) continue;
    for (const c of pairClashes(list[i], list[j])) res.push({ ...c, examIds: [list[i].id, list[j].id], courses: [list[i].courseCode, list[j].courseCode] });
  }
  return res;
}

function notifyCourseStudents(courseId, message) {
  const ids = db.prepare("SELECT studentId FROM registrations WHERE courseId=? AND status='registered'").all(courseId);
  ids.forEach((r) => notify(r.studentId, message));
  return ids.length;
}

// ---- Online exam attempts ----
const deadlineMs = (exam, attempt) => toMs(attempt.startedAt) + exam.durationMinutes * 60000;

function grade(exam, answers) {
  const qs = JSON.parse(exam.questions || '[]');
  return qs.reduce((sum, q, i) => sum + (answers[i] === q.correctIndex ? q.marks : 0), 0);
}

function finalize(exam, attempt, status) {
  const answers = JSON.parse(attempt.answers || '[]');
  const score = grade(exam, answers);
  const submittedAt = status === 'auto-submitted' ? new Date(Math.min(Date.now(), deadlineMs(exam, attempt))).toISOString() : nowIso();
  db.prepare("UPDATE examAttempts SET status=?, score=?, submittedAt=? WHERE id=? AND status='in progress'").run(status, score, submittedAt, attempt.id);
  return db.prepare('SELECT * FROM examAttempts WHERE id=?').get(attempt.id);
}

function sweepExpired() {
  const rows = db.prepare("SELECT a.*, e.durationMinutes, e.questions FROM examAttempts a JOIN exams e ON e.id=a.examId WHERE a.status='in progress'").all();
  let n = 0;
  for (const a of rows) if (Date.now() > deadlineMs(a, a)) { finalize(a, a, 'auto-submitted'); n++; }
  return n;
}

const publicQuestions = (exam) => JSON.parse(exam.questions || '[]').map((q) => ({ text: q.text, options: q.options, marks: q.marks }));  // NO correctIndex

function validateQuestions(questions) {
  if (!Array.isArray(questions) || questions.length < 10) throw new HttpError(400, 'NEED_10_QUESTIONS', 'An online exam needs at least 10 multiple-choice questions.');
  questions.forEach((q, i) => {
    if (!q.text || !Array.isArray(q.options) || q.options.length < 2 || !Number.isInteger(q.correctIndex) || q.correctIndex < 0 || q.correctIndex >= q.options.length || !(Number(q.marks) > 0)) {
      throw new HttpError(400, 'BAD_QUESTION', `Question ${i + 1} is invalid (needs text, 2+ options, a valid correct option and marks > 0).`);
    }
  });
}

module.exports = { listJoined, clashesForEntry, allClashes, notifyCourseStudents, deadlineMs, finalize, sweepExpired, publicQuestions, validateQuestions, grade };
