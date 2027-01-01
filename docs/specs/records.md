---
version: '1.0.0'
status: stable
created: '2025-01-15'
updated: '2025-01-15'
---

# CivicPress Spec: `records.md`

## Name

Core Record Management System

## Purpose

Manage civic records (bylaws, policies, resolutions, sessions, geography) with
full lifecycle support, version control, and validation.

## Scope & Responsibilities

Responsibilities:

- Record CRUD operations (create, read, update, delete)
- Record lifecycle management (draft → proposed → approved → published →
 archived)
- Status transition controls with workflow validation
- Directory-based organization (`data/records/<type>/<year>/...`)
- Markdown format with YAML frontmatter
- Record validation and schema checking
- Search and discovery
- File attachments support

Out of Scope:

- Record content editing (handled by UI)
- Complex workflow automation (handled by workflows spec)

## Inputs & Outputs

| Input | Description |
| ---------------- | -------------------------------------- |
| Record data | Markdown content with YAML frontmatter |
| Record metadata | Type, status, author, dates, etc. |
| File attachments | Linked files with categorization |

| Output | Description |
| ------------------ | ------------------------------------------- |
| Record files | Markdown files in `data/records/` structure |
| Record metadata | Structured record information |
| Validation results | Schema and content validation |

## File/Folder Location

```
data/records/
├── bylaw/
│ └── 2024/
│ └── bylaw-example.md
├── policy/
│ └── 2024/
│ └── policy-example.md
├── session/
│ └── 2024/
│ └── session-example.md
└── geography/
 └── geography-example.md
```

## Record Format

Records use Markdown with YAML frontmatter:

```yaml
---
title: "Example Bylaw"
type: bylaw
status: approved
author: "John Doe"
version: "1.0.0"
created: "2024-01-15T10:00:00Z"
updated: "2024-01-20T14:30:00Z"
---

# Example Bylaw

Content here...
```

## Record Lifecycle

Status transitions:

- `draft` → `proposed` → `under_review` → `approved` → `published` → `archived`
- Transitions validated by workflow rules
- Status change history tracked

## Server-owned fields

Some frontmatter is written onto the **record** by the server, not by the
editor, and can land while a clerk already has a draft open:

