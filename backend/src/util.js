const crypto = require('crypto');

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}

// Grading scale (also shown on the Results page and in the README)
const SCALE = [
  { min: 85, grade: 'A', points: 4.0 }, { min: 80, grade: 'A-', points: 3.67 },
  { min: 75, grade: 'B+', points: 3.33 }, { min: 70, grade: 'B', points: 3.0 },
  { min: 65, grade: 'B-', points: 2.67 }, { min: 60, grade: 'C+', points: 2.33 },
  { min: 55, grade: 'C', points: 2.0 }, { min: 50, grade: 'D', points: 1.0 },
  { min: 0, grade: 'F', points: 0.0 },
];
const gradeFor = (pct) => SCALE.find((s) => pct >= s.min - 1e-9) || SCALE[SCALE.length - 1];
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const nowIso = () => new Date().toISOString();
const toMs = (iso) => Date.parse(iso);
// exam date + local start time (Pakistan, +05:00) -> epoch ms
const examStartMs = (date, startTime) => Date.parse(`${date}T${startTime}:00+05:00`);

function paginate(req, defLimit = 20) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || defLimit));
  return { page, limit, offset: (page - 1) * limit };
}
const pageMeta = (page, limit, total) => ({ page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows, cols) => [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

module.exports = { HttpError, SCALE, gradeFor, round, nowIso, toMs, examStartMs, paginate, pageMeta, toCsv, sha256 };
