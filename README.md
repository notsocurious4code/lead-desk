# Lead Desk

Lead Desk collects enquiries from contact forms on client websites, lists them for the Sales and Accounts teams, and emails the sales head a summary of the previous day's leads every morning.

## Requirements

- Node.js 22.13 or later (the app uses the built-in `node:sqlite` module)
- npm

No accounts, API keys, or paid services are needed.

## Setup

Install dependencies and create the sample database:

```bash
npm install
npm run seed
```

The seed command creates `data/lead-desk.db` with sample users, leads, and notes.

## Running the application

Run the API and web application in two separate terminals.

**Terminal 1 — Backend API**

```bash
npm run server
```

The API runs at `http://localhost:4000`.

**Terminal 2 — Frontend**

```bash
npm run web
```

The web application runs at `http://localhost:5173`. If that port is unavailable, Vite may use another available port.

## Running tests

Run the complete automated test suite:

```bash
npm test
```

The tests use Node.js's built-in test runner and cover the application API, database migrations, access control, lead listing, daily digest, notes, and duplicate enquiry submissions.

## Using the application

There is no login screen. Select a user from the **Signed in as** menu at the top of the application. The frontend sends the selected user's ID in the `x-user-id` request header.

| User | Role | Team |
|---|---|---|
| Asha Rao | Admin | Sales |
| Ravi Menon | Manager | Sales |
| Meera Shah | Manager | Accounts |
| Kabir Singh | Member | Sales |
| Neha Iyer | Member | Accounts |

The **Enquiry form** page represents the form embedded on client websites.

## Email handling

Emails are not actually sent through an external email service. Instead, email messages are recorded in the database's `outbox` table.

You can inspect recent outbox entries using an SQLite viewer or run:

```bash
node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('data/lead-desk.db').prepare('select * from outbox order by id desc limit 10').all())"
```

## Project structure

```text
server/
  app.js              API routes
  db.js               Database connection and migration runner
  migrate.js          Applies pending migrations
  seed.js             Creates sample data
  lib/
    access.js         Lead access and team scope
    digest.js         Daily lead summary and IST date handling
    mailer.js         Email and outbox handling
  migrations/         Numbered SQL database migrations

web/
  src/                React frontend

test/                 Automated tests using node:test
```

## Database migrations

Database changes are managed through numbered SQL files in `server/migrations/`.

The migration runner:
- Discovers SQL migration files in name order.
- Records successfully applied migrations in the `schema_migrations` table.
- Applies each migration only once.
- Applies pending migrations automatically when the application initializes its database.

To apply pending migrations manually:

```bash
npm run migrate
```

Never modify a migration that has already been applied in production. Add a new numbered migration for subsequent schema changes.

### Included migrations

| Migration | Purpose |
|---|---|
| `001_init.sql` | Initial database schema |
| `002_notes.sql` | Lead notes |
| `003_notes_content.sql` | Adds the note content column |
| `004_backfill_note_content.sql` | Restores existing note text from the legacy body column |
| `005_unique_submission_id.sql` | Enforces unique enquiry submission IDs |

Migration 004 preserves existing note records while backfilling their content. Migration 005 allows multiple NULL submission IDs but prevents duplicate non-NULL submission IDs. It refuses to proceed if existing duplicate non-NULL IDs are found.

## Implemented fixes

The assignment addresses six application issues:

1. **Daily digest timezone handling:** Corrected IST calendar-day boundaries so late-night leads are included in the appropriate daily digest.
2. **Leads-today counter:** Replaced process-local counter state with a database-backed count, allowing multiple application instances to return consistent results.
3. **Lead listing performance:** Replaced repeated per-lead database queries with a combined query to reduce database round trips.
4. **Lead access control:** Applied team-based access restrictions to lead listing, detail, and note routes for managers and members.
5. **Legacy note content:** Added a migration and API fallback to ensure existing note text remains available after the schema change.
6. **Duplicate enquiry submissions:** Added database-enforced idempotency and transactional outbox recording to prevent duplicate leads and thank-you messages.

## Production environment

The original production environment described in the assignment has the following characteristics:

- The API runs on AWS Lambda in the Mumbai region (`ap-south-1`).
- Multiple Lambda instances can handle requests independently.
- The database is a hosted SQLite service, with database queries involving network round trips.
- A scheduler calls `POST /api/internal/digest` every day at 9:00 AM IST.
- The enquiry form is embedded on multiple client websites.
- Mobile users on slow connections may tap Send more than once.

The assignment initially reported that migrations `001` through `003` had been applied in production.

Migrations `004` and `005` are included in this repository. Their production application and deployment have not been verified as part of this assignment.

## Verification

The complete automated test suite passed with **24 tests and 0 failures** after the six fixes.

The repository also includes `INCIDENTS.md`, which documents the investigation, root cause, fix, regression tests, and verification for each of the six bugs.