| Field                   | Written by                                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capture`               | BroadcastBox — upload finalize (`av_file`, `redaction_status`), the device manifest (timing, `segments`, `gaps`), the redaction worker (`public_file`, latch, attempts) |
| `transcript_status`     | Transcription service (the transcript's trust label)                                                                                                            |
| `media.transcript`      | Transcription service (path of the WebVTT artifact)                                                                                                             |
| `media.transcript_data` | Transcription service (the structured transcript)                                                                                                               |
| `document_number`       | Core, at first publish (legal register number)                                                                                                                  |
| `topics`                | Transcription service, seeded as draft structured minutes; clerk-owned                                                                                          |
| `minutes_status`        | Transcription service, seeded as `draft`; clerk-owned (`under_review`, `adopted`)                                                                               |

When a draft is published:

- `capture`, `transcript_status`, `media.transcript` and `media.transcript_data`
  are **never taken from the draft** — not over an existing record, and not on a
  first publish. Where the record holds them, the record's value is kept; where
  it does not, they stay absent. A draft keeps no copy of what it was created
  from, so it cannot tell a deliberate change from a stale one; no editor
  surface edits them; and the workers trust them (the redaction worker
  publishes whatever `capture.av_file` names). They change only through their
  own server paths, such as the redaction override.
- `document_number` keeps the record's value once the record has one. A first
  publish may supply its own (validated by document numbering).
- `topics` and `minutes_status` are seeded by the server but owned by the clerk.
  A draft that **holds** the key wins, including an empty list or `null` (a
  deliberate clear); a draft that does **not** hold it — taken before
  transcription finished, or saved by an editor that never loaded it — keeps the
  record's value. A first publish may carry them. To clear the draft minutes, a
  client must send `topics: []` (or `null`); omitting the key keeps them.
- The draft's other fields replace the record's as before, including other keys
  under `media` (`livestream`, `minutes`, …).

Attachments follow the draft, except an attachment the server added that a
server-owned field still points at: today the public 'Recording' entry whose id
is `capture.public_file`. It is kept even when the draft's list lacks it
(de-duplicated by id). Any other attachment the clerk removed in the editor
stays removed, and an empty list removes them all. A draft that holds no
attachment list at all keeps the record's. An attachment the server took off the
record (a withdrawn or replaced public recording, listed in
`capture.detached_files`) is dropped from the draft's list.

The publish reads and writes the record under the same `capture:<id>` lock as
`RecordManager.mergeCapture`, and re-reads the row before it writes the record
file, so a server write that lands during the publish is neither overwritten nor
missing from the file.

A direct update of a record from user input — `PUT /api/v1/records/:id`, and the
status change `POST /api/v1/records/:id/status` — goes through
`RecordManager.updateRecordFromUserInput`, which applies the same rules to a
**partial** update:

- `metadata` merges shallowly into the record's, as before. The result keeps the
  record's `capture`, `transcript_status` and `media.transcript*` (or keeps them
  absent), and an assigned `document_number`; a request may set
  `document_number` only while the record has none. `topics` and
  `minutes_status` follow the request when it sends the key. Other keys under
  `media` follow the request, as the shallow merge always did. Only the keys the
  request sends are written: every other key keeps its current stored value, so
  a write by an unlocked internal writer (the transcription write-back) that
  lands while the update runs is not reverted. A request that sends `media` is
  the exception for `media.transcript*`: those come back from the record as it
  was read.
- `attachedFiles`, when sent, replaces the list, except that the attachment
  `capture.public_file` names is re-appended. Not sending `metadata` or
  `attachedFiles` leaves them untouched.
- Values the request tried to set at a server-owned path are dropped
  **silently**: the response is `200` with the stored record, which carries the
  record's values. No role, admin included, changes these fields through this
  route; they change only through their own server paths (for `capture`, the
  `storage:manage` redaction override).
- The update reads the record and writes it under the `capture:<id>` lock. A
  lock still held after the acquire budget (about 15 s) answers
  `409 SAGA_LOCK_ERROR`; the request can be retried. The status change sends
  only its own keys (`statusChangedBy`, `statusChangedAt`,
  `statusChangeComment`, `previousStatus`).

The guard is the API's. Internal writers — `mergeCapture`, the transcription
write-back, the recordings backfill, indexing file-sync — call
`RecordManager.updateRecord` directly and are not guarded. The filesystem is the
operator trust boundary: editing a record file (`civic edit`, then a re-index)
or `civic status` can still set any of these fields.

The list lives in one place, `core/src/records/server-owned-fields.ts`; a new
server-side writer adds its paths there.

Known limitation: a draft that holds `topics` or `minutes_status` wins even when
it is an older copy — for example a draft saved after transcription, published
after someone changed the minutes on the record. Telling a deliberate edit from
a stale copy would need a snapshot of the record on the draft row.

## Record Types

Supported record types:

- `bylaw` - Municipal bylaws
- `ordinance` - City ordinances
- `policy` - Administrative policies
- `proclamation` - Official proclamations
- `resolution` - Council resolutions
- `session` - Meeting sessions and minutes
- `geography` - Geographic boundaries and zones

## API Endpoints

- `GET /api/v1/records` - List records with filtering
- `GET /api/v1/records/summary` - Aggregate counts by type/status
- `GET /api/v1/records/:id` - Get specific record
- `POST /api/v1/records` - Create new record
- `PUT /api/v1/records/:id` - Update record
- `DELETE /api/v1/records/:id` - Delete record
- `POST /api/v1/records/:id/status` - Change record status
- `GET|POST|DELETE /api/v1/records/:id/lock` - Edit lock (see below)

## Edit locks

An edit lock tells other editors that someone has a record open. It is
**advisory**: the server refuses no save because of it (a `PUT /records/:id` or
`PUT /records/:id/draft` from someone who does not hold the lock still
succeeds). Lost updates are prevented by the draft-version check (`409
DRAFT_CONFLICT`), not by the lock.

- `POST /:id/lock` takes the lock for 30 minutes, or renews it when the caller
  already holds it. It answers `{ locked, recordId, heldByMe: true, lockedBy,
  lockedByName, lockedAt, expiresAt }`. While another user holds a live lock
  it answers `409 RECORD_LOCKED` with `error.details` = `{ lockedBy,
  lockedByName, lockedAt, expiresAt, heldByMe: false }`.
- `GET /:id/lock` answers `{ locked, heldByMe, lockedBy, lockedByName, lockedAt,
  expiresAt }`. An expired lock reads as not locked.
- `DELETE /:id/lock` releases the caller's own lock (a no-op otherwise).

`lockedBy` is the holder key the lock row stores: the user id as a string, or
the username for a user without an id (`lockHolderKey` in
`modules/api/src/services/records-service/locks.ts`; older rows may hold a
username). `heldByMe` compares the caller against it with the same key.
`lockedByName` is the holder's display name, else username, and is never an
email address; it is `null` when the user cannot be found.

The editor takes the lock once the record has loaded, renews it every 30
seconds, releases it when the editor closes (after any lock request still in
flight; an editor closed before the record loaded takes none), and — while
someone else holds it —
looks again every 30 seconds and takes it once it is free. Only a lock held by
**someone else** disables the editor, Save and autosave and shows a "Record
locked by …" notice naming the holder; a person's own lock never does. In
collaborative mode no lock is taken (Yjs merges collaborators' edits). A tab
closed without unmounting the editor leaves its lock until it expires.

## Related Specs

- [Templates](specs/templates.md) - Template system for record creation
- [Validation](specs/records-validation.md) - Record validation rules
- [Workflows](specs/workflows.md) - Status transition workflows
- [File Attachments](docs/file-attachment-system.md) - File attachment system

---

## History

- Created: 2025-01-15 - Documented existing record system implementation
