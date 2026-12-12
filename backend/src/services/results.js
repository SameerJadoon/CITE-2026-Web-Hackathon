const { db } = require('../db');
const { SCALE, gradeFor, round } = require('../util');

// Each COURSE counts once per semester: percentage = sum(marks)/sum(totalMarks) over all its published exams,
// then GPA = sum(gradePoints x creditHours) / sum(creditHours).
function summary(studentId) {
  const rows = db.prepare('SELECT * FROM results WHERE studentId=? AND isPublished=1 ORDER BY semester, courseCode, id').all(studentId);
  const bySem = new Map();
  for (const r of rows) {
    if (!bySem.has(r.semester)) bySem.set(r.semester, { semester: r.semester, exams: [], courses: new Map() });
    const s = bySem.get(r.semester);
    const pct = r.totalMarks ? (r.marks / r.totalMarks) * 100 : 0;
    const g = gradeFor(pct);
    s.exams.push({ id: r.id, courseCode: r.courseCode, courseTitle: r.courseTitle, examTitle: r.examTitle, creditHours: r.creditHours, marks: r.marks, totalMarks: r.totalMarks, percentage: round(pct), grade: g.grade, gradePoints: g.points });
    const c = s.courses.get(r.courseCode) || { courseCode: r.courseCode, courseTitle: r.courseTitle, creditHours: r.creditHours, marks: 0, totalMarks: 0 };
    c.marks += r.marks; c.totalMarks += r.totalMarks; s.courses.set(r.courseCode, c);
  }
  let cumPts = 0, cumCr = 0;
  const semesters = [...bySem.values()].map((s) => {
    let pts = 0, cr = 0;
    const courses = [...s.courses.values()].map((c) => {
      const pct = c.totalMarks ? (c.marks / c.totalMarks) * 100 : 0; const g = gradeFor(pct);
      pts += g.points * c.creditHours; cr += c.creditHours;
      return { ...c, percentage: round(pct), grade: g.grade, gradePoints: g.points };
    });
    cumPts += pts; cumCr += cr;
    return { semester: s.semester, exams: s.exams, courses, creditHours: cr, gpa: cr ? round(pts / cr) : 0, cgpa: cumCr ? round(cumPts / cumCr) : 0 };
  });
  return { semesters, cgpa: cumCr ? round(cumPts / cumCr) : 0, totalCreditHours: cumCr, scale: SCALE };
}
module.exports = { summary };
