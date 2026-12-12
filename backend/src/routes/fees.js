const router = require('express').Router();
const { rateLimit } = require('express-rate-limit');
const { db } = require('../db');
const { authenticate, requireRole } = require('../auth');
const { HttpError } = require('../util');
const fees = require('../services/fees');

const verifyLimiter = rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
  handler: (_req, _res, next) => next(new HttpError(429, 'TOO_MANY_REQUESTS', 'Too many verification attempts. Please wait a minute.')),
});

// Public: anyone can check a challan (number + code)
router.get('/verify/:challanNumber', verifyLimiter, (req, res) => {
  res.json(fees.verifyChallan(req.params.challanNumber, req.query.code));
});

router.get('/my-challan', authenticate, requireRole('student'), (req, res) => {
  const c = db.prepare('SELECT id, challanNumber, term, amount, dueDate, status, paidAt, verificationCode FROM challans WHERE studentId=? ORDER BY id DESC LIMIT 1').get(req.user.id);
  if (!c) throw new HttpError(404, 'NO_CHALLAN', 'No fee challan has been generated for you yet.');
  if (c.status !== 'paid') c.verificationCode = undefined;
  res.json({ challan: c, feeDefaulter: !!req.user.feeDefaulter });
});

router.post('/pay/:challanId', authenticate, requireRole('student'), (req, res) => {
  const { challan, alreadyPaid } = fees.payTx.immediate(parseInt(req.params.challanId, 10), req.user.id);
  res.status(alreadyPaid ? 200 : 201).json({
    alreadyPaid,
    message: alreadyPaid ? 'This challan is already paid. No second payment was made.' : 'Payment successful (simulated).',
    challan: { id: challan.id, challanNumber: challan.challanNumber, amount: challan.amount, status: challan.status, paidAt: challan.paidAt, verificationCode: challan.verificationCode },
  });
});

module.exports = router;
