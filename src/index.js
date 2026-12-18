/**
 * Prep365 Calling
 * Entry point — auto-starts localtunnel so Twilio webhooks always work.
 *
 * Pipeline:
 *   Google Sheets → Twilio call → OpenAI/Claude → Qualification
 *   → Google Calendar booking → Sheet update → Email follow-up
 */
require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const helmet   = require('helmet');
const path     = require('path');
const fs       = require('fs');

const cfg    = require('./config');
const logger = require('./logger');
const poller = require('./jobs/poller');

const webhookRouter    = require('./routes/webhook');
const telnyxBridgeRouter = require('./routes/telnyxBridge');
const livekitWebhookRouter = require('./routes/livekitWebhook');
const apiRouter        = require('./routes/api');
const crmRouter        = require('./routes/crm');
const authRouter       = require('./routes/auth');
const counselorsRouter = require('./routes/counselors');
const campaignsRouter  = require('./routes/campaigns');
const classesRouter    = require('./routes/classes');
const { requireAuth, requireAdmin, requireAuthQuery } = require('./middleware/auth');
const billingRouter    = require('./routes/billing');
const followUpEngine   = require('./jobs/followUpEngine');
const livekitSvc       = require('./services/livekitService');
const tzScheduler      = require('./jobs/tzScheduler');
const emailCallbackPoller = require('./jobs/emailCallbackPoller');
const meetingReminderPoller = require('./jobs/meetingReminderPoller');
const billingPoller    = require('./jobs/billingPoller');
const transcriptionProcessor = require('./jobs/transcriptionProcessor');
const prep365Poller    = require('./jobs/prep365Poller');
const brandingRouter   = require('./routes/branding');

const app = express();

// ── Gzip Compression — reduces API/HTML payload by 60-80% ──────────────────
try {
  const compression = require('compression');
  app.use(compression({ level: 6, threshold: 1024 }));
} catch (_) {
  // compression not installed — skip silently
}

// ── Middleware ──────────────────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.urlencoded({ extended: false, limit: '20mb' }));   // Twilio posts form-encoded
app.use(express.json({
  limit: '20mb',
  type: ['application/json', 'application/webhook+json'], // LiveKit webhooks use the latter
  verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); }, // needed to verify LiveKit's webhook signature
}));

app.use((req, res, next) => {
  logger.debug(`${req.method} ${req.path}`);
  next();
});

// ── Routes ──────────────────────────────────────────────────────────────────
// Twilio webhooks — NO auth (Twilio posts without our JWT)
app.use('/webhook', webhookRouter);
app.use('/webhook/telnyx-bridge', telnyxBridgeRouter);

// LiveKit server webhooks (room/track/egress events) — NO auth, LiveKit signs the payload itself
app.use('/webhook/livekit', livekitWebhookRouter);

// Public auth bootstrap (returns Supabase URL + anon key)
app.use('/auth', authRouter);

// Public "Book a Demo" submissions (no login; validated + rate-limited)
const demoRequests = require('./routes/demoRequests');
app.use('/public/demo-requests', demoRequests.publicRouter);

