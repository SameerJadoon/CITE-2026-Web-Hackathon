const { COURSE_CACHE_MS } = require('../config');
const store = new Map();
module.exports = {
  get(key) { const e = store.get(key); return e && e.exp > Date.now() ? e.val : null; },
  set(key, val, ttl = COURSE_CACHE_MS) { store.set(key, { val, exp: Date.now() + ttl }); return val; },
  clear() { store.clear(); },
};
