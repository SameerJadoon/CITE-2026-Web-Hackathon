# University Chaos – Smart Registration & Fee Portal

A university registration and fee management portal built with React, Node.js, Express and SQLite.

## Features

- Student registration and course enrollment
- Course management
- Fee and payment management
- Admin and teacher dashboards
- Registration scheduling
- Seat availability and capacity control
- Academic grading and GPA calculation
- Payment verification ledger
- Load testing and automated verification

## Technology Stack

- Frontend: React (CDN), HTML, CSS, JavaScript
- Backend: Node.js and Express
- Database: SQLite with better-sqlite3

## Run Locally

```bash
cd backend
npm install
npm run seed
npm start
```

Open: http://localhost:5000

## Testing

```bash
npm run verify
npm run loadtest
```

The verification script runs 64 automatic checks.

The load test checks 50 simultaneous requests against a course with 5 available seats. Expected result: exactly 5 successful registrations.

## Demo Accounts

- Admin: `ADMIN-001` / `Admin@123`
- Teacher: `TCH-001` / `Teacher@123`
- Students: use `Student@123`

## Notes

- SQLite handles seat allocation atomically.
- Payments are idempotent and recorded in a SHA-256 chained ledger.
- Registration windows are adjusted during seeding for the demo.
- Early-slot blocking is disabled by default.

## Project

University Chaos – CITE 2026 Web Hackathon