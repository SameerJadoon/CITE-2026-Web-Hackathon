const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { DB_PATH } = require('./config');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

const TABLES = ['notifications', 'examAttempts', 'results', 'ledger', 'registrations', 'challans', 'exams',
  'registrationSlots', 'registrationWindows', 'settings', 'catalog', 'courses', 'users'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  rollNumber TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  passwordHash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('student','admin','teacher')),
  semester INTEGER, department TEXT, program TEXT,
  feeDefaulter INTEGER NOT NULL DEFAULT 0,
  tokenVersion INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_users_name ON users(name);
CREATE INDEX IF NOT EXISTS idx_users_role_sem ON users(role, semester);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  creditHours INTEGER NOT NULL,
  semester INTEGER NOT NULL,
  department TEXT,
  totalSeats INTEGER NOT NULL CHECK (totalSeats >= 0),
  enrolledCount INTEGER NOT NULL DEFAULT 0,
  CHECK (enrolledCount >= 0 AND enrolledCount <= totalSeats)   -- DB-level guard against overbooking
);
CREATE INDEX IF NOT EXISTS idx_courses_sem ON courses(semester);

CREATE TABLE IF NOT EXISTS catalog (code TEXT PRIMARY KEY, title TEXT, creditHours INTEGER, semester INTEGER);

CREATE TABLE IF NOT EXISTS registrations (
  id INTEGER PRIMARY KEY,
  studentId INTEGER NOT NULL REFERENCES users(id),
  courseId INTEGER NOT NULL REFERENCES courses(id),
  status TEXT NOT NULL CHECK (status IN ('registered','waitlisted','dropped')),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (studentId, courseId)
);
CREATE INDEX IF NOT EXISTS idx_reg_course ON registrations(courseId, status, createdAt, id);
CREATE INDEX IF NOT EXISTS idx_reg_student ON registrations(studentId, status);

CREATE TABLE IF NOT EXISTS challans (
  id INTEGER PRIMARY KEY,
  challanNumber TEXT NOT NULL UNIQUE,
  studentId INTEGER NOT NULL REFERENCES users(id),
  term TEXT, amount INTEGER NOT NULL, dueDate TEXT,
  status TEXT NOT NULL CHECK (status IN ('generated','paid','rejected')),
  paidAt TEXT, verificationCode TEXT
);
CREATE INDEX IF NOT EXISTS idx_challans_student ON challans(studentId);
CREATE INDEX IF NOT EXISTS idx_challans_status ON challans(status);

-- tamper-evident hash chain of payments
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY,
  challanId INTEGER NOT NULL UNIQUE REFERENCES challans(id),
  prevHash TEXT NOT NULL, hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS registrationWindows (
  id INTEGER PRIMARY KEY, semester INTEGER NOT NULL UNIQUE,
  startTime TEXT NOT NULL, endTime TEXT NOT NULL, isOpen INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS registrationSlots (
  rollNumber TEXT PRIMARY KEY COLLATE NOCASE, semester INTEGER, slotStart TEXT, slotEnd TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS exams (
  id INTEGER PRIMARY KEY,
  courseId INTEGER NOT NULL REFERENCES courses(id),
  kind TEXT NOT NULL CHECK (kind IN ('datesheet','online')),
  title TEXT NOT NULL,
  type TEXT NOT NULL,                       -- midterm / final / quiz
  date TEXT, startTime TEXT, room TEXT,
  durationMinutes INTEGER NOT NULL,
  totalMarks INTEGER NOT NULL,
  questions TEXT,                           -- JSON, includes answer key (never sent to students)
  opensAt TEXT, closesAt TEXT,
  isDateSheetPublished INTEGER NOT NULL DEFAULT 0,
  isResultPublished INTEGER NOT NULL DEFAULT 0,
  isRevised INTEGER NOT NULL DEFAULT 0,
  createdBy INTEGER
);
CREATE INDEX IF NOT EXISTS idx_exams_course ON exams(courseId, kind);

CREATE TABLE IF NOT EXISTS examAttempts (
  id INTEGER PRIMARY KEY,
  examId INTEGER NOT NULL REFERENCES exams(id),
  studentId INTEGER NOT NULL REFERENCES users(id),
  answers TEXT NOT NULL DEFAULT '[]',
  startedAt TEXT NOT NULL, submittedAt TEXT, score INTEGER,
  status TEXT NOT NULL CHECK (status IN ('in progress','submitted','auto-submitted')),
  UNIQUE (examId, studentId)
);

CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY,
  studentId INTEGER NOT NULL REFERENCES users(id),
  examId INTEGER REFERENCES exams(id),
  courseCode TEXT NOT NULL, courseTitle TEXT, examTitle TEXT,
  creditHours INTEGER NOT NULL, semester INTEGER NOT NULL,
  marks REAL NOT NULL, totalMarks REAL NOT NULL,
  isPublished INTEGER NOT NULL DEFAULT 0, publishedAt TEXT
);
CREATE INDEX IF NOT EXISTS idx_results_student ON results(studentId, isPublished);
CREATE INDEX IF NOT EXISTS idx_results_course ON results(courseCode);
CREATE UNIQUE INDEX IF NOT EXISTS idx_results_exam_student ON results(examId, studentId) WHERE examId IS NOT NULL;

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY, userId INTEGER NOT NULL REFERENCES users(id),
  message TEXT NOT NULL, createdAt TEXT NOT NULL, isRead INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(userId, isRead);
`;

function initSchema({ drop = false } = {}) {
  if (drop) {
    db.pragma('foreign_keys = OFF');
    TABLES.forEach((t) => db.exec(`DROP TABLE IF EXISTS ${t}`));
    db.pragma('foreign_keys = ON');
  }
  db.exec(SCHEMA);
}
initSchema();

module.exports = { db, initSchema };
