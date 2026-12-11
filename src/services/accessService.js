/**
 * Account access rules — the single place that decides whether a profile may
 * use the application. The database row (public.profiles, keyed by the
 * Supabase Auth user id) is the source of truth; JWT/user metadata is never
 * trusted for role or approval.
 *
 *   approval_status   is_active   → access
 *   approved          true        → allowed (role decides Admin vs Counselor)
 *   pending           –           → denied  (waiting for an admin)
 *   rejected          –           → denied
 *   deactivated / approved+inactive → denied
 *
 * Until supabase/migration_auth_approval_and_demo.sql has been run, the
 * approval columns do not exist; the legacy rule (is_active) is used instead.
 */
const supabase = require('../db/supabase');

const STATUSES = ['pending', 'approved', 'rejected', 'deactivated'];

const MESSAGES = {
  pending:     'Your Admin registration is awaiting approval. You will be able to log in once an existing administrator approves your request.',
  rejected:    'Your access request was not approved. Please contact an administrator.',
  deactivated: 'Your account has been deactivated. Please contact an administrator.',
};

let _supported = null;
let _checkedAt = 0;

/** True once the approval columns exist (cached; re-checked every minute while missing). */
async function approvalSupported() {
  if (_supported === true) return true;
  if (_supported === false && Date.now() - _checkedAt < 60 * 1000) return false;
  const { error } = await supabase.from('profiles').select('approval_status').limit(1);
  _supported = !error;
  _checkedAt = Date.now();
  return _supported;
}

/** Effective approval status for a profile row (works with or without the new columns). */
function statusOf(profile) {
  if (!profile) return 'deactivated';
  const s = profile.approval_status;
  if (STATUSES.includes(s)) {
    if (s === 'approved' && !profile.is_active) return 'deactivated';
    return s;
  }
  // Legacy rows: inactive admins were unapproved sign-ups.
  if (profile.is_active) return 'approved';
  return profile.role === 'admin' ? 'pending' : 'deactivated';
}

/** { allowed, status, message } for a profile row. */
function accessState(profile) {
  const status = statusOf(profile);
  const allowed = status === 'approved' && profile.is_active === true
    && ['admin', 'counselor'].includes(profile.role);
  return { allowed, status, message: allowed ? '' : (MESSAGES[status] || MESSAGES.deactivated) };
}

/** Role/approval as non-editable JWT claims (app_metadata). Informational; the server re-checks the DB. */
async function syncAuthClaims(userId, profile) {
  try {
    await supabase.auth.admin.updateUserById(userId, {
      app_metadata: { role: profile.role, approval_status: statusOf(profile) },
    });
  } catch (_) { /* claims are a convenience only */ }
}

module.exports = { STATUSES, MESSAGES, approvalSupported, statusOf, accessState, syncAuthClaims };
