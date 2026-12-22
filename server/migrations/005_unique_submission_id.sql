-- Refuse to continue if a non-null submission_id is already duplicated.
-- Existing rows are left unchanged. SQLite unique indexes still allow multiple NULLs.
CREATE TEMP TABLE submission_id_duplicates (
  submission_id TEXT PRIMARY KEY,
  copies INTEGER NOT NULL CHECK (copies = 1)
);

INSERT INTO submission_id_duplicates (submission_id, copies)
SELECT submission_id, COUNT(*)
FROM leads
WHERE submission_id IS NOT NULL
GROUP BY submission_id;

DROP TABLE submission_id_duplicates;

CREATE UNIQUE INDEX leads_submission_id_unique ON leads(submission_id);
