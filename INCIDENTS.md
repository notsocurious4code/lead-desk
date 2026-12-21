# Incidents

## Bug 1: Late-night leads missing from the next morning's daily digest

### Symptom

Leads created shortly after IST midnight were missing from the next morning's digest.

### Investigation

Traced the digest request from `server/app.js` to `runDigest()` in `server/lib/digest.js`. Inspected how `digestWindow()` calculates the previous IST calendar day's boundaries.

The digest route passes the current time into `runDigest()`. That function asks `digestWindow()` for a start and an end, then selects leads with `created_at >= start AND created_at <= end`, binding both bounds with `toISOString()`.

`digestWindow()` derives the previous IST calendar date, then builds the two bounds from that date. The end bound was `new Date(`${ymd}T23:59:59.999+05:30`)`. The start bound was `new Date(`${ymd}T00:00:00`)`.

The missing window was demonstrated by calling `digestWindow()` for 09:00 IST on 22 December 2026 (`2026-12-22T03:30:00.000Z`) with the process timezone set to UTC. The start instant was `2026-12-21T00:00:00.000Z` (05:30 IST) instead of `2026-12-20T18:30:00.000Z` (00:00 IST). Leads created between 00:00 IST and 05:29 IST on 21 December 2026 were earlier than the incorrectly calculated start boundary. Consequently, they were excluded from that day's digest and would remain absent from subsequent daily digests The production Lambda timezone was not independently verified.

### Root cause

The start boundary used `new Date(`${ymd}T00:00:00`)`, which interpreted the timezone-less timestamp using the Node.js process timezone. The end boundary explicitly used `+05:30`. This caused an inconsistent time window when the process timezone was UTC.

### Fix

Changed the start boundary to `new Date(`${ymd}T00:00:00+05:30`)`, making both boundaries explicitly IST. The window no longer depends on the process timezone.

### Regression test

Added `test/digest.test.js`. It pins the process timezone to UTC and verifies that the digest window for 9:00 AM IST on 22 December 2026 is:

- Start: `2026-12-20T18:30:00.000Z`
- End: `2026-12-21T18:29:59.999Z`

### Verification

The regression test failed before the fix. The UTC offset check passed, and the start assertion failed with actual `2026-12-21T00:00:00.000Z` and expected `2026-12-20T18:30:00.000Z`.

After the fix, `node --test test/digest.test.js` passed. The full `npm test` suite passed with 5 tests and 0 failures.
