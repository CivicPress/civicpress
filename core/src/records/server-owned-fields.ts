/**
 * Server-owned record fields: what services write onto a RECORD row that an
 * editor's draft must never take away, nor set.
 *
 * Workers write onto the record (not the draft) while a clerk may already be
 * editing it: BroadcastBox's upload finalize, device manifest and redaction
 * worker merge `metadata.capture`; the redaction worker appends the public
 * 'Recording' attachment; the transcription service writes `transcript_status`
 * and `media.transcript*` (and seeds the draft minutes, `topics` and
 * `minutes_status`); publishing assigns `document_number`. The draft
 * the clerk publishes was taken before those writes, or loaded only the
 * fields the editor shows — publishing it replaced the record's metadata and
 * attachments wholesale and so removed the video and the transcript.
 *
 * Rules, applied when a draft is published (PublishDraftSaga, MoveToRecords):
 *
 * - SERVER_OWNED_METADATA_PATHS are written only by the server. The draft's
 *   value at such a path is ALWAYS dropped — over an existing record and on a
 *   first publish alike — and the record's value, where the record holds one,
 *   is kept. A draft cannot tell a deliberate change from a stale copy
 *   (drafts keep no snapshot of what they were created from), no editor
 *   surface edits these paths, and the workers trust them: the redaction
 *   worker publishes whatever `capture.av_file` names, so a draft able to set
 *   `capture` could make another session's unredacted original public. They
 *   change only through their own server paths (mergeCapture, the redaction
 *   override, the transcription write-back), which write the record directly.
 * - RECORD_KEPT_METADATA_PATHS are kept from the record once it holds them,
 *   but a draft may supply them while the record has none: a first publish
 *   may carry its own `document_number` (validated by document numbering).
 * - RECORD_SEEDED_METADATA_PATHS are seeded on the record by a worker but
 *   owned by the clerk: a draft that HOLDS the key wins — including `[]` or
 *   `null`, a deliberate clear — and a draft that lacks it (taken before the
 *   worker wrote, or saved by an editor that never loaded it) keeps the
 *   record's value. A first publish may carry them. Clearing one therefore
 *   means sending an explicit empty value, never omitting the key.
 * - An attachment whose id a SERVER_OWNED_ATTACHMENT_REFERENCES path names
 *   (on the kept metadata) is kept even when the draft's list lacks it, so a
 *   draft cannot detach the public recording that `capture.public_file`
 *   still points at. Every other attachment follows the draft: one the clerk
 *   removed stays removed, and an empty list removes them all. A draft with
 *   NO list (never set) keeps the record's.
 * - An attachment the server took off the record (DETACHED_ATTACHMENTS_PATH)
 *   is dropped from the draft's list: a draft taken before that still names it.
 *
 * The same rules guard a direct update of a record from user input
 * (PUT /api/v1/records/:id → RecordManager.updateRecordFromUserInput), which
 * is a PARTIAL update: guardServerOwnedFieldsOnUpdate applies them to the
 * metadata the update would store (the record's, shallow-merged with the
 * request's) and leaves a field the request does not send untouched. The
 * response is the stored record — values the request tried to set at a
 * server-owned path are dropped silently, as on publish.
 *
 * Internal writers (mergeCapture, the transcription write-back, the
 * recordings backfill, indexing file-sync) call RecordManager.updateRecord
 * directly and are NOT guarded: they are the paths that own these fields.
 * The filesystem (`civic edit`, a re-index) is the operator trust boundary.
 *
 * Writers of these fields, the publish and a guarded update serialize on
 * serverOwnedFieldsLockKey(recordId).
 *
 * Paths are dot-separated keys into the metadata object. Add a writer's keys
 * here — one list — rather than special-casing them in a publish path.
 * Documented in docs/specs/records.md ("Server-owned fields").
 */

/** Metadata paths only the server writes; a draft can never set them. */
export const SERVER_OWNED_METADATA_PATHS: readonly string[] = [
  // BroadcastBox capture block: raw recording, redaction latch, public file.
  'capture',
  // Transcription service: trust label + transcript artifact and data.
  'transcript_status',
  'media.transcript',
  'media.transcript_data',
];

