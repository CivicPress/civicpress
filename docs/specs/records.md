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
| `capture`               | BroadcastBox — upload finalize (`av_file`, `redaction_status`), the device manifest (timing, `segments`), the redaction worker (`public_file`, latch, attempts) |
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
attachment list at all keeps the record's.

The publish reads and writes the record under the same `capture:<id>` lock as
`RecordManager.mergeCapture`, and re-reads the row before it writes the record
file, so a server write that lands during the publish is neither overwritten nor
missing from the file.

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

## Related Specs

- [Templates](specs/templates.md) - Template system for record creation
- [Validation](specs/records-validation.md) - Record validation rules
- [Workflows](specs/workflows.md) - Status transition workflows
- [File Attachments](docs/file-attachment-system.md) - File attachment system

---

## History

- Created: 2025-01-15 - Documented existing record system implementation
