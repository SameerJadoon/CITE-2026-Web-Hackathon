const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

module.exports = {
  PORT: Number(process.env.PORT) || 5000,
  JWT_SECRET: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  JWT_EXPIRES: process.env.JWT_EXPIRES || '8h',
  DB_PATH: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'university.db'),
  HMAC_SECRET: process.env.HMAC_SECRET || 'dev-hmac-secret',
  MAX_CREDITS: Number(process.env.MAX_CREDITS) || 18,
  LOGIN_LIMIT_PER_MIN: Number(process.env.LOGIN_LIMIT_PER_MIN) || 30,
  REGISTER_LIMIT_PER_10S: Number(process.env.REGISTER_LIMIT_PER_10S) || 20,
  COURSE_CACHE_MS: Number(process.env.COURSE_CACHE_MS) || 5000,
};
