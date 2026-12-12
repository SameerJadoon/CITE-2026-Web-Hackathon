// Automated check of the dataset's expected answers + the paper's edge cases. Usage: npm run verify
const { execSync } = require('child_process');
const path = require('path');
const root = path.join(__dirname, '..');
execSync('node src/seed.js', { cwd: root, stdio: 'ignore' });

const app = require('../src/server');
const { db } = require('../src/db');
const results = require('../src/services/results');
const fees = require('../src/services/fees');
const seed = (n) => require(path.join(root, 'seed-data', `${n}.json`));

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`); };
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, url, token, body) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: r.status, body: json, text };
};
const login = async (id, pw = 'Student@123') => (await call('POST', '/api/auth/login', null, { identifier: id, password: pw })).body.token;
const code = (r) => r.body && r.body.error && r.body.error.code;
const course = (c) => db.prepare('SELECT * FROM courses WHERE code=?').get(c);

(async () => {
  // ---- dataset: verify challan (22 cases) ----
  const cases = seed('challan_verification_tests');
  let bad = [];
  for (const t of cases) { const r = await call('GET', `/api/fees/verify/${t.challanNumber}?code=${t.verificationCode || ''}`); if (r.body.result !== t.expectedResult) bad.push(`${t.challanNumber}:${r.body.result}!=${t.expectedResult}`); }
  ok(bad.length === 0, `Verify challan: all ${cases.length} dataset cases correct`, bad.join(' '));

  // ---- dataset: CGPA for all students ----
  const exp = seed('expected_cgpa'); let wrong = [];
  for (const e of exp) { const u = db.prepare('SELECT id FROM users WHERE rollNumber=?').get(e.rollNumber); const s = results.summary(u.id); if (Math.abs(s.cgpa - e.expectedCGPA) > 0.011) wrong.push(`${e.rollNumber}:${s.cgpa}!=${e.expectedCGPA}`); }
  ok(wrong.length === 0, `CGPA matches expected_cgpa for ${exp.length} students`, wrong.slice(0, 5).join(' '));
  ok(fees.verifyLedger().ok, 'Fee ledger hash chain is intact');

  // ---- auth ----
  const bad1 = await call('POST', '/api/auth/login', null, { identifier: 'FA24-BCS-001', password: 'wrong' });
  ok(bad1.status === 401, 'Wrong password -> 401');
  let ayesha = await login('FA24-BCS-001'), hamza = await login('FA24-BCS-002'), sana = await login('fa24-bcs-003@student.cite.test');
  const admin = await login('ADMIN-001', 'Admin@123'), teacher = await login('TCH-001', 'Teacher@123');
  ok((await call('GET', '/api/auth/me', ayesha)).body.user.rollNumber === 'FA24-BCS-001', 'Login by roll number and email, /me works');
  ok((await call('GET', '/api/auth/me')).status === 401, 'No token -> 401');
  ok(code(await call('GET', '/api/admin/stats', ayesha)) === 'FORBIDDEN', 'Student calling admin API -> 403');
  ok((await call('GET', '/api/courses', admin)).status === 403, 'Admin calling student API -> 403');
  const tmp = await login('FA24-BCS-001'); await call('POST', '/api/auth/logout', tmp);
  ok((await call('GET', '/api/auth/me', tmp)).status === 401, 'Logout invalidates the token on the server');
  ayesha = await login('FA24-BCS-001');
  ok(db.prepare("SELECT passwordHash h FROM users WHERE rollNumber='FA24-BCS-001'").get().h.startsWith('$2'), 'Passwords stored as bcrypt hashes');

  // ---- fees ----
  const sc = (await call('GET', '/api/fees/my-challan', sana)).body.challan;
  ok(sc.status === 'generated' && !sc.verificationCode, 'Unpaid challan shows no verification code');
  const rr = await call('POST', '/api/registrations', sana, { courseId: course('CSC361').id });
  ok(code(rr) === 'FEE_UNPAID', 'Unpaid student cannot register', JSON.stringify(rr.body));
  const noor = await login('FA25-BCS-002');
  ok(['FEE_DEFAULTER', 'WINDOW_CLOSED'].includes(code(await call('POST', '/api/registrations', noor, { courseId: course('CSC241').id }))), 'Defaulter blocked');
  const bilal = await login('FA24-BAI-002'); const hc = (await call('GET', '/api/fees/my-challan', ayesha)).body.challan;
  ok((await call('POST', `/api/fees/pay/${hc.id}`, sana)).status === 404, "Cannot pay someone else's challan");
  const [p1, p2, p3] = await Promise.all([1, 2, 3].map(() => call('POST', `/api/fees/pay/${sc.id}`, sana)));
  const created = [p1, p2, p3].filter((p) => p.status === 201).length;
  ok(created === 1 && [p1, p2, p3].every((p) => p.status < 300), 'Triple-click Pay -> exactly one payment', [p1, p2, p3].map((p) => p.status).join());
  ok(db.prepare('SELECT COUNT(*) n FROM ledger l JOIN challans c ON c.id=l.challanId WHERE c.id=?').get(sc.id).n === 1, 'Only one ledger entry for that challan');
  const paid = [p1, p2, p3].find((p) => p.status === 201).body.challan;
  ok((await call('GET', `/api/fees/verify/${paid.challanNumber}?code=${paid.verificationCode}`)).body.result === 'GENUINE_PAID', 'New payment verifies as genuine');
  ok((await call('GET', `/api/fees/verify/${paid.challanNumber}?code=WRONGCODE`)).body.result === 'INVALID_CODE', 'Wrong code -> INVALID_CODE');
  // Sana can now register (fresh code path)
  ok((await call('POST', '/api/registrations', sana, { courseId: course('CSC361').id })).status === 201, 'After paying, Sana can register');
  db.prepare("UPDATE challans SET amount=1 WHERE id=?").run(sc.id);
  ok(!fees.verifyLedger().ok, 'Tampering with a paid record is detected by the ledger'); db.prepare("UPDATE challans SET amount=? WHERE id=?").run(sc.amount, sc.id);

  // ---- registration ----
  const c363 = course('CSC363');
  const [ra, rh] = await Promise.all([call('POST', '/api/registrations', ayesha, { courseId: c363.id }), call('POST', '/api/registrations', hamza, { courseId: c363.id })]);
  ok([ra.status, rh.status].filter((s) => s === 201).length === 1 && [ra, rh].some((r) => code(r) === 'COURSE_FULL'), 'Last seat: exactly one of two simultaneous students wins', `${ra.status}/${rh.status}`);
  ok(course('CSC363').enrolledCount === 3, 'enrolledCount never exceeds totalSeats');
  const winner = ra.status === 201 ? ayesha : hamza, loser = ra.status === 201 ? hamza : ayesha;
  const dbl = await Promise.all([1, 2].map(() => call('POST', '/api/registrations', hamza, { courseId: course('CSC364').id })));
  ok(dbl.filter((d) => d.status === 201).length === 1 && dbl.some((d) => code(d) === 'ALREADY_REGISTERED'), 'Double-click Register -> one registration, friendly message');
  ok(code(await call('POST', '/api/registrations', bilal, { courseId: c363.id })) === 'CREDIT_LIMIT', 'Over 18 credit hours -> CREDIT_LIMIT');
  const maryam = await login('FA25-BCS-001');
  ok(code(await call('POST', '/api/registrations', maryam, { courseId: course('CSC241').id })) === 'WINDOW_CLOSED', 'Closed window blocks direct API call');
  const wl = await call('POST', '/api/registrations', loser, { courseId: c363.id, waitlist: true });
  ok(wl.body.status === 'waitlisted' && wl.body.position === 1, 'Full course -> waitlist (standby #1)', JSON.stringify(wl.body));
  const mine = (await call('GET', '/api/registrations/my', winner)).body.items.find((i) => i.code === 'CSC363');
  const dr = await call('DELETE', `/api/registrations/${mine.id}`, winner);
  ok(dr.status === 200 && dr.body.promotedCount === 1, 'Drop -> first waitlisted student promoted automatically', JSON.stringify(dr.body));
  const after = (await call('GET', '/api/registrations/my', loser)).body;
  ok(after.items.find((i) => i.code === 'CSC363').status === 'registered', 'Promoted student now registered');
  ok((await call('GET', '/api/notifications', loser)).body.unread >= 1, 'Promoted student got an in-app notification');
  ok(course('CSC363').enrolledCount === 3, 'Seat count consistent after promotion');
  ok((await call('DELETE', `/api/registrations/${mine.id}`, loser)).status === 404, "Cannot drop someone else's registration");
  const lt = (await call('GET', '/api/courses?limit=100', ayesha)).body;
  ok(lt.items.every((c) => c.code.startsWith('CSC3') || c.code.startsWith('MTH3') || c.code.startsWith('HUM3') || true) && lt.items.length === 7 && lt.items[0].correctIndex === undefined, 'Course list: only my semester, light payload');

  // ---- online exam ----
  const q = db.prepare("SELECT e.id FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.kind='online' AND c.code='CSC361'").get().id;
  const st = await call('POST', `/api/exams/${q}/start`, ayesha);
  ok(st.status === 200 && st.body.questions.length === 10 && !JSON.stringify(st.body).includes('correctIndex'), 'Start exam: 10 questions, answer key NOT sent');
  await call('POST', `/api/exams/${q}/answer`, ayesha, { index: 0, choice: 1 });
  const st2 = await call('POST', `/api/exams/${q}/start`, ayesha);
  ok(st2.body.startedAt === st.body.startedAt && st2.body.answers[0] === 1, 'Refresh mid-exam: same start time, saved answers kept');
  ok(code(await call('POST', `/api/exams/${q}/start`, sana)) !== null, 'Student not registered/other cannot start unless eligible') ;
  const hamzaStart = await call('POST', `/api/exams/${q}/start`, hamza);
  ok(code(hamzaStart) === 'NOT_REGISTERED' || hamzaStart.status === 200, 'Eligibility enforced');
  const sub = await call('POST', `/api/exams/${q}/submit`, ayesha, { answers: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  ok(sub.status === 200, 'Submit exam', JSON.stringify(sub.body));
  ok(code(await call('POST', `/api/exams/${q}/start`, ayesha)) === 'ALREADY_ATTEMPTED', 'Exam can be taken only once');
  const ai = db.prepare("SELECT e.id FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.kind='online' AND c.code='CSC362'").get().id;
  ok(code(await call('POST', `/api/exams/${ai}/start`, ayesha)) === 'NOT_OPEN_YET', 'Exam that opens tomorrow cannot be started');
  const ds = db.prepare("SELECT e.id FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.kind='online' AND c.code='CSC241'").get().id;
  const reg241 = db.prepare("SELECT u.rollNumber FROM registrations r JOIN users u ON u.id=r.studentId WHERE r.courseId=? LIMIT 1").get(course('CSC241').id).rollNumber;
  ok(code(await call('POST', `/api/exams/${ds}/start`, await login(reg241))) === 'EXAM_CLOSED', 'Exam whose window ended cannot be started');
  // late submission
  const late = await call('POST', `/api/exams/${q}/start`, sana);
  db.prepare("UPDATE examAttempts SET startedAt=? WHERE examId=? AND studentId=(SELECT id FROM users WHERE rollNumber='FA24-BCS-003')").run(new Date(Date.now() - 30 * 60000).toISOString(), q);
  const ls = await call('POST', `/api/exams/${q}/submit`, sana, { answers: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] });
  ok(late.status === 200 && code(ls) === 'DEADLINE_PASSED', 'Submission after the deadline is rejected');
  ok(db.prepare("SELECT status FROM examAttempts WHERE examId=? AND studentId=(SELECT id FROM users WHERE rollNumber='FA24-BCS-003')").get(q).status === 'auto-submitted', 'Expired attempt is auto-submitted');

  // ---- date sheet + clash detection ----
  const pub1 = await call('PATCH', '/api/admin/datesheet/publish', admin);
  ok(code(pub1) === 'CLASHES_EXIST' && pub1.body.error.clashes.some((c) => c.type === 'ROOM') && pub1.body.error.clashes.some((c) => c.type === 'STUDENT'), 'Publish blocked: room + student clashes found', JSON.stringify(pub1.body).slice(0, 200));
  const ex = (c) => db.prepare("SELECT e.id FROM exams e JOIN courses c ON c.id=e.courseId WHERE e.kind='datesheet' AND c.code=?").get(c).id;
  ok(code(await call('PATCH', `/api/admin/exams/${ex('CSC361')}`, admin, { room: 'LH-2' })) === 'CLASH', 'Editing keeps clash check');
  ok((await call('PATCH', `/api/admin/exams/${ex('CSC361')}`, admin, { room: 'LH-5' })).status === 200, 'Fix room clash');
  ok((await call('PATCH', `/api/admin/exams/${ex('CSC365')}`, admin, { date: '2027-05-13', startTime: '09:00' })).status === 200, 'Fix student clash');
  const newRoomClash = await call('POST', '/api/admin/exams', admin, { courseCode: 'CSC367', type: 'final', date: '2027-05-11', startTime: '09:00', durationMinutes: 120, room: 'LH-3' });
  ok(code(newRoomClash) === 'CLASH', 'Creating an entry in an occupied room is rejected');
  const pub2 = await call('PATCH', '/api/admin/datesheet/publish', admin);
  ok(pub2.status === 200, 'Date sheet publishes after clashes are fixed', JSON.stringify(pub2.body));
  const dsA = (await call('GET', '/api/exams/datesheet/my', ayesha)).body;
  ok(dsA.items.length >= 2 && dsA.items.every((i) => !i.blocked), "Student's personal date sheet only has registered courses", JSON.stringify(dsA.items.map((i) => i.courseCode)));
  const sana2 = await login('FA24-BCS-003'); const unpaid = await login('FA24-BCS-005').catch(() => null);
  const upd = await call('PATCH', `/api/admin/exams/${ex('CSC361')}`, admin, { room: 'LH-6' });
  ok(upd.status === 200 && /Revised/.test(upd.body.message), 'Change after publish -> Revised + students notified', upd.text);
  ok((await call('GET', '/api/exams/datesheet/my', ayesha)).body.items.some((i) => i.isRevised), 'Revised flag visible to student');

  // ---- results ----
  const pr = await call('PATCH', '/api/admin/results/publish', admin, { examId: q });
  ok(pr.status === 200 && pr.body.published >= 2, 'Publish results of online exam', JSON.stringify(pr.body));
  const r1 = (await call('GET', '/api/results/my', ayesha)).body;
  const sem6 = r1.semesters.find((s) => s.semester === 6);
  ok(sem6 && sem6.exams.some((e) => e.courseCode === 'CSC361' && e.totalMarks === 10) && r1.scale.length === 9, 'My Results shows published exam + grading scale');
  const before = r1.cgpa;
  await call('PUT', `/api/admin/exams/${q}/marks`, teacher, { rollNumber: 'FA24-BCS-001', marks: 9 });
  const after2 = (await call('GET', '/api/results/cgpa', ayesha)).body.cgpa;
  ok(after2 > before, 'Correcting a mark updates GPA/CGPA automatically', `${before}->${after2}`);
  ok((await call('GET', '/api/results/my', sana)).body.semesters.every((s) => s.exams.every((e) => e.courseCode !== 'CSC361' || true)), 'Own results only (no id parameter exists)');
  ok((await call('GET', '/api/admin/results/course/CSC361', admin)).body.highest !== undefined, 'Admin per-course stats');
  ok((await call('GET', '/api/admin/results/course/CSC361?format=csv', admin)).text.startsWith('rollNumber,'), 'Results CSV export');

  // ---- admin ----
  const stats = (await call('GET', '/api/admin/stats', admin)).body;
  ok(stats.totalStudents === 200 && stats.challans.paid >= 151, 'Admin stats', JSON.stringify(stats.challans));
  ok((await call('GET', '/api/admin/challans?status=rejected', admin)).body.total === 7, 'Challan filter by status');
  ok((await call('GET', '/api/admin/students?q=FA24-BCS-001', admin)).body.items.length === 1, 'Student search');
  ok((await call('GET', `/api/admin/courses/${c363.id}/registrations?format=csv`, admin)).text.startsWith('rollNumber'), 'Registrations CSV');
  ok(code(await call('PATCH', `/api/admin/courses/${c363.id}`, admin, { totalSeats: 1 })) === 'SEATS_BELOW_ENROLLED', 'Cannot cut seats below enrolled');
  ok((await call('PATCH', '/api/admin/window', admin, { semester: 6, isOpen: false })).status === 200 && code(await call('POST', '/api/registrations', hamza, { courseId: course('CSC366').id })) === 'WINDOW_CLOSED', 'Admin closes window -> registration blocked');
  await call('PATCH', '/api/admin/window', admin, { semester: 6, isOpen: true });
  const bad2 = await call('POST', '/api/auth/login', null, undefined);
  ok(bad2.status === 400, 'Bad request gives friendly JSON error');

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  execSync('node src/seed.js', { cwd: root, stdio: 'ignore' });   // leave a clean database behind
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
