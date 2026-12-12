// Fires ~50 SIMULTANEOUS registration requests (real HTTP) at a fresh 5-seat course and prints how many succeeded.
// Usage: npm run loadtest   (server must be running: npm start)     Options: --requests=50 --seats=5 --url=http://localhost:5000
const jwt = require('jsonwebtoken');
const { JWT_SECRET, PORT } = require('../src/config');
const { db } = require('../src/db');
const fixture = require('../src/services/loadfixture');
const reg = require('../src/services/registration');

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=')[1] : d; };
const REQUESTS = Number(arg('requests', 50)), SEATS = Number(arg('seats', 5)), URL = arg('url', `http://localhost:${PORT}`);

(async () => {
  try { await fetch(`${URL}/api/health`); } catch { console.error(`Server not reachable at ${URL}. Start it first with: npm start`); process.exit(1); }
  if (!reg.windowState(6).open) { console.error('Semester 6 registration window is closed. Open it (admin) or re-run: npm run seed'); process.exit(1); }

  const fx = fixture.create({ students: REQUESTS, seats: SEATS, semester: 6 });
  // tokens are signed directly (same secret as the server) so the demo is not slowed/blocked by 50 bcrypt logins
  const tokens = fx.studentIds.map((id) => { const u = db.prepare('SELECT tokenVersion FROM users WHERE id=?').get(id); return jwt.sign({ id, role: 'student', tv: u.tokenVersion }, JWT_SECRET, { expiresIn: '10m' }); });
  console.log(`Course ${fx.code}: ${SEATS} seats, ${REQUESTS} paid students, firing all requests at once...`);

  const t0 = Date.now();
  const res = await Promise.all(tokens.map((t) => fetch(`${URL}/api/registrations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify({ courseId: fx.courseId }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))));
  const ms = Date.now() - t0;

  const ok = res.filter((r) => r.status === 201).length;
  const full = res.filter((r) => r.status === 409 && r.body.error && r.body.error.code === 'COURSE_FULL').length;
  const other = res.length - ok - full;
  const dbCount = db.prepare("SELECT COUNT(*) n FROM registrations WHERE courseId=? AND status='registered'").get(fx.courseId).n;
  const seatsUsed = db.prepare('SELECT enrolledCount n FROM courses WHERE id=?').get(fx.courseId).n;

  console.log(`\nRequests sent        : ${REQUESTS}  (finished in ${ms} ms)`);
  console.log(`Succeeded (201)      : ${ok}`);
  console.log(`Rejected - course full: ${full}`);
  if (other) console.log(`Other responses      : ${other} (${[...new Set(res.filter((r) => r.status !== 201 && r.status !== 409).map((r) => r.status))].join(',')})`);
  console.log(`Database check       : ${dbCount} registered rows, enrolledCount = ${seatsUsed}`);
  const pass = ok === SEATS && dbCount === SEATS && seatsUsed === SEATS;
  console.log(pass ? `\nRESULT: PASS - exactly ${SEATS} succeeded, no overbooking.` : `\nRESULT: FAIL - expected exactly ${SEATS}.`);
  fixture.cleanup(fx);
  process.exit(pass ? 0 : 1);
})();
