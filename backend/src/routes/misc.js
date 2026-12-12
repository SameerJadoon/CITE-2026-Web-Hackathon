const router = require('express').Router();
const { db } = require('../db');
const { authenticate } = require('../auth');
router.use(authenticate);
router.get('/', (req, res) => {
  const items = db.prepare('SELECT id, message, createdAt, isRead FROM notifications WHERE userId=? ORDER BY id DESC LIMIT 30').all(req.user.id);
  res.json({ items, unread: items.filter((i) => !i.isRead).length });
});
router.post('/read-all', (req, res) => { db.prepare('UPDATE notifications SET isRead=1 WHERE userId=?').run(req.user.id); res.json({ ok: true }); });
module.exports = router;
