import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.js';
import { startTestServer, addUser } from './helpers.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

function applyMigration(db, name) {
  db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
}

function insertLegacyFixture(db) {
  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)').run(
    1,
    'Asha Rao',
    'asha@test.example',
    'admin',
    'sales',
  );
  db.prepare('INSERT INTO leads (id, name, email, message) VALUES (?, ?, ?, ?)').run(
    7,
    'Legacy lead',
    'lead@test.example',
    'Hi',
  );
}

test('migration 004 copies body into empty content and keeps the note identity', () => {
  const db = openDb(':memory:');
  applyMigration(db, '001_init.sql');
  applyMigration(db, '002_notes.sql');
  insertLegacyFixture(db);
  db.prepare('INSERT INTO notes (id, lead_id, author_id, body) VALUES (?, ?, ?, ?)').run(
    11,
    7,
    1,
    'Follow-up: called, waiting on a reply.',
  );

  applyMigration(db, '003_notes_content.sql');
  applyMigration(db, '004_backfill_note_content.sql');

  const note = db.prepare('SELECT id, lead_id, body, content FROM notes WHERE id = ?').get(11);
  assert.equal(note.content, 'Follow-up: called, waiting on a reply.');
  assert.equal(note.body, 'Follow-up: called, waiting on a reply.');
  assert.equal(note.id, 11);
  assert.equal(note.lead_id, 7);
});

test('migration 004 leaves an already populated content value unchanged', () => {
  const db = openDb(':memory:');
  applyMigration(db, '001_init.sql');
  applyMigration(db, '002_notes.sql');
  applyMigration(db, '003_notes_content.sql');
  insertLegacyFixture(db);
  db.prepare('INSERT INTO notes (id, lead_id, author_id, body, content) VALUES (?, ?, ?, ?, ?)').run(
    12,
    7,
    1,
    'Old body',
    'Already saved content',
  );

  applyMigration(db, '004_backfill_note_content.sql');

  const note = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(12);
  assert.equal(note.content, 'Already saved content');
  assert.equal(note.body, 'Old body');
});

test('lead detail returns the text of a note whose content is still null', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
        'Legacy lead',
        'lead@test.example',
        'Hi',
        'sales',
      ).lastInsertRowid,
    );
    t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
      leadId,
      1,
      'Follow-up: called, waiting on a reply.',
      null,
    );

    const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.notes.length, 1);
    assert.equal(res.body.notes[0].text, 'Follow-up: called, waiting on a reply.');
  } finally {
    await t.close();
  }
});

test('a newly posted note is returned on the lead detail', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
        'New lead',
        'new@test.example',
        'Hi',
        'sales',
      ).lastInsertRowid,
    );

    const created = await t.request(`/api/leads/${leadId}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Called the customer.' },
    });
    assert.equal(created.status, 201);

    const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.notes.length, 1);
    assert.equal(res.body.notes[0].text, 'Called the customer.');
  } finally {
    await t.close();
  }
});
