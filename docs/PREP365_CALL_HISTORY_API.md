# Prep365 ⇄ Prep365 Calling: student "AI Calling History"

This is for the Prep365 team. It describes how automated AI call records reach Prep365, so each student can see **their own** call history on their dashboard.

All requests use the shared service key: `Authorization: Bearer <PREP365_API_KEY>`.

## 1. Push: we POST every finished call to Prep365

- **Target:** `POST {PREP365_BASE_URL}/call-results`, or `PREP365_CALL_HISTORY_URL` if it is set.
  - Today this endpoint answers **404**, so records stay in our queue and are retried.
  - When Prep365 accepts the call, the record is marked "synced".
- **Headers:** `Idempotency-Key: <callId>`. The same call may be sent more than once (retries); store it **once per `callId`** (upsert).
- **When:** about 90 seconds after the call ends, and again whenever the recording becomes available.
- **Response:** any 2xx counts as success.

### Record body

| Field | Meaning |
|---|---|
| `callId` / `idempotencyKey` | Unique id of this call record (upsert key) |
| `studentId` | The Prep365 student this call is about. Show the record **only** to this student |
| `studentName`, `recipientType` (`student`), `recipientName` | Who was called |
| `mode` | `test` or `production` |
| `calledAt`, `endedAt`, `timeZone` | When the call happened (ISO-8601 UTC) and the student's local zone |
| `stage`, `stageLabel` | `student_first` (1st call), `student_second` (call after a no-answer), `student_recheck` (2nd call, after the 3-day progress recheck found no progress), `parent_escalation` / `parent_followup` (parent call) |
| `eventId` | The request `eventId` that led to this call (yours, or ours `ac:…` for a follow-up — see §5) |
| `callingReason`, `reasons[]` | The categories the call covered, e.g. `MISSED_DAILY_TOPICS`, `MISSED_WEEKLY_TOPICS`, `CUSTOM_PREP_INCOMPLETE`, `CUSTOM_PREP_BEHIND_SCHEDULE` |
| `discussed[]` | Per student: `missedTopics[]`, `missedTopicCount`, `customPrep {planName, percentComplete, expectedPercentByNow, ...}` |
| `status` | `completed`, `no_answer` or `failed` |
| `outcome` | Display label: `Answered`, `No answer`, `Voicemail` or `Failed` |
| `answered`, `durationSeconds` | Whether the call was answered, and how long it lasted |
| `transcript` | The announcement Annie read (`Annie: …`). Empty when the call was not answered |
| `summary` | AI summary of the call |
| `keyPoints[]` | The pending items the reminder covered |
| `response` | `One-way announcement — no reply requested.` (the calls are one-way) |
| `nextFollowUpAt`, `followUpType` | Next scheduled action: `student_retry` (next-day call after a no-answer) or `progress_recheck` (3 full days after an answered call) |
| `recordingUrl` | A **permanent** link to the audio (see §3), or null until it is saved |
| `failureReason`, `optOut` | Why a call failed, and whether the student opted out |

## 2. Pull (alternative): Prep365 fetches a student's history

`GET {AI_CALLING_URL}/api/prep365/automation/call-history?studentId=<id>[&since=ISO]`

- Returns that student's records in the same shape as above.
- It never returns other students.

Use either the push or the pull.

### Parent dashboard: the same calls, for the parent's own children only

A call to a student must also appear on the dashboard of **each parent linked to that student** in Prep365. This includes the recording, transcript and summary.

- **Push:** show a record to a parent when its `studentId` (or any id in `linkedStudentIds`) is one of that parent's linked children.
- **Pull:** call the endpoint with the parent's identity added. It works only if that parent is linked to the student:

  `GET /api/prep365/automation/call-history?studentId=<childId>&parentId=<parentProfileId>`

  You can use `&parentPhone=<E.164>` in place of `parentId`. If the parent is not linked to that student, the response is **403**.

A parent with several children sees each child's calls, labelled with the child's name (`studentName`). A parent must never see a student who is not linked to them. A student sees only their own calls.

## 3. Recordings

`recordingUrl` looks like this:

`{AI_CALLING_URL}/api/prep365/automation/calls/<callId>/recording?sig=<signature>`

- It returns `audio/mpeg`.
- The `sig` parameter is a signature for that one call. With it, the link works **without** the service key, so it can be used directly in an `<audio>` player. It does not open any other call.
- Use the link exactly as received. A changed or missing `sig` returns **401**.
- Without `sig`, the link works only with the service key (`Authorization: Bearer <PREP365_API_KEY>`), from your server.
- The link does not expire. The audio is kept in our private storage.

## 4. What the student and parent dashboards should show

For each record, show:

