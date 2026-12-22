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

## Bug 5: Lead notes appear empty after the database migration

### Symptom

Lead notes appeared empty after the database migration. The note rows were still listed, but their text was blank.

### Investigation

Before migration `003`, existing notes stored their text in the `body` column. Migration `003_notes_content.sql` added the `content` column and was intended to copy each existing `body` into `content`.

The backfill statement used `WHERE content IS NOT NULL`. Adding `content` left that column `NULL` on every existing row, so the `UPDATE` matched no rows. The original `body` values remained in place, and each note stayed linked to its lead through `lead_id`.

`GET /api/leads/:id` in `server/app.js` read `notes.content AS text`. `web/src/LeadDetail.jsx` displays that `text` value, so existing notes rendered with empty text. Notes created later through `POST /api/leads/:id/notes` wrote both `body` and `content`, so newly created notes were not affected. `server/seed.js` inserted only `body`, so seeded notes also had a null `content`.

### Root cause

Migration `003_notes_content.sql` added `content` but did not backfill it, because the copy ran only `WHERE content IS NOT NULL`. The detail API read `notes.content AS text`, so existing note text appeared empty even though the note records were still present and linked to their leads.

### Fix

Added migration `004_backfill_note_content.sql` to copy `body` into `content` where `content` is `NULL` and `body` is not `NULL`. Migrations `001`, `002`, and `003` were left unchanged. The existing migration runner discovers `.sql` files in name order and applies `004` automatically.

Updated `server/seed.js` so newly seeded notes populate both `body` and `content`.

Updated the detail API to use `COALESCE(notes.content, notes.body) AS text` as a fallback when `content` is still null.

### Regression test

Added tests in `test/notes.test.js`:

- `migration 004 copies body into empty content and keeps the note identity` verifies that a legacy note keeps its id and `lead_id`, and that `content` equals the original `body`.
- `migration 004 leaves an already populated content value unchanged` verifies that migration 004 does not overwrite existing content.
- `lead detail returns the text of a note whose content is still null` verifies that the detail API returns the original text when `content` is `NULL`.
- `a newly posted note is returned on the lead detail` verifies that a newly created note can be retrieved correctly.

### Verification

The test suite passed with 17 tests and 0 failures at the time Bug 5 was implemented.

The local database was checked after the migration: 399 total notes, 399 populated, and 0 with `NULL` content. Production data was not verified, and this report does not claim that production notes have already been migrated.

The code was committed and pushed in commit `98dbfb5` (`Fix legacy lead note content migration`).

## Bug 6: Duplicate thank-you messages and duplicate lead records

### Symptom

Submitting an enquiry more than once could create duplicate lead records and duplicate thank-you messages.

### Investigation

`web/src/EnquiryForm.jsx` creates a submission ID for the current form submission and sends it as `submission_id`. The Send button stays available while the request is in flight, so a repeated tap can post the same submission again. The same submission ID is reused until that request succeeds.

`POST /api/leads` in `server/app.js` stored `submission_id` but did not look it up or reject a repeat. The `submission_id` column in `server/migrations/001_init.sql` had no unique constraint. Each request recorded a thank-you message in `outbox` and inserted a new lead.

Concurrent requests could both insert leads and record thank-you messages. Multiple application instances share the database, and repeated mobile taps can send the same submission more than once, so the same enquiry could be processed more than once.

### Root cause

The API did not enforce idempotency for repeated submission IDs, and `leads.submission_id` did not have a unique constraint. Concurrent requests, repeated taps, and separate application instances could each insert a lead and record a thank-you message for the same submission.

### Fix

Added migration `005_unique_submission_id.sql` to create a unique index on `leads.submission_id`. Multiple `NULL` submission IDs remain allowed. The migration refuses to proceed if existing non-null duplicate submission IDs are found, and it does not delete or modify those rows.

Updated `POST /api/leads` to return the existing lead ID when a submission ID has already been processed. Lead insertion and outbox recording now happen within one database transaction. If outbox recording fails, the lead insert is rolled back. The mailer pause used by the concurrency test happens before the transaction.

Only the request that successfully creates the lead records the thank-you message. A repeated submission ID returns the existing lead ID and does not record another thank-you message. Requests without a submission ID, and requests with different submission IDs, still create separate leads.

### Regression test

Added tests in `test/leads.test.js`:

- `repeating a submission id returns the same lead and one thank-you` covers sequential duplicate submissions.
- `concurrent requests with the same submission id create one lead and one email` covers concurrent duplicate submissions.
- `two database connections still create one lead for one submission id` covers two application instances using separate SQLite connections to the same temporary database file.
- `retrying a completed submission does not add another lead or email` covers a retry after a completed submission.
- `different submission ids create separate leads and thank-you emails` verifies that different submission IDs create separate leads.
- `enquiries without a submission id still create a lead and a thank-you` verifies that requests without submission IDs still work.
- `a failed thank-you record rolls back the lead insert` verifies rollback when `mailer.record()` fails.

### Verification

The complete test suite passed with 24 tests and 0 failures. `git diff --check` passed.

The separate-connection concurrency test passed. The rollback test confirmed that a failed outbox write leaves no lead or outbox record.

Production migration and deployment were not verified.
