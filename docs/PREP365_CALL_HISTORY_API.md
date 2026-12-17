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
| `stage`, `stageLabel` | `student_first` (1st call), `student_second` (call after a no-answer), `student_recheck` (call after the 2-day progress recheck) |
| `callingReason`, `reasons[]` | The categories the call covered, e.g. `MISSED_DAILY_TOPICS`, `MISSED_WEEKLY_TOPICS`, `CUSTOM_PREP_INCOMPLETE`, `CUSTOM_PREP_BEHIND_SCHEDULE` |
| `discussed[]` | Per student: `missedTopics[]`, `missedTopicCount`, `customPrep {planName, percentComplete, expectedPercentByNow, ...}` |
| `status` | `completed`, `no_answer` or `failed` |
| `outcome` | Display label: `Answered`, `No answer`, `Voicemail` or `Failed` |
| `answered`, `durationSeconds` | Whether the call was answered, and how long it lasted |
| `transcript` | The announcement Annie read (`Annie: …`). Empty when the call was not answered |
| `summary` | AI summary of the call |
| `keyPoints[]` | The pending items the reminder covered |
| `response` | `One-way announcement — no reply requested.` (the calls are one-way) |
| `nextFollowUpAt`, `followUpType` | Next scheduled action: `student_retry` (next-day call after a no-answer) or `progress_recheck` (2 days after an answered call) |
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

`{AI_CALLING_URL}/api/prep365/automation/calls/<callId>/recording`

- It returns `audio/mpeg`. The Prep365 **server** must fetch it with the service key.
- Proxy it to the student, or cache it. Never expose the key in the browser.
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
