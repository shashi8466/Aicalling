-- ════════════════════════════════════════════════════════════════════════════
--  Admin approval workflow + Book a Demo requests
--  Run once in the Supabase SQL editor (safe to re-run).
--
--  * profiles.id IS the Supabase Auth user id (FK to auth.users) — that is the
--    auth_user_id link; there is no second copy to keep in sync.
--  * Roles and approval are changed ONLY by the server (service role). Signed-in
--    users can no longer update their own profile row directly.
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. Approval columns on profiles ─────────────────────────────────────────
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS requested_role  TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS reviewed_by     UUID REFERENCES profiles(id) ON DELETE SET NULL;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS reviewed_at     TIMESTAMPTZ;

ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_approval_status_check;
ALTER TABLE profiles ADD  CONSTRAINT profiles_approval_status_check
  CHECK (approval_status IN ('pending', 'approved', 'rejected', 'deactivated'));
ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_requested_role_check;
ALTER TABLE profiles ADD  CONSTRAINT profiles_requested_role_check
  CHECK (requested_role IS NULL OR requested_role IN ('admin', 'counselor'));

-- Existing accounts: active ones stay approved (the column default above).
-- Inactive admins were unapproved sign-up requests → pending admin requests
-- (role held at counselor until approved). Other inactive accounts → deactivated.
UPDATE profiles
   SET approval_status = 'pending', requested_role = 'admin', role = 'counselor'
 WHERE is_active = false AND role = 'admin' AND approval_status = 'approved';
UPDATE profiles
   SET approval_status = 'deactivated'
 WHERE is_active = false AND approval_status = 'approved';

-- New rows default to the least-privileged state.
ALTER TABLE profiles ALTER COLUMN approval_status SET DEFAULT 'pending';
ALTER TABLE profiles ALTER COLUMN is_active       SET DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_profiles_approval_status ON profiles(approval_status);

-- ── 2. New-auth-user trigger: never trust user-supplied metadata for role ───
-- Anyone holding the public anon key could call Supabase signUp() directly with
-- { role: 'admin' } in user metadata; the old trigger copied that into profiles.
CREATE OR REPLACE FUNCTION handle_new_auth_user()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, email, role, is_active, approval_status)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
    NEW.email,
    'counselor',
    false,
    'pending'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- ── 3. Profiles RLS: read own row only; no client-side writes ───────────────
-- The old "Users can update own profile" policy let any signed-in user set their
-- own role to 'admin' through the public API. Name/phone edits go through the
-- server (PUT /auth/profile), which uses the service role.
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can update own profile" ON profiles;
DROP POLICY IF EXISTS "Users can view own profile"   ON profiles;
CREATE POLICY "Users can view own profile" ON profiles
  FOR SELECT USING (auth.uid() = id);

-- ── 4. is_admin(): approved, active admins only ─────────────────────────────
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
     WHERE id = auth.uid()
       AND role = 'admin'
       AND is_active = true
       AND approval_status = 'approved'
  );
$$;

-- Policies that checked role = 'admin' inline now use is_admin(), so a
-- deactivated or rejected admin loses database access too.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS counselor_id          UUID REFERENCES profiles(id) ON DELETE SET NULL;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_counselor_id UUID REFERENCES profiles(id) ON DELETE SET NULL;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS created_by            UUID REFERENCES profiles(id) ON DELETE SET NULL;

DROP POLICY IF EXISTS "Counselor own leads select" ON leads;
CREATE POLICY "Counselor own leads select" ON leads FOR SELECT USING (
  counselor_id = auth.uid() OR assigned_counselor_id = auth.uid() OR created_by = auth.uid() OR public.is_admin());
DROP POLICY IF EXISTS "Counselor own leads update" ON leads;
CREATE POLICY "Counselor own leads update" ON leads FOR UPDATE USING (
  counselor_id = auth.uid() OR assigned_counselor_id = auth.uid() OR created_by = auth.uid() OR public.is_admin());
DROP POLICY IF EXISTS "Counselor own leads insert" ON leads;
CREATE POLICY "Counselor own leads insert" ON leads FOR INSERT WITH CHECK (
  counselor_id = auth.uid() OR assigned_counselor_id = auth.uid() OR created_by = auth.uid() OR public.is_admin());
DROP POLICY IF EXISTS "Counselor own leads delete" ON leads;
CREATE POLICY "Counselor own leads delete" ON leads FOR DELETE USING (public.is_admin());

DO $$
BEGIN
  IF to_regclass('public.app_branding') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "Only admin can update branding" ON app_branding';
    EXECUTE 'CREATE POLICY "Only admin can update branding" ON app_branding FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin())';
  END IF;
END $$;

-- ── 5. Book a Demo requests ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS demo_requests (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name    TEXT        NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 120),
  email        TEXT        NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  phone        TEXT        NOT NULL CHECK (char_length(phone) BETWEEN 7 AND 32),
  message      TEXT        NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  status       TEXT        NOT NULL DEFAULT 'new'
                           CHECK (status IN ('new', 'contacted', 'converted', 'closed')),
  admin_notes  TEXT        NOT NULL DEFAULT '' CHECK (char_length(admin_notes) <= 5000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_demo_requests_created_at ON demo_requests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_demo_requests_status     ON demo_requests(status);
CREATE INDEX IF NOT EXISTS idx_demo_requests_email      ON demo_requests(lower(email));

DROP TRIGGER IF EXISTS set_demo_requests_updated_at ON demo_requests;
CREATE TRIGGER set_demo_requests_updated_at
  BEFORE UPDATE ON demo_requests
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Visitors submit through the server endpoint (POST /public/demo-requests),
-- which validates, rate-limits and inserts with the service role. There is
-- deliberately NO anon/public policy: nobody can read, list or insert rows
-- with the public key. Approved admins may read/manage through RLS as well.
ALTER TABLE demo_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins manage demo requests" ON demo_requests;
CREATE POLICY "Admins manage demo requests" ON demo_requests
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());
