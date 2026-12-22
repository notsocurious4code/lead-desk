import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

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
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', message: 'Hi' },
  });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'Hi' },
  });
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
      body: {
        name: 'Test Person',
        email: 'test@mail.example',
        message: 'Hello',
      },
    });

    assert.equal(created.status, 201);

    first.db
      .prepare('UPDATE leads SET created_at = ? WHERE id = ?')
      .run(now.toISOString(), created.body.id);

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

function insertLead(
  db,
  { name, team = 'sales', ownerId = null, createdAt = null },
) {
  const id = Number(
    db
      .prepare(
        'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        name,
        `${name.replaceAll(' ', '.')}@mail.example`,
        'Hi',
        team,
        ownerId,
      ).lastInsertRowid,
  );

  if (createdAt) {
    db
      .prepare('UPDATE leads SET created_at = ? WHERE id = ?')
      .run(createdAt, id);
  }

  return id;
}

function insertNote(db, leadId, authorId) {
  db
    .prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)')
    .run(leadId, authorId, 'Called.');
}

async function countPrepares(db, run) {
  const original = db.prepare.bind(db);
  let count = 0;

  db.prepare = (sql) => {
    count += 1;
    return original(sql);
  };

  try {
    const result = await run();
    return { result, count };
  } finally {
    db.prepare = original;
  }
}

test('lead list includes owner names and note counts', async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });

    const owned = insertLead(t.db, {
      name: 'Owned',
      ownerId: 2,
      createdAt: '2026-12-22T04:00:00.000Z',
    });

    insertLead(t.db, {
      name: 'Unassigned',
      createdAt: '2026-12-22T03:00:00.000Z',
    });

    const noted = insertLead(t.db, {
      name: 'Noted',
      ownerId: 2,
      createdAt: '2026-12-22T02:00:00.000Z',
    });

    insertLead(t.db, {
      name: 'Silent',
      createdAt: '2026-12-22T01:00:00.000Z',
    });

    insertNote(t.db, noted, 2);
    insertNote(t.db, noted, 2);
    insertNote(t.db, noted, 2);
    insertNote(t.db, owned, 2);

    const res = await t.request('/api/leads', { userId: 1 });

    assert.equal(res.status, 200);

    const byName = Object.fromEntries(
      res.body.map((lead) => [lead.name, lead]),
    );

    assert.equal(byName.Owned.owner_name, 'User 2');
    assert.equal(byName.Owned.notes_count, 1);

    assert.equal(byName.Unassigned.owner_name, null);
    assert.equal(byName.Unassigned.notes_count, 0);

    assert.equal(byName.Noted.notes_count, 3);

    assert.equal(byName.Silent.owner_name, null);
    assert.equal(byName.Silent.notes_count, 0);

    assert.deepEqual(
      res.body.map((lead) => lead.name),
      ['Owned', 'Unassigned', 'Noted', 'Silent'],
    );
  } finally {
    await t.close();
  }
});

test('member sees assigned and unassigned leads on their team', async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'member', team: 'sales' });
    addUser(t.db, { id: 6, role: 'member', team: 'accounts' });

    insertLead(t.db, { name: 'Mine', team: 'sales', ownerId: 4 });
    insertLead(t.db, { name: 'Open sales', team: 'sales' });
    insertLead(t.db, { name: 'Theirs', team: 'sales', ownerId: 5 });
    insertLead(t.db, { name: 'Open accounts', team: 'accounts' });

    const res = await t.request('/api/leads', { userId: 4 });

    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((lead) => lead.name).sort(),
      ['Mine', 'Open sales'],
    );
  } finally {
    await t.close();
  }
});

test('listing leads prepares a constant number of queries', async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

    const firstId = insertLead(t.db, { name: 'First', ownerId: 1 });
    insertNote(t.db, firstId, 1);

    const first = await countPrepares(t.db, () =>
      t.request('/api/leads', { userId: 1 }),
    );

    assert.equal(first.result.status, 200);
    assert.equal(first.result.body.length, 1);
    assert.equal(first.count, 2);

    for (let i = 0; i < 20; i++) {
      const id = insertLead(t.db, {
        name: `More ${i}`,
        ownerId: 1,
      });

      insertNote(t.db, id, 1);
      insertNote(t.db, id, 1);
    }

    const second = await countPrepares(t.db, () =>
      t.request('/api/leads', { userId: 1 }),
    );

    assert.equal(second.result.status, 200);
    assert.equal(second.result.body.length, 21);
    assert.equal(second.count, 2);
  } finally {
    await t.close();
  }
});

