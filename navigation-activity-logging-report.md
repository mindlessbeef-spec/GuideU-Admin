# GuideU navigation activity logging report

## Goal and current admin integration

The admin website already listens to the Firestore `navigationSummaries`
collection and renders one row per navigation transaction. The listener sorts
records by `startedAt`; the table displays the transaction ID, user, service,
visited offices and per-office time, start and completion times, total duration,
and status.

The app should write to this exact collection and use the field names below.
The admin currently reads all documents in the collection, so its Firestore
rules must grant read access to the authorized admin account.

## Recommended record shape

Create one Firestore document for each user-initiated service journey:

`navigationSummaries/{transactionId}`

```json
{
  "schemaVersion": 1,
  "userId": "firebase-auth-uid",
  "userName": "Optional display-name snapshot",
  "serviceId": "SVC-001",
  "serviceName": "Admission Application",
  "status": "In Progress",
  "startedAt": "Firestore Timestamp",
  "completedAt": null,
  "durationSeconds": null,
  "createdAt": "Firestore server timestamp",
  "updatedAt": "Firestore server timestamp",
  "officesVisited": [
    {
      "stepId": "ST-1",
      "sequence": 1,
      "officeId": "OFF-1",
      "officeName": "Admission Office",
      "arrivedAt": "Firestore Timestamp",
      "departedAt": null,
      "durationSeconds": null,
      "status": "In Progress"
    }
  ]
}
```

`startedAt`, `arrivedAt`, `departedAt`, and `completedAt` should be Firestore
timestamps, not formatted date strings. The admin converts Firestore timestamps
for display. `createdAt` and `updatedAt` are server timestamps useful for
tracking when Firestore received a write. Keep event times and server write
times separate: event times describe when the app observed an action, while
server timestamps help identify delayed submissions or a device clock that is
incorrect.

### Required for the current admin table

| Field | Purpose |
| --- | --- |
| `userId` | Firebase Authentication UID; used to associate and filter records |
| `serviceName` | Service shown in the table |
| `startedAt` | Transaction start and sort order |
| `status` | Use `Pending`, `In Progress`, or `Completed` for the existing filters |
| `officesVisited` | Array of office visit records |
| `officesVisited[].officeId` | Stable office identifier |
| `officesVisited[].officeName` | Office label shown to the admin |
| `officesVisited[].arrivedAt` | Arrival time shown next to the office |
| `officesVisited[].durationSeconds` | Time spent at the office, in seconds |

`completedAt` and `durationSeconds` at the transaction level can be null until
the journey is complete. `userName` is optional: the admin can look up the UID
from Firebase Authentication. If included, treat it as a display snapshot, not
an identity or authorization field.

The additional fields in the recommended shape (`schemaVersion`, `serviceId`,
`stepId`, `sequence`, `departedAt`, per-office `status`, and server timestamps)
help preserve history and support future reporting. The current admin ignores
these fields, so they can be added without changing its renderer.

## When the app should write

1. **Start:** After the signed-in user starts a service journey, create a
   document with the user's `auth.currentUser.uid`, service ID/name, start
   timestamp, `Pending` or `In Progress` status, and an empty
   `officesVisited` array. Retain the generated document ID for subsequent
   updates.
2. **Office arrival:** When the app records an arrival, append a visit with the
   workflow step and office IDs/names, sequence, and arrival timestamp. Set the
   visit status to `In Progress`.
3. **Office departure / next step:** Record departure time and calculate
   `durationSeconds` as the non-negative difference between departure and
   arrival. Mark the visit `Completed`. If the app has not observed departure,
   keep duration null rather than inventing a value.
4. **Journey completion:** Set transaction status to `Completed`, save
   `completedAt`, and calculate transaction `durationSeconds` from its start
   and completion times. If the user abandons the journey, use a clearly
   defined status such as `Cancelled` and update the admin's status options if
   cancelled journeys need to be filterable.
5. **Every write:** Update `updatedAt` with a server timestamp. Surface write
   errors to the user or retry safely; do not silently show an activity as
   saved when Firestore rejected it.

Use the same document throughout a journey rather than creating a separate
summary for every office. The current admin expects a single transaction row
with an `officesVisited` array.

## Write safety and reliability

- Require Firebase Authentication and set `userId` from the signed-in user's
  UID. Never accept a UID supplied by a form or let a user write a record for
  another UID.
- Generate the transaction document ID once at journey start, then reuse it for
  retries and later updates. This prevents network retries from creating
  duplicate journey records.
- When updating the office array, avoid a read/modify/write race. Use a Firestore
  transaction or otherwise serialize updates for a journey. If visits can grow
  large or need independent querying, use a `visits` subcollection and maintain
  the summary fields on the parent; the current admin would then need a matching
  reader change.
- Client timestamps can be inaccurate or manipulated. For ordinary activity
  reporting, client event timestamps plus server `createdAt`/`updatedAt` may be
  sufficient. If logs are audit-sensitive, send state transitions through a
  trusted callable Cloud Function that verifies the authenticated UID and
  allowed status changes before writing with the Admin SDK.
- Add and deploy Firestore rules that restrict user writes to that user's
  records and admin reads to the authorized administrator (prefer a custom
  admin claim or a server-verified allowlist). Do not rely on hiding admin
  screens or checking a UID only in browser code. The current repository's
  `firebase.json` does not configure Firestore rules, so rules deployment is a
  separate required setup step.
- Do not store route geometry, continuous GPS history, or precise device
  coordinates in these activity records unless a separately approved product
  requirement needs them. The existing routing Worker documentation says it
  does not store or log coordinates.
- Limit access and retention to the operational reporting need. Prefer UID and
  the minimum display information over copying email or other personal data
  into every log.

## Current admin compatibility notes

- Collection: `navigationSummaries`.
- The website subscribes to the collection in real time; no separate admin
  polling endpoint is needed for this format.
- It accepts Firestore timestamps and normalizes `startedAt`, `completedAt`,
  each visit's `arrivedAt`, and numeric durations.
- For office visits, it also accepts the aliases `name`, `visitedAt`, and
  `startedAt`, but the app should use the canonical names in this report.
- `status` values `Pending`, `In Progress`, and `Completed` match the available
  admin filters. Keep casing and spelling consistent.
- The displayed user name falls back to Firebase Authentication data by UID;
  storing `userName` is optional.

## Implementation checklist

- [ ] Confirm the app initializes Firebase for project `guideu-43064` and has a
      signed-in user before recording activity.
- [ ] Create a summary document at journey start and retain its ID.
- [ ] Record office arrivals and departures with timestamps and durations.
- [ ] Finalize the summary when the journey completes or is cancelled.
- [ ] Add Firestore rules for owner writes and admin reads, then deploy them.
- [ ] Test a complete journey and confirm it appears in the admin's Navigation
      Activity Logs with the correct user, service, visits, times, duration,
      and status.