- date and time (in the student's local time)
- reason
- missed topics
- incomplete Custom Prep activities
- AI summary and key points
- announcement transcript
- outcome and duration
- recording player
- next follow-up date and status

Sort the records newest first.

## 5. SMS and email first, then our call 2 minutes later

Prep365 sends the SMS and email. Prep365 Calling makes only the phone call. In Production, every automated call follows a Prep365 SMS + email by **2 minutes**. The same applies to students and parents.

| Time | Prep365 | Prep365 Calling |
|---|---|---|
| 10:00 | Detects a student or parent who needs attention (enabled conditions). Sends SMS + email. Then sends the call request (5.1) with the dispatch time and status. | Checks the request and answers at once. |
| 10:02 | — | Checks again: activity still pending, calling hours, opt-out, daily limit. Then calls. If the activity was completed, the call is cancelled. |
| after the call | Receives the call record (§1). | Saves the call. |

Prep365 Calling does **not** call on Day 1 by itself in Production. Day-1 calls come only from your requests.

### 5.1 Call request: Prep365 → Prep365 Calling

`POST {AI_CALLING_URL}/api/prep365/automation/requests` (service key)

```json
{
  "eventId": "p365-8812",
  "recipientType": "Student",
  "studentId": "509",
  "parentId": null,
  "parentPhone": null,
  "notification": {
    "sms": "sent",
    "email": "sent",
    "dispatchedAt": "2026-12-21T15:00:00Z",
    "smsError": null,
    "emailError": null
  }
}
```

- **`eventId`** is required and unique per follow-up event. The same `eventId` never produces a second call (safe to retry).
- **`recipientType`** is `Student` or `Parent`. For a parent, also send `parentId` or `parentPhone` (E.164).
- **`notification.sms` / `notification.email`:** `sent` (also `delivered`, `queued`, `accepted`), `failed`, or `skipped`.
- **`notification.dispatchedAt`:** when the SMS + email dispatch **started successfully**. We call at `dispatchedAt + 2 minutes`. If it is missing, we use the time we received the request.
  - The call is never placed earlier than that. An earlier `callAt` is moved to dispatch + 2 minutes.
- Flat fields also work: `smsStatus`, `emailStatus`, `notifiedAt`.
- **Older requests** without any `notification` information are still accepted. They are called on the next check (within 1 minute).

**Response:**

```json
{ "status": "accepted", "requestId": "…", "eventId": "p365-8812", "reason": "", "callAt": "2026-12-21T15:02:00.000Z" }
```

| `status` | Meaning |
|---|---|
| `accepted` | We call at `callAt` |
| `deferred` | Outside the recipient's calling hours. We call when the next window opens. Please don't send SMS or email at night: check calling hours before you dispatch (US 8 AM – 11 PM local, India 8 AM – 10 PM IST). |
| `rejected` | Not called; `reason` says why. Examples: no pending activity, opted out, not linked, a follow-up already in progress (Day 2–3 after our call). |
| `notify_failed` | SMS **and** email both failed, so the call is held and recorded. Send the **same `eventId`** again after a successful dispatch, and the call follows 2 minutes later. |
| `duplicate: true` | This `eventId` was already received. The stored status is returned. |

Later status of a request: `queued`, then `completed`, `no_answer`, `failed` or `cancelled` (for example, the activity was completed before the call).

**Notes:**
- If only one of SMS or email failed, the call still goes ahead and the failure is recorded.
- If a student has no phone, the call goes to a linked parent with the same request. Do not send a second SMS or email for it.

### 5.2 Follow-up notification request: Prep365 Calling → Prep365 (**new endpoint for Prep365 to build**)

After our first call, we run the follow-up timeline:
1. Day 4 progress recheck.
2. If there is no progress, a 2nd student call.
3. Then a parent call.

Before each of these calls, we ask Prep365 to send the SMS + email first.

`POST {PREP365_BASE_URL}/notify` (or `PREP365_NOTIFY_URL`), header `Authorization: Bearer <PREP365_API_KEY>`

```json
{
  "eventId": "ac:s:509:student_recheck:2026-12-24",
  "recipientType": "Student",
  "studentId": "509",
  "linkedStudentIds": ["509"],
  "parentPhone": null,
  "parentId": null,
  "reasonCodes": ["MISSED_DAILY_TOPICS"],
  "stage": "student_recheck",
  "followUp": true,
  "callDelaySeconds": 120,
  "callbackUrl": "{AI_CALLING_URL}/api/prep365/automation/requests"
}
```

Prep365 sends the SMS + email for that recipient once per `eventId`. A repeat of the same `eventId` is a retry: do not send again, just return the same status. Then do **one** of the following:

- **(A) Answer right away** with the dispatch result:

  ```json
  { "notification": { "sms": "sent", "email": "sent", "dispatchedAt": "2026-12-24T15:00:00Z" } }
  ```

- **(B) Answer `202 {}`**, then later `POST` the 5.1 request to `callbackUrl` with the **same `eventId`** and the `notification` block.

In both cases we call 2 minutes after `dispatchedAt`.

**If Prep365 does not confirm:**
- We ask again every 15 minutes with the same `eventId`.
- After 3 unconfirmed asks, that follow-up call is held and recorded. It is not placed without the SMS + email.
- If SMS and email both fail, the call is held (as in 5.1).

**Until `/notify` exists on the Prep365 side,** our follow-up calls stay on hold. We can switch the follow-up handshake off (`PREP365_FOLLOWUP_NOTIFY=off`, follow-ups are then called directly) if needed.
