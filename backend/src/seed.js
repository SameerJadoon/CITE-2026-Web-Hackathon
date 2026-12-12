// Repeatable seed: wipes the database and loads the provided dataset (see seed-data/).
const path = require('path');
const bcrypt = require('bcryptjs');
const { db, initSchema } = require('./db');
const fees = require('./services/fees');

const load = (n) => require(path.join(__dirname, '..', 'seed-data', `${n}.json`));
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const minutes = (m) => m * 60000;

initSchema({ drop: true });

db.transaction(() => {
  // users (passwords hashed with bcrypt; plain text is never stored)
  const insU = db.prepare('INSERT INTO users (name,rollNumber,email,passwordHash,role,semester,department,program,feeDefaulter) VALUES (?,?,?,?,?,?,?,?,?)');
  const hashes = new Map();
  for (const u of load('users')) {
    insU.run(u.name, u.rollNumber, u.email, bcrypt.hashSync(u.password, 8), u.role, u.semester === '' ? null : Number(u.semester), u.department, u.program || null, u.feeDefaulter ? 1 : 0);
  }
  const uid = new Map(db.prepare('SELECT id, rollNumber FROM users').all().map((r) => [r.rollNumber, r.id]));
  const adminId = uid.get('ADMIN-001');

  // courses + catalog
  const insC = db.prepare('INSERT INTO courses (code,title,creditHours,semester,department,totalSeats,enrolledCount) VALUES (?,?,?,?,?,?,?)');
  load('courses').forEach((c) => insC.run(c.code, c.title, c.creditHours, c.semester, c.department, c.totalSeats, c.enrolledCount));
  const cid = new Map(db.prepare('SELECT id, code FROM courses').all().map((r) => [r.code, r.id]));
  const insCat = db.prepare('INSERT INTO catalog (code,title,creditHours,semester) VALUES (?,?,?,?)');
  const catalog = new Map();
  load('course_catalog').forEach((c) => { insCat.run(c.courseCode, c.title, c.creditHours, c.semester); catalog.set(c.courseCode, c); });

  // registrations (timestamps moved to "just before the seed" so FIFO waitlists behave)
  const regs = load('registrations').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const insR = db.prepare('INSERT INTO registrations (studentId,courseId,status,createdAt,updatedAt) VALUES (?,?,?,?,?)');
  regs.forEach((r, i) => { const t = iso(now - minutes(regs.length - i + 5)); insR.run(uid.get(r.rollNumber), cid.get(r.courseCode), r.status, t, t); });

  // challans + tamper-evident ledger for paid ones (in payment order)
  const insCh = db.prepare('INSERT INTO challans (challanNumber,studentId,term,amount,dueDate,status,paidAt,verificationCode) VALUES (?,?,?,?,?,?,?,?)');
  const ch = load('challans');
  ch.forEach((c) => insCh.run(c.challanNumber, uid.get(c.rollNumber), c.term, c.amount, c.dueDate, c.status, c.paidAt ? iso(Date.parse(c.paidAt)) : null, c.verificationCode || null));
  db.prepare("SELECT * FROM challans WHERE status='paid' ORDER BY paidAt, id").all().forEach((c) => fees.appendLedger(c));

  // registration windows: open ones are shifted to cover "now" so the demo works on any day; semester 4 stays CLOSED on purpose
  const insW = db.prepare('INSERT INTO registrationWindows (semester,startTime,endTime,isOpen) VALUES (?,?,?,?)');
  load('registration_windows').forEach((w) => {
    if (w.isOpen) insW.run(w.semester, iso(now - 864e5), iso(now + 7 * 864e5), 1);
    else insW.run(w.semester, iso(Date.parse(w.opensAt)), iso(Date.parse(w.closesAt)), 0);
  });

  // staggered slots: same spacing as the dataset, shifted so the first slot started an hour ago
  const slots = load('registration_slots');
  const first = Math.min(...slots.map((s) => Date.parse(s.slotStart)));
  const insS = db.prepare('INSERT INTO registrationSlots (rollNumber,semester,slotStart,slotEnd) VALUES (?,?,?,?)');
  slots.forEach((s) => insS.run(s.rollNumber, s.semester, iso(now - minutes(60) + (Date.parse(s.slotStart) - first)), iso(now - minutes(60) + (Date.parse(s.slotEnd) - first))));
  db.prepare("INSERT INTO settings (key,value) VALUES ('enforceSlots','0')").run();

  // date sheet (contains the deliberate clashes; NOT published)
  const insE = db.prepare("INSERT INTO exams (courseId,kind,title,type,date,startTime,room,durationMinutes,totalMarks,isDateSheetPublished,isResultPublished,createdBy) VALUES (?, 'datesheet',?,?,?,?,?,?,?,0,0,?)");
  load('date_sheet_exams').forEach((e) => insE.run(cid.get(e.courseCode), e.title, e.type, e.date, e.startTime, e.room, e.durationMinutes, e.totalMarks, adminId));

  // online MCQ exams (windows relative to the moment of seeding)
  const teacherId = uid.get('TCH-001');
  const insO = db.prepare("INSERT INTO exams (courseId,kind,title,type,durationMinutes,totalMarks,questions,opensAt,closesAt,createdBy) VALUES (?, 'online',?, 'quiz', ?,?,?,?,?,?)");
  load('online_exams').forEach((e) => insO.run(cid.get(e.courseCode), e.title, e.durationMinutes, e.questions.reduce((s, q) => s + q.marks, 0), JSON.stringify(e.questions),
    iso(now + minutes(e.opensInMinutes)), iso(now + minutes(e.closesInMinutes)), teacherId));

  // published history (semesters 1..7); grades are recomputed from marks by the scale, never trusted from the file
  const insRes = db.prepare('INSERT INTO results (studentId,examId,courseCode,courseTitle,examTitle,creditHours,semester,marks,totalMarks,isPublished,publishedAt) VALUES (?,NULL,?,?,?,?,?,?,?,1,?)');
  const t0 = iso(now);
  load('results_history').forEach((r) => insRes.run(uid.get(r.rollNumber), r.courseCode, (catalog.get(r.courseCode) || {}).title || r.courseCode, 'Final', r.creditHours, r.semester, r.marks, r.totalMarks, t0));
})();

const n = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
console.log(`Seeded: ${n('users')} users, ${n('courses')} courses, ${n('registrations')} registrations, ${n('challans')} challans, ${n('exams')} exams, ${n('results')} results.`);
console.log('Demo logins: ADMIN-001 / Admin@123 | TCH-001 / Teacher@123 | FA24-BCS-001 / Student@123');
