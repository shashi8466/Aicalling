-- ════════════════════════════════════════════════════════════════════════════
--  Prep365 automation v2 — Students AND Parents as call recipients,
--  Prep365 call requests (event IDs) and full call history.
--  Run once in the Supabase SQL editor AFTER migration_prep365_automation.sql.
--  Safe to re-run. Only adds columns/tables; the app keeps failing closed
--  (Test Mode ON + empty Test list = no calls).
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. Settings: who production automation calls + typed Test list ─────────
ALTER TABLE prep365_automation_settings
  ADD COLUMN IF NOT EXISTS audience            TEXT   NOT NULL DEFAULT 'students',
  ADD COLUMN IF NOT EXISTS selected_recipients TEXT[] NOT NULL DEFAULT '{}';
DO $$ BEGIN
  ALTER TABLE prep365_automation_settings
    ADD CONSTRAINT p365_settings_audience_chk CHECK (audience IN ('students', 'parents', 'both'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Old Test list entries were student IDs → they become STUDENT recipients
-- (a selected student is never permission to call their parent).
UPDATE prep365_automation_settings
   SET selected_recipients = ARRAY(SELECT 's:' || x FROM unnest(selected_student_ids) x)
 WHERE cardinality(selected_recipients) = 0 AND cardinality(selected_student_ids) > 0;

-- ── 2. Per-recipient state (student_id now holds the recipient key) ────────
--  Keys: 's:<student id>'  or  'p:<parent phone>' / 'p:id:<parent profile id>'
ALTER TABLE prep365_automation_students
  ADD COLUMN IF NOT EXISTS recipient_type     TEXT   NOT NULL DEFAULT 'student',
  ADD COLUMN IF NOT EXISTS display_name       TEXT,
  ADD COLUMN IF NOT EXISTS phone              TEXT,
  ADD COLUMN IF NOT EXISTS linked_student_ids TEXT[] NOT NULL DEFAULT '{}';
-- v1 rows were keyed by bare student id and never led to a call; drop them.
DELETE FROM prep365_automation_students WHERE student_id NOT LIKE '%:%';

-- ── 3. Call history: everything needed for reporting and billing ───────────
ALTER TABLE prep365_automation_calls
  ADD COLUMN IF NOT EXISTS recipient_type     TEXT   NOT NULL DEFAULT 'student',
  ADD COLUMN IF NOT EXISTS recipient_name     TEXT,
  ADD COLUMN IF NOT EXISTS linked_student_ids TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS phone              TEXT,
  ADD COLUMN IF NOT EXISTS time_zone          TEXT,
  ADD COLUMN IF NOT EXISTS reason_codes       TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS campaign_id        TEXT,
  ADD COLUMN IF NOT EXISTS event_id           TEXT,
  ADD COLUMN IF NOT EXISTS telnyx_call_id     TEXT,
  ADD COLUMN IF NOT EXISTS call_status        TEXT,
  ADD COLUMN IF NOT EXISTS started_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS answered_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ended_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS duration_seconds   INTEGER,
  ADD COLUMN IF NOT EXISTS recording_url      TEXT,
  ADD COLUMN IF NOT EXISTS cost               NUMERIC,
  ADD COLUMN IF NOT EXISTS currency           TEXT,
  ADD COLUMN IF NOT EXISTS failure_reason     TEXT,
  ADD COLUMN IF NOT EXISTS retry_count        INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_p365_calls_lead   ON prep365_automation_calls(lead_id);
CREATE INDEX IF NOT EXISTS idx_p365_calls_phone  ON prep365_automation_calls(phone, queued_at DESC);
CREATE INDEX IF NOT EXISTS idx_p365_calls_telnyx ON prep365_automation_calls(telnyx_call_id);

-- ── 4. Call requests sent by Prep365 (idempotent by event_id) ─────────────
CREATE TABLE IF NOT EXISTS prep365_automation_requests (
  request_id     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id       TEXT        NOT NULL UNIQUE,
  recipient_key  TEXT,
  recipient_type TEXT,
  student_id     TEXT,
  status         TEXT        NOT NULL,             -- accepted | deferred | rejected | queued | completed | no_answer | failed | cancelled
  reason         TEXT        NOT NULL DEFAULT '',
  payload        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  ledger_id      UUID,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_p365_requests_status ON prep365_automation_requests(status, received_at);
ALTER TABLE prep365_automation_requests ENABLE ROW LEVEL SECURITY;
-- No policies: only the server (service role) can read or write it.