// Public API endpoint for meeting tokens (no JWT required)
app.post('/api/meeting/token', async (req, res) => {
  try {
    const { roomName, participantName, isHost } = req.body;
    if (!roomName || !participantName) {
      return res.status(400).json({ error: 'roomName and participantName are required' });
    }
    const token = await livekitSvc.generateToken(roomName, participantName, { isHost });
    res.json({ token, url: cfg.livekit.url });
  } catch (err) {
    logger.error('Failed to generate LiveKit token', { msg: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Real-time SSE stream — authenticated via ?token= query param because the
// browser EventSource API cannot send Authorization headers. Registered BEFORE
// the blanket requireAuth below (which would 401 the header-less EventSource).
app.get('/api/crm/updates/stream', requireAuthQuery, crmRouter.streamHandler);

// ── Prep365 Manual Sync Endpoint ─────────────────────────────────────────────
// Read-only list refresh. Auth: Bearer <PREP365_API_KEY from env>, header
// x-api-key / x-prep365-secret, or an approved user's session (requireAuth).
app.post(['/api/prep365/sync', '/prep365/sync'], requireAuth, async (req, res) => {
  try {
    const prep365Svc = require('./services/prep365Service');
    const dryRunParam = req.body?.dryRun !== undefined ? req.body.dryRun : req.query?.dryRun;
    const result = await prep365Svc.fetchCandidates();
    res.json({ ok: true, ...result });
  } catch (err) {
    logger.error('Prep365 manual sync error', { msg: err.message });
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Call Log Download / Export Endpoint (CSV / JSON) ─────────────────────────
// Contains student names, phones and transcripts → signed-in users / service key only.
app.get(['/call-log', '/api/prep365/call-log'], requireAuth, async (req, res) => {
  try {
    const prep365Svc = require('./services/prep365Service');
    const { format, from, to, studentId } = req.query;
    const result = await prep365Svc.getCallLog({ format, from, to, studentId });

    if (format === 'csv' && result.csv) {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="prep365_call_log.csv"');
      return res.send(result.csv);
    }
    res.json(result);
  } catch (err) {
    logger.error('call-log error', { msg: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Global dynamic branding (public GET, admin-protected POST/DELETE)
app.use('/api/branding', brandingRouter);

// Static custom branding assets
app.use('/assets/branding', express.static(path.join(__dirname, '../dashboard/assets/branding')));

// Prep365 call recording by signed link (?sig=…): each link opens only its own call's
// recording, so Prep365 can play/proxy it without sending a key. Without a valid
// sig the request falls through to the normal (key / admin) route below.
app.get('/api/prep365/automation/calls/:id/recording', async (req, res, next) => {
  const auto = require('./services/prep365Automation');
  if (!req.query.sig || !auto.verifyRecordingSig(req.params.id, String(req.query.sig))) return next();
  try {
    const buf = await auto.getRecording(req.params.id);
    if (!buf) return res.status(404).json({ error: 'Recording not found' });
    res.set({ 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600', 'Accept-Ranges': 'none' });
    res.end(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Protected dashboard API — all /api/* (except public routes above) require a valid Supabase JWT
app.use('/api', requireAuth);
app.use('/api', apiRouter);
app.use('/api/crm', crmRouter);
app.use('/api/campaigns', campaignsRouter);
app.use('/api/classes', classesRouter);
app.use('/api/billing', billingRouter);
app.use('/api/counselors', requireAdmin, counselorsRouter);
app.use('/api/demo-requests', requireAdmin, demoRequests.adminRouter);

app.get('/health', (_req, res) =>
  res.json({ status: 'ok', uptime: Math.round(process.uptime()), ts: new Date() })
);

app.post('/admin/poll', (_req, res) => {
  poller.pollOnce();
  res.json({ message: 'Poll triggered' });
});

const dashDir = path.join(__dirname, '../dashboard');

// Redirect legacy/explicit .html paths to clean URLs
app.get('/login.html', (req, res) => {
  res.redirect(301, '/login');
});
app.get('/index.html', (req, res) => {
  res.redirect(301, '/dashboard');
});

// Route for home/landing page
app.get('/', (req, res) => {
  res.sendFile(path.join(dashDir, 'home.html'));
});

// Route for clean dashboard URL
app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(dashDir, 'index.html'));
});

// Route for clean login URL
app.get('/login', (req, res) => {
  res.sendFile(path.join(dashDir, 'login.html'));
});

// Redirect legacy explicit .html path to clean URL
app.get('/reset-password.html', (req, res) => {
  res.redirect(301, '/reset-password' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
});

// Route for clean password-reset URL (target of the Supabase recovery email link)
app.get('/reset-password', (req, res) => {
  res.sendFile(path.join(dashDir, 'reset-password.html'));
});

// Route for meeting UI
app.get('/meeting/:roomName', (req, res) => {
  res.sendFile(path.join(dashDir, 'meeting.html'));
});

if (fs.existsSync(dashDir)) {
  app.use('/', express.static(dashDir, {
    setHeaders: (res, filePath) => {
      // HTML files: always fresh (no caching) so changes are instant
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        // Static assets (images, favicon, fonts): cache for 7 days
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      }
    }
  }));
}

// ── Global error handler ────────────────────────────────────────────────────
app.use((err, req, res, _next) => {
  logger.error('Unhandled error', { msg: err.message, stack: err.stack?.split('\n').slice(0,3), path: req.path });

  // For Twilio webhooks, ALWAYS return valid TwiML (status 200) so the caller
  // hears a polite message instead of "application error"
  if (req.path.includes('/webhook/call/')) {
    res.type('text/xml').status(200).send(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Response>' +
        '<Say voice="Polly.Joanna-Neural">' +
          'I apologize, we are experiencing a brief technical issue. ' +
          'A team member will call you back shortly. Thank you for your patience.' +
        '</Say>' +
        '<Hangup/>' +
      '</Response>'
    );
    return;
  }

  res.status(500).json({ error: 'Internal server error', detail: err.message });
});

// ── Tunnel (serveo.net SSH — no browser bypass, no account needed) ───────────
const tunnelMgr = require('./utils/tunnel');

// ── Boot ─────────────────────────────────────────────────────────────────────
async function boot() {
  try {
    // 1. Supabase — verify connectivity
    const supabase = require('./db/supabase');
    const { error: pingErr } = await supabase.from('leads').select('id').limit(1);
    if (pingErr) throw new Error(`Supabase connection failed: ${pingErr.message}`);
    logger.info('Supabase connected ✅');

    // 1b. Seed default campaigns (no-op if the campaigns table isn't set up yet)
    require('./services/campaignService').ensureDefaultCampaigns().catch(() => {});

    // 2. Google Sheet headers
    const sheetsSvc = require('./services/sheetsService');
    await sheetsSvc.ensureHeaders().catch(() => {});

    // 3. HTTP server
    await new Promise((resolve, reject) => {
      const server = app.listen(cfg.server.port, '0.0.0.0', () => {
        logger.info(`🚀 Agent listening on port ${cfg.server.port} (0.0.0.0)`);
        resolve();
      });
      // Handle listen errors (e.g. port already in use) gracefully instead of
      // letting the 'error' event go unhandled and crash with a raw stack trace.
      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          logger.error(`Port ${cfg.server.port} is already in use — another instance is probably ` +
            `still running. Stop it first, or set PORT to a free port, then retry.`);
        } else {
          logger.error('HTTP server error', { msg: err.message });
        }
        reject(err);
      });
    });

    // 4. Public URL: in production (Render/Railway/Fly/etc.) we already have a real HTTPS URL.
    //    Only start a tunnel for local development.
    const skipTunnel = cfg.server.env === 'production' || process.env.SKIP_TUNNEL === 'true';
    let tunnelUrl = null;
    if (skipTunnel) {
      logger.info(`🌍 Production mode — using BASE_URL: ${cfg.server.baseUrl}`);
    } else {
      logger.info('Starting public tunnel for local development…');
      tunnelUrl = await tunnelMgr.startTunnel(cfg.server.port).catch(e => {
        logger.error('Tunnel error:', e.message);
        return null;
      });
    }

    // 5. Background jobs (sheets polling, reminders, follow-up engine, timezone scheduler)
    poller.start();
    followUpEngine.start();
    tzScheduler.start();
    emailCallbackPoller.start();
    // IMAP polling has been replaced with Brevo Inbound Webhooks
    // require('./services/imapService').connect();
    meetingReminderPoller.start();
    billingPoller.start();
    transcriptionProcessor.start();
    prep365Poller.start();
    // Prep365 automated calls: fail-closed (Test Mode + empty selection = no calls).
    require('./services/prep365Automation').start();
    require('./services/bulkCallService').start(); // watchdog + resume interrupted bulk runs

    // One-time historical billing import — scans every existing call and
    // creates billing rows with the actual Twilio price. Guarded so it runs
    // once; no-ops if the billing table isn't set up yet. Non-blocking.
    require('./services/billingService').autoBackfillOnce().catch(() => {});

    // 5b. Keep-alive self-ping for free hosting (Render)
    setInterval(() => {
      const pingUrl = tunnelUrl || cfg.server.baseUrl;
      if (pingUrl && pingUrl.startsWith('http')) {
        fetch(`${pingUrl}/health`).catch(() => {});
      }
    }, 14 * 60 * 1000); // Ping every 14 minutes

    // 6. Beautiful Ready Summary (Guarantees clean, clickable links in console)
    const localUrl = `http://localhost:${cfg.server.port}`;
    const activeUrl = tunnelUrl || cfg.server.baseUrl;
    const webhookUrl = `${activeUrl}/webhook/call/start`;

    console.log('\n\x1b[1m\x1b[32m  🚀 Prep365 Calling is READY!\x1b[0m');
    console.log('  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`  \x1b[1m➜\x1b[0m  \x1b[1mLocal URL:\x1b[0m     \x1b[36m${localUrl}\x1b[0m`);
    if (tunnelUrl) {
      console.log(`  \x1b[1m➜\x1b[0m  \x1b[1mTunnel URL:\x1b[0m    \x1b[36m${activeUrl}\x1b[0m`);
    } else {
      console.log(`  \x1b[1m➜\x1b[0m  \x1b[1mBase URL:\x1b[0m      \x1b[36m${activeUrl}\x1b[0m`);
    }
    console.log(`  \x1b[1m➜\x1b[0m  \x1b[1mTwilio Webhook:\x1b[0m \x1b[36m${webhookUrl}\x1b[0m`);
    console.log(`  \x1b[1m➜\x1b[0m  \x1b[1mCaller ID:\x1b[0m      \x1b[32m${cfg.twilio.phoneNumber}\x1b[0m`);
    console.log('  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  } catch (err) {
    logger.error('Boot failed', { msg: err.message });
    process.exit(1);
  }
}

async function shutdown(signal) {
  logger.info(`${signal} received — shutting down…`);
  tunnelMgr.stopTunnel();
  poller.stop();
  prep365Poller.stop();
  require('./services/prep365Automation').stop();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

boot();
