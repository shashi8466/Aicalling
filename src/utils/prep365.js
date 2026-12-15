/**
 * Prep365 helpers.
 *
 * POLICY: Prep365 students are called through exactly two paths, both in the
 * shared bulk queue:
 *   'prep365-checkins'   — an admin/counselor clicked "Call" / "Call selected"
 *                          (POST /api/prep365/call-students, prep365Calling.js)
 *   'prep365-automation' — the admin-controlled automation (prep365Automation.js):
 *                          Test Mode = selected students only; Production = all
 *                          students needing attention, max daily limit, 24 h
 *                          cooldown, local 8 AM–11 PM, re-checked before dialing.
 * Every other dialer (tzScheduler callbacks / scheduled calls, Leads/Classes bulk
 * runs, follow-up engine) skips leads where isPrep365Lead() is true.
 */
const PREP365_CAMPAIGN_ID = '4b6bb650-e951-4607-9624-02485f9f9d1c';

function isPrep365Lead(lead) {
  if (!lead) return false;
  const q = lead.qualification || {};
  return lead.source === 'Prep365'
    || lead.campaignId === PREP365_CAMPAIGN_ID
    || lead.campaign_id === PREP365_CAMPAIGN_ID
    || Boolean(q.prep365OutreachId || q.prep365StudentId);
}

module.exports = { isPrep365Lead, PREP365_CAMPAIGN_ID };
