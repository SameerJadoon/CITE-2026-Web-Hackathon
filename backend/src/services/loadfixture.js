const { db } = require('../db');
const { nowIso } = require('../util');

// Temporary data for the load demo: N paid students + one empty course with a few seats. Removed afterwards.
function create({ students = 50, seats = 5, semester = 6 } = {}) {
  const tag = Date.now().toString(36).toUpperCase();
  const code = `LOAD-${tag}`;
  const tx = db.transaction(() => {
    const course = db.prepare('INSERT INTO courses (code,title,creditHours,semester,department,totalSeats,enrolledCount) VALUES (?,?,?,?,?,?,0)')
      .run(code, `Load Test Course (${seats} seats)`, 1, semester, 'Computing', seats).lastInsertRowid;
    const ids = [];
    for (let i = 1; i <= students; i++) {
      const roll = `LT-${tag}-${String(i).padStart(3, '0')}`;
      const uid = db.prepare("INSERT INTO users (name,rollNumber,email,passwordHash,role,semester,department,program,feeDefaulter) VALUES (?,?,?,?, 'student',?, 'Computing','LT',0)")
        .run(`Load Student ${i}`, roll, `${roll}@load.test`, '!', semester).lastInsertRowid;
      db.prepare("INSERT INTO challans (challanNumber,studentId,term,amount,dueDate,status,paidAt,verificationCode) VALUES (?,?,?,?,?,'paid',?,?)")
        .run(`CH-LT-${tag}-${i}`, uid, 'Load Test', 1, '2099-01-01', nowIso(), 'LOADTEST');
      ids.push(uid);
    }
    return { courseId: Number(course), studentIds: ids };
  });
  return { code, tag, ...tx() };
}

function cleanup(fx) {
  db.transaction(() => {
    db.prepare('DELETE FROM registrations WHERE courseId=?').run(fx.courseId);
    for (const id of fx.studentIds) {
      db.prepare('DELETE FROM challans WHERE studentId=?').run(id);
      db.prepare('DELETE FROM notifications WHERE userId=?').run(id);
      db.prepare('DELETE FROM users WHERE id=?').run(id);
    }
    db.prepare('DELETE FROM courses WHERE id=?').run(fx.courseId);
  })();
}
module.exports = { create, cleanup };
