const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const { PORT } = require('./config');
const { HttpError } = require('./util');
const ex = require('./services/exams');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/fees', require('./routes/fees'));
app.use('/api', require('./routes/student'));            // /courses, /registrations
app.use('/api/exams', require('./routes/exams'));
app.use('/api/results', require('./routes/results'));
app.use('/api/notifications', require('./routes/misc'));
app.use('/api/admin', require('./routes/admin'));
app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'API route not found.')));

// optional: serve the built frontend (npm run build in /frontend)
const dist = path.join(__dirname, '..', '..', 'frontend', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(path.join(dist, 'index.html')) : next()));
}

// friendly, consistent errors (never a blank page / stack trace)
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Invalid request body.' } });
  console.error(err);
  res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side. Please try again in a moment.' } });
});

if (require.main === module) {
  setInterval(() => { try { ex.sweepExpired(); } catch (e) { console.error(e); } }, 10_000).unref();   // auto-submit expired exams
  app.listen(PORT, () => console.log(`University Chaos API running on http://localhost:${PORT}`));
}
module.exports = app;
