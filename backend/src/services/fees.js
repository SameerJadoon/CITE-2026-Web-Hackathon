const crypto = require('crypto');
const { db } = require('../db');
const { HMAC_SECRET } = require('../config');
const { HttpError, nowIso, sha256 } = require('../util');

const GENESIS = '0'.repeat(64);
const chainHash = (prev, c) => sha256(`${prev}|${c.challanNumber}|${c.studentId}|${c.amount}|${c.paidAt}|${c.verificationCode}`);

// 8-char code from HMAC(challanNumber, time, nonce): unguessable and not derivable without the server secret
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeVerificationCode(challanNumber) {
  const h = crypto.createHmac('sha256', HMAC_SECRET).update(`${challanNumber}|${Date.now()}|${crypto.randomBytes(8).toString('hex')}`).digest();
  return Array.from(h.subarray(0, 8), (b) => ALPHABET[b % ALPHABET.length]).join('');
}

const lastLedger = db.prepare('SELECT hash FROM ledger ORDER BY id DESC LIMIT 1');
const addLedger = db.prepare('INSERT INTO ledger (challanId, prevHash, hash) VALUES (?,?,?)');

function appendLedger(challan) {
  const prev = (lastLedger.get() || { hash: GENESIS }).hash;
  addLedger.run(challan.id, prev, chainHash(prev, challan));
}

// Idempotent payment: only ONE request can flip generated -> paid (guarded UPDATE), every other call is a no-op.
const payTx = db.transaction((challanId, studentId) => {
  const c = db.prepare('SELECT * FROM challans WHERE id = ?').get(challanId);
  if (!c || c.studentId !== studentId) throw new HttpError(404, 'CHALLAN_NOT_FOUND', 'Challan not found.');
  if (c.status === 'rejected') throw new HttpError(409, 'CHALLAN_REJECTED', 'This challan was rejected by the administration. Please contact the accounts office.');
  if (c.status === 'paid') return { challan: c, alreadyPaid: true };
  const code = makeVerificationCode(c.challanNumber);
  const paidAt = nowIso();
  const r = db.prepare("UPDATE challans SET status='paid', paidAt=?, verificationCode=? WHERE id=? AND status='generated'").run(paidAt, code, c.id);
  if (r.changes !== 1) return { challan: db.prepare('SELECT * FROM challans WHERE id=?').get(c.id), alreadyPaid: true };
  const paid = db.prepare('SELECT * FROM challans WHERE id=?').get(c.id);
  appendLedger(paid);
  return { challan: paid, alreadyPaid: false };
});

function verifyLedger() {
  const rows = db.prepare(`SELECT l.id lid, l.prevHash, l.hash, c.* FROM ledger l JOIN challans c ON c.id = l.challanId ORDER BY l.id`).all();
  let prev = GENESIS; const problems = [];
  for (const r of rows) {
    if (r.prevHash !== prev) problems.push({ challanNumber: r.challanNumber, problem: 'Chain link broken' });
    if (r.status !== 'paid' && r.status !== 'rejected') problems.push({ challanNumber: r.challanNumber, problem: 'Ledger entry without paid challan' });
    else if (chainHash(r.prevHash, r) !== r.hash) problems.push({ challanNumber: r.challanNumber, problem: 'Record was modified after payment' });
    prev = r.hash;
  }
  return { ok: problems.length === 0, entries: rows.length, problems };
}

function verifyChallan(challanNumber, code) {
  const c = db.prepare('SELECT c.challanNumber, c.status, c.amount, c.term, c.paidAt, c.verificationCode, u.name, u.rollNumber FROM challans c JOIN users u ON u.id=c.studentId WHERE c.challanNumber = ?').get(String(challanNumber || '').trim().toUpperCase());
  if (!c) return { result: 'NOT_FOUND', message: 'No such challan exists. This challan may be fake.' };
  if (c.status === 'rejected') return { result: 'REJECTED', message: 'This challan was rejected by the administration.' };
  if (c.status === 'generated') return { result: 'UNPAID', message: 'Genuine challan, but it has not been paid yet.' };
  const given = String(code || '').trim().toUpperCase();
  const a = Buffer.from(given.padEnd(16)), b = Buffer.from((c.verificationCode || '').padEnd(16));
  if (!given || a.length !== b.length || !crypto.timingSafeEqual(a, b) || given.length !== (c.verificationCode || '').length) {
    return { result: 'INVALID_CODE', message: 'Challan number exists but the verification code is wrong. Treat as fake.' };
  }
  const masked = c.name.split(' ').map((p) => p[0] + '***').join(' ');
  return { result: 'GENUINE_PAID', message: 'Genuine challan. Payment received.', challan: { challanNumber: c.challanNumber, amount: c.amount, term: c.term, paidAt: c.paidAt, student: masked, rollNumber: c.rollNumber } };
}

module.exports = { payTx, verifyChallan, verifyLedger, appendLedger, GENESIS, chainHash };
