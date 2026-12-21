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
