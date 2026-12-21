import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('leads today survives a new server instance on the same database', async () => {
  const now = new Date('2026-12-22T03:30:00.000Z');
  const clock = () => new Date(now.getTime());
  const first = await startTestServer({ clock });
  let second;
  try {
    second = await startTestServer({ clock, db: first.db });
    const created = await first.request('/api/leads', {
      method: 'POST',
      body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
    });
    assert.equal(created.status, 201);
    first.db.prepare('UPDATE leads SET created_at = ? WHERE id = ?').run(now.toISOString(), created.body.id);

    const onFirst = await first.request('/api/stats');
    assert.equal(onFirst.status, 200);
    assert.equal(onFirst.body.leadsToday, 1);

    const onSecond = await second.request('/api/stats');
    assert.equal(onSecond.status, 200);
    assert.equal(onSecond.body.leadsToday, 1);
  } finally {
    await second?.close();
    await first.close();
  }
});
