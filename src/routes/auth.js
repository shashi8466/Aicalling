/**
 * Auth Routes  —  /auth/*
 * /auth/config  is PUBLIC (no token needed — bootstraps the frontend client)
 * All other routes require a valid Supabase JWT.
 */
const express  = require('express');
const { createClient } = require('@supabase/supabase-js');
const router   = express.Router();
const supabase = require('../db/supabase');
const { requireAuth, invalidateAuthCache } = require('../middleware/auth');
const logger   = require('../logger');
const { approvalSupported, statusOf, syncAuthClaims } = require('../services/accessService');

// Friendly, reusable message for the duplicate-email case
const DUPLICATE_EMAIL_MSG =
  "An account with this email already exists. Please log in or use the 'Forgot Password' option to reset your password.";

// Anon-key client — used for public auth flows (password-reset email).
// Falls back gracefully if the anon key is missing.
let anonClient = null;
function getAnonClient() {
  if (anonClient) return anonClient;
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) return null;
  anonClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return anonClient;
}

// Resolve the public base URL used for the password-reset redirect link
function resolveBaseUrl(req) {
  const configured = (process.env.BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  // Fall back to the request's own origin (works behind proxies via x-forwarded-*)
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host  = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

// ── Public: return Supabase URL + anon key so the frontend can init the client
router.get('/config', (_req, res) => {
  res.json({
    supabaseUrl:     process.env.SUPABASE_URL     || '',
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
  });
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const phoneDigits = p => String(p || '').replace(/\D/g, '');
const validPhone = p => /^[+\d][\d\s().-]*$/.test(String(p).trim()) && phoneDigits(p).length >= 7 && phoneDigits(p).length <= 15;

// ── POST /auth/signup ── Public registration  { accountType: 'admin' | 'counselor', ... }
// The browser only chooses WHICH registration path to use; the server decides
// what that path grants, and neither path ever grants admin rights:
//   counselor → restricted Counselor role, approved + active immediately.
//   admin     → pending request: role held at 'counselor', is_active false,
//               approval_status 'pending'. Unusable until an approved admin
//               approves it (POST /api/counselors/:id/approve assigns 'admin').
router.post('/signup', async (req, res) => {
  try {
    const { fullName, email, password, confirmPassword, phone } = req.body || {};
    const accountType = req.body?.accountType ?? req.body?.role;
    if (!['admin', 'counselor'].includes(accountType)) {
      return res.status(400).json({ error: 'Select an account type (Admin or Counselor)' });
    }
    const isCounselor = accountType === 'counselor';
    if (!fullName?.trim() || fullName.trim().length > 120) return res.status(400).json({ error: 'Full name is required' });
    if (!email?.trim() || !EMAIL_RE.test(email.trim())) return res.status(400).json({ error: 'Enter a valid email address' });
    if (phone && !validPhone(phone)) return res.status(400).json({ error: 'Enter a valid phone number' });
    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    if (confirmPassword !== undefined && confirmPassword !== password) {
      return res.status(400).json({ error: 'Passwords do not match' });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // ── Duplicate-account guard (pre-check) ──────────────────────────────────
    // Query the profiles table first so we can return a clear message even if
    // the auth-layer error text ever changes. Service role bypasses RLS.
    const { data: existing, error: lookupErr } = await supabase
      .from('profiles')
      .select('id')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (lookupErr) return res.status(500).json({ error: lookupErr.message });
    if (existing) {
      return res.status(409).json({ error: DUPLICATE_EMAIL_MSG });
    }

    // Create Supabase auth user using service role key (auto-confirm email)
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email:          normalizedEmail,
      password,
      email_confirm:  true,
      user_metadata:  { full_name: fullName.trim() },   // no role: metadata is user-editable
    });

    if (authErr) {
      // Backstop: catch the duplicate at the auth layer too (handles the race
      // where an auth user exists without a matching profile row).
      if (authErr.message?.includes('already registered') ||
          authErr.message?.includes('already been registered') ||
          authErr.message?.includes('already exists')) {
        return res.status(409).json({ error: DUPLICATE_EMAIL_MSG });
      }
      return res.status(500).json({ error: authErr.message });
    }

    // Before the approval migration runs, the legacy form of a pending admin
    // request (role admin + inactive) is also treated as pending.
    const withApproval = await approvalSupported();
    const row = {
      id:        authData.user.id,
      full_name: fullName.trim(),
      email:     normalizedEmail,
      phone:     (phone || '').trim(),
      ...(isCounselor
        ? { role: 'counselor', is_active: true, ...(withApproval ? { approval_status: 'approved', requested_role: 'counselor' } : {}) }
        : { is_active: false, ...(withApproval ? { role: 'counselor', requested_role: 'admin', approval_status: 'pending' } : { role: 'admin' }) }),
    };
    const { data: profile, error: profErr } = await supabase
      .from('profiles').upsert(row, { onConflict: 'id' }).select().single();

    if (profErr) {
      // Don't leave a login without a profile behind.
      await supabase.auth.admin.deleteUser(authData.user.id).catch(() => {});
      return res.status(500).json({ error: 'Could not create your account. Please try again.' });
    }
    await syncAuthClaims(profile.id, profile);

    if (isCounselor) {
      logger.info(`Counselor self-registered: profile ${profile.id} (active)`);
      return res.status(201).json({
        ok: true,
        accountType: 'counselor',
        approvalStatus: 'approved',
        message: 'Your Counselor account is ready.',
      });
    }
    logger.info(`Admin access requested: profile ${profile.id} (pending approval)`);
    res.status(201).json({
      ok: true,
      accountType: 'admin',
      approvalStatus: 'pending',
      message: 'Your Admin registration has been submitted. You will be able to log in once an existing administrator approves your request.',
    });
  } catch (e) {
    logger.error('signup failed', { msg: e.message });
    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

// (The old public POST /auth/bootstrap — which created or revealed a default
//  admin with a fixed password — has been removed.)

// ── GET /auth/me ── current user + profile (only reachable when approved)
router.get('/me', requireAuth, (req, res) => {
  const p = req.profile;
  res.json({
    id:             req.user.id,
    email:          req.user.email,
    fullName:       p.full_name,
    role:           p.role,
    phone:          p.phone,
    isActive:       p.is_active,
    approvalStatus: statusOf(p),
    createdAt:      p.created_at,
  });
});

// ── PUT /auth/profile ── update display name and phone
router.put('/profile', requireAuth, async (req, res) => {
  const { fullName, phone } = req.body;
  if (!fullName?.trim()) return res.status(400).json({ error: 'Full name is required' });

  const { data, error } = await supabase
    .from('profiles')
    .update({
      full_name:  fullName.trim(),
      phone:      (phone || '').trim(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', req.user.id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  invalidateAuthCache(req.user.id);
  logger.info(`Profile updated: ${req.user.email}`);
  res.json({ ok: true, fullName: data.full_name, phone: data.phone });
});

// ── POST /auth/change-password ── requires current password verification
router.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'currentPassword and newPassword are required' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }

  // Re-authenticate to verify current password. MUST use a throwaway client:
  // signing in on the shared service-role client would store this user's
  // session on it, and every later server query would then run as this user
  // under RLS (admin views would stop seeing other counselors' data).
  const verifyClient = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
  const { error: signInErr } = await verifyClient.auth.signInWithPassword({
    email:    req.user.email,
    password: currentPassword,
  });
  if (signInErr) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  // Update via admin API (service role bypasses email confirmation)
  const { error } = await supabase.auth.admin.updateUserById(req.user.id, {
    password: newPassword,
  });
  if (error) return res.status(500).json({ error: error.message });

  logger.info(`Password changed: ${req.user.email}`);
  res.json({ ok: true, message: 'Password updated successfully' });
});

// ── POST /auth/forgot-password ── Public: send a password-reset email
// Uses Supabase Auth's built-in recovery email. Always responds with success
// (even when the email is unknown) to prevent account enumeration.
router.post('/forgot-password', async (req, res) => {
  try {
    const email = (req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const client = getAnonClient();
    if (!client) {
      logger.error('Forgot-password requested but SUPABASE_ANON_KEY is not configured');
      return res.status(500).json({ error: 'Password reset is not available. Please contact support.' });
    }

    const redirectTo = `${resolveBaseUrl(req)}/reset-password`;
    const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo });

    // Log real errors server-side but never leak whether the email exists.
    if (error) {
      logger.warn(`Password-reset email issue for ${email}: ${error.message}`);
    } else {
      logger.info(`Password-reset email requested for ${email}`);
    }

    return res.json({
      ok: true,
      message: 'If an account exists for that email, a password reset link has been sent.',
    });
  } catch (e) {
    logger.error('forgot-password failed', { msg: e.message });
    // Still respond generically to avoid leaking state
    return res.json({
      ok: true,
      message: 'If an account exists for that email, a password reset link has been sent.',
    });
  }
});

// ── POST /auth/reset-password ── Complete a password reset
// The frontend obtains a short-lived recovery access token (from the email
// link) and sends it here with the new password. We verify the token, then
// update the password server-side via the service role.
router.post('/reset-password', async (req, res) => {
  try {
    const { accessToken, newPassword } = req.body || {};
    if (!accessToken) return res.status(400).json({ error: 'Reset session is invalid or has expired. Please request a new link.' });
    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    // Validate the recovery token and resolve the user it belongs to.
    const { data: userData, error: verifyErr } = await supabase.auth.getUser(accessToken);
    if (verifyErr || !userData?.user) {
      return res.status(401).json({ error: 'Reset link is invalid or has expired. Please request a new one.' });
    }

    const { error: updErr } = await supabase.auth.admin.updateUserById(userData.user.id, {
      password: newPassword,
    });
    if (updErr) return res.status(500).json({ error: updErr.message });

    logger.info(`Password reset completed: ${userData.user.email}`);
    return res.json({ ok: true, message: 'Password updated successfully. You can now sign in.' });
  } catch (e) {
    logger.error('reset-password failed', { msg: e.message });
    return res.status(500).json({ error: e.message });
  }
});

module.exports = router;
