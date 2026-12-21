# Incidents

## Bug 1: Late-night leads missing from the next morning's daily digest

### Symptom

Leads created shortly after IST midnight were missing from the next morning's digest.

### Investigation

Traced the digest request from `server/app.js` to `runDigest()` in `server/lib/digest.js`. Inspected how `digestWindow()` calculates the previous IST calendar day's boundaries.

The digest route passes the current time into `runDigest()`. That function asks `digestWindow()` for a start and an end, then selects leads with `created_at >= start AND created_at <= end`, binding both bounds with `toISOString()`.

`digestWindow()` derives the previous IST calendar date, then builds the two bounds from that date. The end bound was `new Date(`${ymd}T23:59:59.999+05:30`)`. The start bound was `new Date(`${ymd}T00:00:00`)`.

The issue was reproduced by calling `digestWindow()` for 09:00 IST on 22 December 2026 (`2026-12-22T03:30:00.000Z`) with the process timezone set to UTC. The start instant was `2026-12-21T00:00:00.000Z` (05:30 IST) instead of `2026-12-20T18:30:00.000Z` (00:00 IST). Leads created between 00:00 IST and 05:29 IST on 21 December 2026 were earlier than the incorrectly calculated start boundary and were excluded from that day's digest. The production Lambda timezone was not independently verified.

### Root cause

The start boundary used `new Date(`${ymd}T00:00:00`)`, which interpreted the timezone-less timestamp using the Node.js process timezone. The end boundary explicitly used `+05:30`. This caused an inconsistent time window when the process timezone was UTC.

### Fix

Changed the start boundary to `new Date(`${ymd}T00:00:00+05:30`)`, making both boundaries explicitly IST. The window no longer depends on the process timezone.

### Regression test

Added `test/digest.test.js`. It pins the process timezone to UTC and verifies that the digest window for 09:00 IST on 22 December 2026 is:

- Start: `2026-12-20T18:30:00.000Z`
- End: `2026-12-21T18:29:59.999Z`

### Verification

The regression test failed before the fix. The UTC offset check passed, but the start-boundary assertion failed with actual `2026-12-21T00:00:00.000Z` instead of the expected `2026-12-20T18:30:00.000Z`.

After the fix, `node --test test/digest.test.js` passed. The full `npm test` suite passed with 5 tests and 0 failures at that stage.

## Bug 2: Leads-today counter resets to zero on the live site

### Symptom

The dashboard's leads-today counter unexpectedly returned to zero even though lead records remained in the database.

### Investigation

`leadsToday` and `counterDay` were variables inside the `createApp()` closure in `server/app.js`. The counter was incremented only by the process handling `POST /api/leads`. `GET /api/stats` returned that process-local value and did not query the database.

`server/index.js` calls `createApp()` once per process. AWS Lambda can run multiple instances and restart or shut down instances. Each instance therefore had its own counter, while all instances shared the database. A stats request handled by a new or different instance could consequently return `0`.

`web/src/Dashboard.jsx` displays `leadsToday` from `GET /api/stats`. The regression test is in `test/leads.test.js`.

### Root cause

The dashboard count was maintained in process memory instead of being derived from persistent database records.

### Fix

Removed the in-memory counter and its increment/reset logic. `GET /api/stats` now queries SQLite using `COUNT(*)` and the current IST calendar day's explicitly timezone-aware, half-open date interval.

No database migration was required because `created_at` already existed.

### Regression test

The test creates two application instances sharing the same database and fixed clock. A lead inserted through the first instance must be visible in the stats response from both instances.

### Verification

The regression test failed before the fix: the second instance returned `0` instead of `1`.

It passed after the fix. The complete `npm test` suite passed with 6 tests and 0 failures at that stage.

## Bug 3: Leads list is slow with a few hundred leads

### Symptom

The leads list became slow as the number of lead records increased, particularly when loading a few hundred leads.

### Investigation

Traced the `GET /api/leads` request in `server/app.js` and inspected how the API retrieves lead information.

