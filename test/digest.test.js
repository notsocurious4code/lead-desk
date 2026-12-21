import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestWindow } from '../server/lib/digest.js';

// 09:00 IST is 03:30 UTC. UTC is pinned in the test so an IST machine still
// parses the timezone-less start boundary the way production does.
test('digest window covers the previous IST day when the process timezone is UTC', () => {
  process.env.TZ = 'UTC';

  const now = new Date('2026-12-22T03:30:00.000Z');
  assert.equal(now.getTimezoneOffset(), 0);

  const { start, end } = digestWindow(now);
  assert.equal(start.toISOString(), '2026-12-20T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-12-21T18:29:59.999Z');
});
