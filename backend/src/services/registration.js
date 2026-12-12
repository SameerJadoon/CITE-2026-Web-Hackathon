const { db } = require('../db');
const { MAX_CREDITS } = require('../config');
const { HttpError, nowIso, toMs } = require('../util');
const cache = require('./cache');
const { notify } = require('./notify');

const getSetting = (k, d) => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : d; };

function windowState(semester) {
  const w = db.prepare('SELECT * FROM registrationWindows WHERE semester=?').get(semester);
  const now = Date.now();
  const open = !!w && !!w.isOpen && now >= toMs(w.startTime) && now <= toMs(w.endTime);
  return { window: w || null, open };
}

function slotState(rollNumber) {
  const s = db.prepare('SELECT * FROM registrationSlots WHERE rollNumber=?').get(rollNumber);
  const enforced = getSetting('enforceSlots', '0') === '1';
  const now = Date.now();
  const allowed = !enforced || !s || now >= toMs(s.slotStart);
  return { slot: s || null, enforced, allowed };
}

const paidChallan = (studentId) => db.prepare("SELECT 1 FROM challans WHERE studentId=? AND status='paid' LIMIT 1").get(studentId);
const creditsOf = (studentId) => db.prepare("SELECT COALESCE(SUM(c.creditHours),0) n FROM registrations r JOIN courses c ON c.id=r.courseId WHERE r.studentId=? AND r.status='registered'").get(studentId).n;

const takeSeat = db.prepare('UPDATE courses SET enrolledCount = enrolledCount + 1 WHERE id = ? AND enrolledCount < totalSeats');
const upsertReg = db.prepare(`INSERT INTO registrations (studentId, courseId, status, createdAt, updatedAt) VALUES (?,?,?,?,?)
  ON CONFLICT(studentId, courseId) DO UPDATE SET status=excluded.status, createdAt=excluded.createdAt, updatedAt=excluded.updatedAt`);

const registerTx = db.transaction((user, courseId, wantWaitlist) => {
  const course = db.prepare('SELECT * FROM courses WHERE id=?').get(courseId);
  if (!course) throw new HttpError(404, 'COURSE_NOT_FOUND', 'Course not found.');
  if (course.semester !== user.semester) throw new HttpError(403, 'WRONG_SEMESTER', `${course.code} is not offered for your semester.`);

  const { open, window } = windowState(user.semester);
  if (!open) throw new HttpError(403, 'WINDOW_CLOSED', window ? 'Registration window for your semester is closed.' : 'No registration window has been set for your semester.');
  const slot = slotState(user.rollNumber);
  if (!slot.allowed) throw new HttpError(403, 'SLOT_NOT_STARTED', `Your registration slot starts at ${slot.slot.slotStart}. Please come back then.`, { slotStart: slot.slot.slotStart });

  if (user.feeDefaulter) throw new HttpError(403, 'FEE_DEFAULTER', 'You are marked as a fee defaulter. Clear your dues at the accounts office first.');
  if (!paidChallan(user.id)) throw new HttpError(403, 'FEE_UNPAID', 'Your fee challan is unpaid. Please pay your fee before registering.');

  const existing = db.prepare('SELECT * FROM registrations WHERE studentId=? AND courseId=?').get(user.id, courseId);
  if (existing && existing.status !== 'dropped') {
    throw new HttpError(409, 'ALREADY_REGISTERED', existing.status === 'waitlisted' ? 'You are already on the waitlist for this course.' : 'You are already registered in this course.');
  }
  const credits = creditsOf(user.id);
  if (credits + course.creditHours > MAX_CREDITS) {
    throw new HttpError(409, 'CREDIT_LIMIT', `Credit limit exceeded: you have ${credits} credit hours and ${course.code} adds ${course.creditHours} (maximum ${MAX_CREDITS}).`);
  }
  const ts = nowIso();
  // ATOMIC seat claim: the check and the increment are ONE statement, so two requests can never take the same seat.
  if (takeSeat.run(courseId).changes === 1) {
    upsertReg.run(user.id, courseId, 'registered', ts, ts);
    return { status: 'registered', message: `Registered in ${course.code}.` };
  }
  if (!wantWaitlist) throw new HttpError(409, 'COURSE_FULL', `${course.code} is full. You can join the waitlist.`, { canWaitlist: true });
  upsertReg.run(user.id, courseId, 'waitlisted', ts, ts);
  const pos = waitPosition(courseId, user.id);
  return { status: 'waitlisted', position: pos, message: `${course.code} is full. You are standby #${pos} on the waitlist.` };
});

const waitPosition = (courseId, studentId) => db.prepare("SELECT studentId FROM registrations WHERE courseId=? AND status='waitlisted' ORDER BY createdAt, id").all(courseId).findIndex((r) => r.studentId === studentId) + 1;

// Give free seats to waitlisted students in FIFO order (skips students who became ineligible).
function promoteWaitlist(courseId) {
  const course = db.prepare('SELECT * FROM courses WHERE id=?').get(courseId);
  const promoted = [];
  const queue = db.prepare("SELECT r.id, r.studentId, u.feeDefaulter FROM registrations r JOIN users u ON u.id=r.studentId WHERE r.courseId=? AND r.status='waitlisted' ORDER BY r.createdAt, r.id").all(courseId);
  for (const q of queue) {
    if (q.feeDefaulter || !paidChallan(q.studentId)) continue;
    if (creditsOf(q.studentId) + course.creditHours > MAX_CREDITS) continue;
    if (takeSeat.run(courseId).changes !== 1) break; // no seat left
    db.prepare("UPDATE registrations SET status='registered', updatedAt=? WHERE id=?").run(nowIso(), q.id);
    notify(q.studentId, `Good news! A seat opened in ${course.code} ${course.title} and you were moved from the waitlist to registered.`);
    promoted.push(q.studentId);
  }
  return promoted;
}

const dropTx = db.transaction((user, regId) => {
  const reg = db.prepare('SELECT r.*, c.code FROM registrations r JOIN courses c ON c.id=r.courseId WHERE r.id=?').get(regId);
  if (!reg || reg.studentId !== user.id) throw new HttpError(404, 'REGISTRATION_NOT_FOUND', 'Registration not found.');
  if (reg.status === 'dropped') throw new HttpError(409, 'ALREADY_DROPPED', 'This course is already dropped.');
  if (!windowState(user.semester).open) throw new HttpError(403, 'WINDOW_CLOSED', 'Registration window is closed, so courses cannot be dropped now.');
  db.prepare("UPDATE registrations SET status='dropped', updatedAt=? WHERE id=?").run(nowIso(), regId);
  let promoted = [];
  if (reg.status === 'registered') {
    db.prepare('UPDATE courses SET enrolledCount = enrolledCount - 1 WHERE id=? AND enrolledCount > 0').run(reg.courseId);
    promoted = promoteWaitlist(reg.courseId);
  }
  return { message: `Dropped ${reg.code}.`, promotedCount: promoted.length };
});

function register(user, courseId, wantWaitlist) {
  const r = registerTx.immediate(user, courseId, wantWaitlist);
  cache.clear();
  return r;
}
function drop(user, regId) {
  const r = dropTx.immediate(user, regId);
  cache.clear();
  return r;
}
const promoteTx = db.transaction((courseId) => promoteWaitlist(courseId));

module.exports = { waitPosition, register, drop, windowState, slotState, promoteWaitlist, promoteTx, paidChallan, creditsOf, getSetting };
