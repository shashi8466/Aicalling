-- ════════════════════════════════════════════════════════════════════════════
--  Prep365 automated AI calls — Test Mode / Production Mode
--  Run once in the Supabase SQL editor (safe to re-run).
--
--  The app fails closed: until this runs, automation does nothing. After it
--  runs, the default is Test Mode ON with no students selected = no calls.
--  Only the server (service role) reads/writes these tables.
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. Settings (single row) ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS prep365_automation_settings (
  id                   TEXT        PRIMARY KEY DEFAULT 'global' CHECK (id = 'global'),
  test_mode            BOOLEAN     NOT NULL DEFAULT true,
  selected_student_ids TEXT[]      NOT NULL DEFAULT '{}',
  enabled_reasons      TEXT[]      NOT NULL DEFAULT ARRAY['INACTIVE','NO_RECENT_TESTS','MISSED_ASSIGNED_TOPICS','CUSTOM_PREP_BEHIND','DECLINING_PERFORMANCE'],
  wait_minutes         INTEGER     NOT NULL DEFAULT 120 CHECK (wait_minutes BETWEEN 60 AND 120),
  daily_limit          INTEGER     NOT NULL DEFAULT 100 CHECK (daily_limit BETWEEN 0 AND 1000),
  cooldown_hours       INTEGER     NOT NULL DEFAULT 24  CHECK (cooldown_hours BETWEEN 1 AND 720),
  updated_by           UUID        REFERENCES profiles(id) ON DELETE SET NULL,
  updated_by_email     TEXT,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO prep365_automation_settings (id) VALUES ('global') ON CONFLICT (id) DO NOTHING;

-- ── 2. Audit log (who changed what, when) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS prep365_automation_audit (
  id          BIGSERIAL   PRIMARY KEY,
  action      TEXT        NOT NULL,
  details     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  actor_id    UUID        REFERENCES profiles(id) ON DELETE SET NULL,
  actor_email TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_p365_audit_created ON prep365_automation_audit(created_at DESC);

-- ── 3. Per-student automation state ─────────────────────────────────────────
--  signature        what the student currently needs attention for
--  attention_since  when this signature was first seen (2-hour recheck timer)
CREATE TABLE IF NOT EXISTS prep365_automation_students (
  student_id            TEXT        PRIMARY KEY,
  signature             TEXT        NOT NULL DEFAULT '',
  attention_since       TIMESTAMPTZ,
  last_seen_at          TIMESTAMPTZ,
  status                TEXT        NOT NULL DEFAULT 'waiting',
  status_detail         TEXT        NOT NULL DEFAULT '',
  last_called_at        TIMESTAMPTZ,
  last_called_signature TEXT,
  last_lead_id          UUID,
  last_mode             TEXT,
  resolved_at           TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_p365_students_status ON prep365_automation_students(status);

-- ── 4. Call ledger: one row per automated call request ──────────────────────
--  call_day is the US Eastern calendar day. The unique index means a student
--  can never be queued twice on the same day, even if two servers run at once.
CREATE TABLE IF NOT EXISTS prep365_automation_calls (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id   TEXT        NOT NULL,
  mode         TEXT        NOT NULL CHECK (mode IN ('test', 'production')),
  call_day     DATE        NOT NULL,
  signature    TEXT        NOT NULL DEFAULT '',
  lead_id      UUID,
  run_id       TEXT,
  contact_type TEXT,
  outcome      TEXT        NOT NULL DEFAULT 'queued',
  detail       TEXT        NOT NULL DEFAULT '',
  queued_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_p365_calls_student_day ON prep365_automation_calls(student_id, call_day);
CREATE INDEX IF NOT EXISTS idx_p365_calls_day_mode ON prep365_automation_calls(call_day, mode);

-- ── 5. Server-only access ───────────────────────────────────────────────────
ALTER TABLE prep365_automation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE prep365_automation_audit    ENABLE ROW LEVEL SECURITY;
ALTER TABLE prep365_automation_students ENABLE ROW LEVEL SECURITY;
ALTER TABLE prep365_automation_calls    ENABLE ROW LEVEL SECURITY;
-- No policies: the public/anon key cannot read or change any of these tables.
