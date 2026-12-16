-- ════════════════════════════════════════════════════════════════════════════
--  Prep365 automation v3 — engagement cycle + Prep365 call-history sync.
--   • Student: up to 2 attempts per local day (retry ~2.5 h after no answer)
--   • Progress recheck ~48 h after the student round
--   • Parent escalation (verified linked parent), parent follow-up next day
--   • One authoritative call record per call, synced to Prep365 (idempotent)
--  Run once in the Supabase SQL editor AFTER migration_prep365_automation_v2.sql.
--  Safe to re-run. Until it is run, automation stays OFF (fails closed).
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. Settings ──────────────────────────────────────────────────────────────
ALTER TABLE prep365_automation_settings
  ADD COLUMN IF NOT EXISTS retry_minutes            INTEGER NOT NULL DEFAULT 150,   -- 2nd student attempt after no answer
  ADD COLUMN IF NOT EXISTS student_attempts_per_day INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS recheck_hours            INTEGER NOT NULL DEFAULT 48,    -- progress recheck after a call round
  ADD COLUMN IF NOT EXISTS parent_attempts_per_day  INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS parent_max_calls         INTEGER NOT NULL DEFAULT 3,     -- per escalation, then "needs counselor"
  ADD COLUMN IF NOT EXISTS test_fast_timers         BOOLEAN NOT NULL DEFAULT FALSE; -- Test Mode only: minutes instead of hours

-- ── 2. Per-recipient engagement state ────────────────────────────────────────
ALTER TABLE prep365_automation_students
  ADD COLUMN IF NOT EXISTS stage             TEXT,          -- student_calling | monitoring | escalated | parent_monitoring | needs_counselor | resolved
  ADD COLUMN IF NOT EXISTS next_action_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recheck_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escalation_status TEXT,          -- pending | parent_no_answer | parent_answered | waiting_test_list | no_parent | cancelled
  ADD COLUMN IF NOT EXISTS flow              JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ── 3. Call records (authoritative call history) ────────────────────────────
ALTER TABLE prep365_automation_calls
  ADD COLUMN IF NOT EXISTS attempt_no         INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS stage              TEXT,         -- student_first | student_second | parent_escalation | parent_followup | manual
  ADD COLUMN IF NOT EXISTS parent_id          TEXT,
  ADD COLUMN IF NOT EXISTS children           JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS transcript         TEXT,
  ADD COLUMN IF NOT EXISTS ai_summary         TEXT,
  ADD COLUMN IF NOT EXISTS key_points         JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS response           TEXT,
  ADD COLUMN IF NOT EXISTS agreed_to_complete BOOLEAN,
  ADD COLUMN IF NOT EXISTS issues             JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS opted_out          BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS answered_by        TEXT,
  ADD COLUMN IF NOT EXISTS follow_up_required BOOLEAN,
  ADD COLUMN IF NOT EXISTS follow_up_type     TEXT,
  ADD COLUMN IF NOT EXISTS next_follow_up_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sync_status        TEXT,         -- pending | synced | failed | skipped
  ADD COLUMN IF NOT EXISTS sync_attempts      INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sync_next_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sync_error         TEXT,
  ADD COLUMN IF NOT EXISTS synced_at          TIMESTAMPTZ;

-- call_day is now the RECIPIENT's local date. Up to N attempts per day: unique
-- per (recipient, day, attempt) for automated calls; manual calls are not limited.
DROP INDEX IF EXISTS uq_p365_calls_student_day;
CREATE UNIQUE INDEX IF NOT EXISTS uq_p365_calls_recipient_day_attempt
  ON prep365_automation_calls(student_id, call_day, attempt_no) WHERE mode IN ('test', 'production');
CREATE INDEX IF NOT EXISTS idx_p365_calls_sync    ON prep365_automation_calls(sync_status, sync_next_at);
CREATE INDEX IF NOT EXISTS idx_p365_calls_linked  ON prep365_automation_calls USING GIN (linked_student_ids);
CREATE INDEX IF NOT EXISTS idx_p365_calls_queued  ON prep365_automation_calls(queued_at DESC);

-- Allow the new 'manual' mode (calls placed from the Student Check-ins "Call" buttons).
ALTER TABLE prep365_automation_calls DROP CONSTRAINT IF EXISTS prep365_automation_calls_mode_check;
DO $$ BEGIN
  ALTER TABLE prep365_automation_calls
    ADD CONSTRAINT prep365_automation_calls_mode_check CHECK (mode IN ('test', 'production', 'manual'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
