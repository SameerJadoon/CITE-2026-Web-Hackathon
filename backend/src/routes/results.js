const router = require('express').Router();
const { authenticate, requireRole } = require('../auth');
const results = require('../services/results');

router.use(authenticate, requireRole('student'));   // a student only ever gets their own id: no :id parameter to tamper with
router.get('/my', (req, res) => res.json(results.summary(req.user.id)));
router.get('/cgpa', (req, res) => {
  const s = results.summary(req.user.id);
  res.json({ cgpa: s.cgpa, totalCreditHours: s.totalCreditHours, semesters: s.semesters.map(({ semester, gpa, cgpa, creditHours }) => ({ semester, gpa, cgpa, creditHours })), scale: s.scale });
});
module.exports = router;
