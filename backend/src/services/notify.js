const { db } = require('../db');
const { nowIso } = require('../util');
const ins = db.prepare('INSERT INTO notifications (userId, message, createdAt) VALUES (?,?,?)');
module.exports = { notify: (userId, message) => ins.run(userId, message, nowIso()) };
