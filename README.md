# University Chaos - Backend (part 1)

Node + Express + SQLite (better-sqlite3). No database server needed.

## Run
    cd backend
    npm install
    npm run seed        # loads the provided dataset (repeatable, wipes the DB)
    npm start           # API on http://localhost:5000
    npm run verify      # 64 automatic checks (dataset answers + edge cases)
    npm run loadtest    # 50 simultaneous requests at a 5-seat course (server must be running) -> exactly 5 succeed

## Accounts (password)
ADMIN-001 / Admin@123 | TCH-001 / Teacher@123 | FA24-BCS-001 (paid), FA24-BCS-003 (unpaid), FA24-BAI-002 (17 credits),
FA25-BCS-001 (window closed), FA25-BCS-002 (defaulter): all students use Student@123

## Notes
- Seats: single atomic `UPDATE courses SET enrolledCount=enrolledCount+1 WHERE id=? AND enrolledCount<totalSeats`, plus a DB CHECK(enrolledCount<=totalSeats).
- Payment is idempotent (guarded UPDATE generated->paid); every payment is chained in a SHA-256 ledger (GET /api/admin/ledger/verify).
- Registration windows are shifted at seed time to cover "now". Staggered slots are shown to students; blocking is off by default (PATCH /api/admin/settings {"enforceSlots":true}).
- Grading scale: A>=85 4.0, A- 80 3.67, B+ 75 3.33, B 70 3.0, B- 65 2.67, C+ 60 2.33, C 55 2.0, D 50 1.0, F <50 0.
- Frontend: not built yet (part 2).