/**
 * Metadata paths the record keeps once assigned; a draft may supply them only
 * while the record holds none.
 */
export const RECORD_KEPT_METADATA_PATHS: readonly string[] = [
  // Legal register number, assigned (or validated) at first publish.
  'document_number',
];

/**
 * Metadata paths a server worker seeds on the record but the clerk owns: a
 * draft that holds the key wins (incl. [] / null); a draft without it keeps
 * the record's.
 */
export const RECORD_SEEDED_METADATA_PATHS: readonly string[] = [
  // Transcription service: draft structured minutes, for clerk review.
  'topics',
  'minutes_status',
];

/** Metadata paths whose value is the id of an attachment the server added. */
export const SERVER_OWNED_ATTACHMENT_REFERENCES: readonly string[] = [
  // The redaction worker's public 'Recording' attachment.
  'capture.public_file',
];

/** Ids of the attachments the server took off the record (mergeCapture). */
const DETACHED_ATTACHMENTS_PATH = 'capture.detached_files';

/**
 * The resource lock that serializes writers of a record's server-owned
 * fields (RecordManager.mergeCapture) with a draft published over it.
 */
export function serverOwnedFieldsLockKey(recordId: string): string {
  return `capture:${recordId}`;
}

type Obj = Record<string, unknown>;
type Attachment = { id?: unknown } & Obj;

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function getPath(obj: Obj, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (!isObj(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Set `path` in `obj`, copying each parent so no input object is mutated. */
function setPath(obj: Obj, path: string, value: unknown): Obj {
  const [head, ...rest] = path.split('.');
  const out: Obj = { ...obj };
  out[head] =
    rest.length === 0
      ? value
      : setPath(
          isObj(obj[head]) ? (obj[head] as Obj) : {},
          rest.join('.'),
          value
        );
  return out;
}

/**
 * Remove `path` from `obj` without mutating it. A parent object this leaves
 * empty is removed too (no `media: {}` left behind).
 */
function deletePath(obj: Obj, path: string): Obj {
  const [head, ...rest] = path.split('.');
  if (!(head in obj)) return obj;
  const out: Obj = { ...obj };
  if (rest.length === 0) {
    delete out[head];
    return out;
  }
  if (!isObj(obj[head])) return obj;
  const child = deletePath(obj[head] as Obj, rest.join('.'));
  if (Object.keys(child).length === 0) delete out[head];
  else out[head] = child;
  return out;
}

/** A JSON column (string) or an already-parsed value, as an object/array. */
function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/**
 * `metadata` without any SERVER_OWNED_METADATA_PATHS entry: what a draft may
 * contribute. Used as is when a draft is published as a NEW record.
 */
export function stripServerOwnedFields(metadata: Obj): Obj {
  let out: Obj = { ...metadata };
  for (const path of SERVER_OWNED_METADATA_PATHS) {
    out = deletePath(out, path);
  }
  return out;
}

/**
 * The metadata and attachments to store when `incoming` (a draft) is
 * published over `existing` (the record row). `existing` fields may be JSON
 * strings (a raw DB row) or parsed values. `incoming.attachedFiles` undefined
 * means the draft holds no list: the record's list is kept.
 */
export function keepServerOwnedFields(
  existing: { metadata?: unknown; attachedFiles?: unknown },
  incoming: { metadata: Obj; attachedFiles?: Attachment[] }
): { metadata: Obj; attachedFiles?: Attachment[] } {
  const recordMeta = parse(existing.metadata);
  const recordFiles = parse(existing.attachedFiles);

  let metadata: Obj = stripServerOwnedFields(incoming.metadata);
  if (isObj(recordMeta)) {
    for (const path of [
      ...SERVER_OWNED_METADATA_PATHS,
      ...RECORD_KEPT_METADATA_PATHS,
    ]) {
      const value = getPath(recordMeta, path);
      if (value !== undefined) metadata = setPath(metadata, path, value);
    }
    for (const path of RECORD_SEEDED_METADATA_PATHS) {
      // The draft holds it (JSON has no `undefined`; null counts): it wins.
      if (getPath(incoming.metadata, path) !== undefined) continue;
      const value = getPath(recordMeta, path);
      if (value !== undefined) metadata = setPath(metadata, path, value);
    }
  }

  let attachedFiles = incoming.attachedFiles;
  if (!Array.isArray(attachedFiles)) {
    // No list in the draft (never set, not emptied): keep the record's, so
    // the row and the record file agree.
    attachedFiles = Array.isArray(recordFiles)
      ? (recordFiles as Attachment[])
      : undefined;
  } else if (Array.isArray(recordFiles)) {
    const referenced = new Set(
      SERVER_OWNED_ATTACHMENT_REFERENCES.map((p) =>
        getPath(metadata, p)
      ).filter((id): id is string => typeof id === 'string' && id !== '')
    );
    const present = new Set(attachedFiles.map((f) => f?.id));
    const kept = (recordFiles as Attachment[]).filter(
      (f) =>
        isObj(f) &&
        typeof f.id === 'string' &&
        referenced.has(f.id) &&
        !present.has(f.id)
    );
    // De-duplicated by id: one entry per referenced file.
    const seen = new Set<unknown>();
    const unique = kept.filter((f) => !seen.has(f.id) && seen.add(f.id));
    if (unique.length > 0) attachedFiles = [...attachedFiles, ...unique];
  }

  const detached = getPath(metadata, DETACHED_ATTACHMENTS_PATH);
  if (Array.isArray(detached) && Array.isArray(incoming.attachedFiles)) {
    attachedFiles = attachedFiles?.filter((f) => !detached.includes(f?.id));
  }

  return { metadata, attachedFiles };
}

/**
 * The `metadata` and `attachedFiles` to send to RecordManager.updateRecord
 * for a PARTIAL update from user input (PUT /records/:id) over `existing`
 * (the record as updateRecord will merge against). updateRecord shallow-
 * merges metadata and replaces attachedFiles wholesale, so:
 *
 * - `incoming.metadata` undefined stays undefined (keep every key). Else the
 *   rules are applied to the merged metadata (`{...record, ...incoming}`)
 *   and ONLY the top-level keys the request sent are returned, so the
 *   shallow merge leaves every other key at its CURRENT stored value — not
 *   at the value `existing` held, which a writer that landed since (e.g. the
 *   transcription write-back) may have changed. A sent key whose whole value
 *   the record keeps (`capture`, `transcript_status`, an assigned
 *   `document_number`) or that the rules strip is dropped for the same
 *   reason. A sent parent of a server-owned path (`media`) is returned with
 *   the record's server-owned values restored in it, so the merge cannot
 *   lose `media.transcript`.
 * - `incoming.attachedFiles` undefined stays undefined (keep the list). Else
 *   it is the request's list plus any attachment the kept metadata's
 *   SERVER_OWNED_ATTACHMENT_REFERENCES name (the public recording).
 */
export function guardServerOwnedFieldsOnUpdate(
  existing: { metadata?: unknown; attachedFiles?: unknown },
  incoming: { metadata?: Obj; attachedFiles?: Attachment[] }
): { metadata?: Obj; attachedFiles?: Attachment[] } {
  const recordMeta = parse(existing.metadata);
  const baseMeta: Obj = isObj(recordMeta) ? recordMeta : {};

  let merged: Obj | undefined;
  let metadata: Obj | undefined;
  if (isObj(incoming.metadata)) {
    merged = keepServerOwnedFields(existing, {
      metadata: { ...baseMeta, ...incoming.metadata },
      attachedFiles: [],
    }).metadata;
    // Top-level keys whose whole value is the record's while it holds one.
    const recordOwned = new Set(
      [...SERVER_OWNED_METADATA_PATHS, ...RECORD_KEPT_METADATA_PATHS].filter(
        (p) => !p.includes('.') && baseMeta[p] !== undefined
      )
    );
    metadata = {};
    for (const key of Object.keys(incoming.metadata)) {
      if (recordOwned.has(key) || !(key in merged)) continue;
      metadata[key] = merged[key];
    }
  }

  let attachedFiles: Attachment[] | undefined;
  if (Array.isArray(incoming.attachedFiles)) {
    attachedFiles = keepServerOwnedFields(existing, {
      metadata: merged ?? baseMeta,
      attachedFiles: incoming.attachedFiles,
    }).attachedFiles;
  }

  return { metadata, attachedFiles };
}