function seedAccess(db) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'sales' });
  return {
    mine: insertLead(db, { name: 'Mine', team: 'sales', ownerId: 4 }),
    open: insertLead(db, { name: 'Open sales', team: 'sales' }),
    theirs: insertLead(db, { name: 'Theirs', team: 'sales', ownerId: 5 }),
    accounts: insertLead(db, { name: 'Accounts', team: 'accounts' }),
  };
}

function noteCount(db, leadId) {
  return db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leadId).n;
}

function leadNames(body) {
  return body.map((lead) => lead.name).sort();
}

test('sales manager sees only sales leads', async () => {
  const t = await startTestServer();
  try {
    const leads = seedAccess(t.db);
    const list = await t.request('/api/leads', { userId: 2 });
    assert.equal(list.status, 200);
    assert.deepEqual(leadNames(list.body), ['Mine', 'Open sales', 'Theirs']);

    const own = await t.request(`/api/leads/${leads.mine}`, { userId: 2 });
    assert.equal(own.status, 200);
    assert.equal(own.body.name, 'Mine');

    const other = await t.request(`/api/leads/${leads.accounts}`, { userId: 2 });
    assert.equal(other.status, 404);
    assert.deepEqual(other.body, { error: 'Lead not found' });

    const before = noteCount(t.db, leads.accounts);
    const note = await t.request(`/api/leads/${leads.accounts}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Should not be saved' },
    });
    assert.equal(note.status, 404);
    assert.equal(noteCount(t.db, leads.accounts), before);
  } finally {
    await t.close();
  }
});

test('accounts manager sees only accounts leads', async () => {
  const t = await startTestServer();
  try {
    const leads = seedAccess(t.db);
    const list = await t.request('/api/leads', { userId: 3 });
    assert.equal(list.status, 200);
    assert.deepEqual(leadNames(list.body), ['Accounts']);

    const own = await t.request(`/api/leads/${leads.accounts}`, { userId: 3 });
    assert.equal(own.status, 200);
    assert.equal(own.body.name, 'Accounts');

    const other = await t.request(`/api/leads/${leads.open}`, { userId: 3 });
    assert.equal(other.status, 404);

    const before = noteCount(t.db, leads.mine);
    const note = await t.request(`/api/leads/${leads.mine}/notes`, {
      method: 'POST',
      userId: 3,
      body: { text: 'Should not be saved' },
    });
    assert.equal(note.status, 404);
    assert.equal(noteCount(t.db, leads.mine), before);
  } finally {
    await t.close();
  }
});

test('sales member sees own and unassigned sales leads', async () => {
  const t = await startTestServer();
  try {
    const leads = seedAccess(t.db);
    const list = await t.request('/api/leads', { userId: 4 });
    assert.equal(list.status, 200);
    assert.deepEqual(leadNames(list.body), ['Mine', 'Open sales']);

    const own = await t.request(`/api/leads/${leads.mine}`, { userId: 4 });
    assert.equal(own.status, 200);
    const open = await t.request(`/api/leads/${leads.open}`, { userId: 4 });
    assert.equal(open.status, 200);

    const teammate = await t.request(`/api/leads/${leads.theirs}`, { userId: 4 });
    assert.equal(teammate.status, 404);
    const accounts = await t.request(`/api/leads/${leads.accounts}`, { userId: 4 });
    assert.equal(accounts.status, 404);

    const beforeTheirs = noteCount(t.db, leads.theirs);
    const beforeAccounts = noteCount(t.db, leads.accounts);
    const deniedTeam = await t.request(`/api/leads/${leads.theirs}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Should not be saved' },
    });
    const deniedOther = await t.request(`/api/leads/${leads.accounts}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Should not be saved' },
    });
    assert.equal(deniedTeam.status, 404);
    assert.equal(deniedOther.status, 404);
    assert.equal(noteCount(t.db, leads.theirs), beforeTheirs);
    assert.equal(noteCount(t.db, leads.accounts), beforeAccounts);

    const saved = await t.request(`/api/leads/${leads.mine}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'My follow-up' },
    });
    const savedOpen = await t.request(`/api/leads/${leads.open}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Unassigned follow-up' },
    });
    assert.equal(saved.status, 201);
    assert.equal(savedOpen.status, 201);
    assert.equal(noteCount(t.db, leads.mine), 1);
    assert.equal(noteCount(t.db, leads.open), 1);
  } finally {
    await t.close();
  }
});

test('admin can read and annotate leads on both teams', async () => {
  const t = await startTestServer();
  try {
    const leads = seedAccess(t.db);
    const list = await t.request('/api/leads', { userId: 1 });
    assert.equal(list.status, 200);
    assert.deepEqual(leadNames(list.body), ['Accounts', 'Mine', 'Open sales', 'Theirs']);

    const sales = await t.request(`/api/leads/${leads.mine}`, { userId: 1 });
    const accounts = await t.request(`/api/leads/${leads.accounts}`, { userId: 1 });
    assert.equal(sales.status, 200);
    assert.equal(accounts.status, 200);

    const salesNote = await t.request(`/api/leads/${leads.mine}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Admin sales note' },
    });
    const accountsNote = await t.request(`/api/leads/${leads.accounts}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Admin accounts note' },
    });
    assert.equal(salesNote.status, 201);
    assert.equal(accountsNote.status, 201);
    assert.equal(noteCount(t.db, leads.mine), 1);
    assert.equal(noteCount(t.db, leads.accounts), 1);
  } finally {
    await t.close();
  }
});

function enquiry(submissionId) {
  return {
    name: 'Test Person',
    email: 'test@mail.example',
    message: 'Hello',
    ...(submissionId ? { submission_id: submissionId } : {}),
  };
}

function leadCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
}

function outboxCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
}

test('repeating a submission id returns the same lead and one thank-you', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', { method: 'POST', body: enquiry('same-submission') });
    const second = await t.request('/api/leads', { method: 'POST', body: enquiry('same-submission') });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.body.id, first.body.id);
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);
  } finally {
    await t.close();
  }
});

test('concurrent requests with the same submission id create one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const body = enquiry('concurrent-submission');
    const [first, second] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body }),
      t.request('/api/leads', { method: 'POST', body }),
    ]);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.body.id, first.body.id);
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);
  } finally {
    await t.close();
  }
});

test('retrying a completed submission does not add another lead or email', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', { method: 'POST', body: enquiry('retry-submission') });
    assert.equal(first.status, 201);
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);

    const retry = await t.request('/api/leads', { method: 'POST', body: enquiry('retry-submission') });
    assert.equal(retry.status, 201);
    assert.equal(retry.body.id, first.body.id);
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);
  } finally {
    await t.close();
  }
});

test('different submission ids create separate leads and thank-you emails', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', { method: 'POST', body: enquiry('submission-a') });
    const second = await t.request('/api/leads', { method: 'POST', body: enquiry('submission-b') });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(second.body.id, first.body.id);
    assert.equal(leadCount(t.db), 2);
    assert.equal(outboxCount(t.db), 2);
  } finally {
    await t.close();
  }
});

test('enquiries without a submission id still create a lead and a thank-you', async () => {
  const t = await startTestServer();
  try {
    const res = await t.request('/api/leads', { method: 'POST', body: enquiry() });
    assert.equal(res.status, 201);
    assert.equal(typeof res.body.id, 'number');
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);
  } finally {
    await t.close();
  }
});

async function listen(app) {
  const server = await new Promise((resolve) => {
    const started = app.listen(0, () => resolve(started));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    async post(path, body) {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function removeSqliteFiles(path) {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    rmSync(file, { force: true });
  }
}

test('two database connections still create one lead for one submission id', async () => {
  const realDb = join('data', 'lead-desk.db');
  const realBefore = (() => {
    try {
      return statSync(realDb).mtimeMs;
    } catch {
      return null;
    }
  })();

  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-'));
  const dbPath = join(dir, 'concurrency.db');
  let firstDb;
  let secondDb;
  let first;
  let second;
  try {
    firstDb = openDb(dbPath);
    migrate(firstDb);
    secondDb = openDb(dbPath);
    migrate(secondDb);

    first = await listen(createApp({ db: firstDb, mailer: createMailer(firstDb, { delayMs: 20 }) }));
    second = await listen(createApp({ db: secondDb, mailer: createMailer(secondDb, { delayMs: 20 }) }));

    const body = enquiry('shared-submission');
    const [a, b] = await Promise.all([
      first.post('/api/leads', body),
      second.post('/api/leads', body),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(b.body.id, a.body.id);
    assert.equal(leadCount(firstDb), 1);
    assert.equal(outboxCount(firstDb), 1);
  } finally {
    await second?.close();
    await first?.close();
    secondDb?.close();
    firstDb?.close();
    removeSqliteFiles(dbPath);
    rmSync(dir, { recursive: true, force: true });
  }

  if (realBefore !== null) assert.equal(statSync(realDb).mtimeMs, realBefore);
});

test('a failed thank-you record rolls back the lead insert', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createMailer(db, { delayMs: 0 });
  mailer.record = () => {
    throw new Error('outbox write failed');
  };
  const server = await listen(createApp({ db, mailer }));
  try {
    const res = await server.post('/api/leads', enquiry('rollback-submission'));
    assert.equal(res.status, 500);
    assert.equal(leadCount(db), 0);
    assert.equal(outboxCount(db), 0);
  } finally {
    await server.close();
    db.close();
  }
});