The original implementation fetched the leads first and then executed additional database queries for individual leads to retrieve their owner names and note counts.

For a list of 300 leads with owners, this resulted in approximately 602 prepared database queries: one query to retrieve the leads, followed by owner and note-count queries for each lead.

Although this was relatively fast with local SQLite, the production database has an approximately 10 ms network round-trip per query. Executing hundreds of queries therefore introduced significant latency.

The frontend was also inspected. It fetches the leads list on mount rather than making separate requests for individual rows. The primary bottleneck was in the backend query pattern.

### Root cause

The leads endpoint used an N+1 query pattern. It executed separate database queries for owner names and note counts instead of retrieving the required information together.

### Fix

Replaced the repeated per-lead queries with a single SQL query using `LEFT JOIN` for the users and notes tables.

The query uses `COUNT(notes.id)` and `GROUP BY leads.id` to calculate note counts while retrieving owner names in the same query.

The existing response fields, access filters, and descending creation-date ordering were preserved.

No frontend or database schema changes were required.

### Regression test

Added tests in `test/leads.test.js`:

- `lead list includes owner names and note counts` verifies owner names, unassigned leads, correct note counts, and ordering.
- `member sees assigned and unassigned leads on their team` verifies that existing access filtering remains intact.
- `listing leads prepares a constant number of queries` compares query counts for lists containing 1 and 21 leads. Both require two prepared queries, demonstrating that query count no longer increases with the number of leads.

### Verification

The query-count regression test verifies that both small and larger lists use two prepared queries.

The complete `npm test` suite passed with 9 tests and 0 failures after the fix.

## Bug 4: Managers can access leads belonging to another team

### Symptom

Sales managers could see Accounts team leads. The lead detail and note endpoints also lacked team-based authorization checks, allowing users to access or add notes to leads outside their permitted scope.

### Investigation

Inspected `server/lib/access.js` and the three lead endpoints in `server/app.js`:

- `GET /api/leads`
- `GET /api/leads/:id`
- `POST /api/leads/:id/notes`

The shared `leadScope()` function originally treated both admins and managers identically by returning `1 = 1`. Consequently, managers were not restricted to their own team when listing leads.

The detail and note endpoints checked whether a lead existed but did not apply the caller's access scope. A signed-in user could therefore retrieve another team's lead or attempt to add a note to it by supplying its ID.

The frontend did not enforce team-based authorization. The restriction needed to be implemented on the server.

### Root cause

The authorization function treated managers as admins instead of restricting them to their own team. Additionally, the detail and note endpoints did not apply the shared authorization predicate when looking up leads.

### Fix

Updated `leadScope()` in `server/lib/access.js` to implement three distinct access rules:

- Admin: can access leads across all teams.
- Manager: can access all leads belonging to their own team.
- Member: can access leads belonging to their team that are assigned to them or remain unassigned.

Applied the same scope to the lead detail and note endpoints in `server/app.js`.

Both endpoints now retrieve leads using `id = ? AND (scope condition)`, with the lead ID and scope parameters bound to the SQL query.

A missing or unauthorized lead returns the existing `404` response with `{ error: 'Lead not found' }`.

The note insertion runs only after the scoped lead lookup succeeds, preventing unauthorized note creation.

No frontend or database schema changes were required.

### Regression test

Added role-based regression tests in `test/leads.test.js`:

- `sales manager sees only sales leads` verifies that a Sales manager can list and retrieve Sales leads but cannot access or add notes to Accounts leads.
- `accounts manager sees only accounts leads` verifies that an Accounts manager is restricted to Accounts leads.
- `sales member sees own and unassigned sales leads` verifies that a member can access their assigned and unassigned team leads but cannot access another member's assigned lead or another team's lead.
- `admin can read and annotate leads on both teams` verifies that admins retain cross-team access and can add notes to leads belonging to both teams.

The tests also verify that denied note requests do not create database records.

### Verification

All four role-based regression tests passed.

The complete `npm test` suite passed with 13 tests and 0 failures after the fix.