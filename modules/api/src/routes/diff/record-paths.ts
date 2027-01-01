import { findRecordFileSync } from '@civicpress/core';
import { parseDocument } from 'yaml';
import { HttpError } from '../../utils/http-error.js';
import { resolveInsideRecordsRoot } from '../../utils/record-path-guard.js';
import * as fs from 'fs';
import * as path from 'path';
import type { AuthUser, CivicPress } from '@civicpress/core';
import {
  canSeeStatus,
  canSeeUnpublished,
} from '../../services/records-service/visibility.js';

export function resolveRecordPath(
  dataDir: string,
  recordRef: string,
  type?: string
): string | null {
  const normalizedInput = recordRef.replace(/\.md$/, '');
  let recordRelativePath: string | null = null;

  if (recordRef.includes('/')) {
    const candidate = recordRef.endsWith('.md') ? recordRef : `${recordRef}.md`;
    const relativeCandidate = candidate.startsWith('records/')
      ? candidate
      : `records/${candidate}`.replace(/\\/g, '/');
    const candidateSegments = relativeCandidate
      .replace(/^records\//, '')
      .split('/');
    // FA-API-005: the caller-supplied path must stay inside data/records.
    const fullCandidate = resolveInsideRecordsRoot(dataDir, candidateSegments);
    if (fullCandidate && fs.existsSync(fullCandidate)) {
      recordRelativePath = relativeCandidate;
    }
  }

  if (!recordRelativePath) {
    const id = normalizedInput.split('/').pop() ?? normalizedInput;
    recordRelativePath = findRecordFileSync(dataDir, id, {
      type,
    });
  }

  return recordRelativePath;
}

export function requireRecordPath(
  dataDir: string,
  recordRef: string,
  type?: string
): string {
  const resolved = resolveRecordPath(dataDir, recordRef, type);
  if (resolved) {
    return resolved;
  }

  // No `availableRecords` in the body. It listed every record file on disk,
  // in every status, to any caller with records:view — a self-registered
  // account included — which was the published-only gate defeated by a 404.
  throw new HttpError(
    404,
    `Record not found: ${recordRef}`,
    'RECORD_NOT_FOUND'
  );
}

/**
 * The record routes' status gate, for git history. The diff routes need only
 * `records:view`, which the `public` role (any self-registration) holds, and
 * they return every version of the record file — frontmatter included: the
 * attached files, `media.transcript`, `capture.av_file`, the transcript text.
 * A record that is not public is answered 404 here exactly as GET /records/:id
 * answers it, unless the caller holds `records:view_unpublished`.
 *
 * The status comes from the records index (the source the record routes use);
 * a record file the index does not know is treated as not public.
 */
export async function requireVisibleRecord(
  civicPress: CivicPress,
  user: AuthUser | undefined,
  recordPath: string,
  recordRef: string
): Promise<void> {
  const id = path.posix.basename(recordPath.replace(/\\/g, '/'), '.md');
  const row = await civicPress.getDatabaseService().getRecord(id);
  if (await canSeeStatus(user, row?.status, row?.workflow_state)) return;
  throw new HttpError(
    404,
    `Record not found: ${recordRef}`,
    'RECORD_NOT_FOUND'
  );
}

/**
 * Frontmatter that services write about a recording: where it is, what was
 * closed, and text made from it. The current record says what of it is public
 * now; an earlier version may hold what has been taken offline since.
 */
const RECORDING_FIELDS = [
  ['capture'],
  ['transcript_status'],
  ['media', 'transcript'],
  ['media', 'transcript_data'],
  ['topics'],
  ['minutes_status'],
];

/**
 * A version of a record file as a caller without `records:view_unpublished`
 * may read it: without RECORDING_FIELDS. Frontmatter that cannot be read is
 * left out as a whole.
 */
export function withoutRecordingFields(content: string): string {
  if (!/^\uFEFF?---/.test(content)) return content;
  const parts =
    /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!parts) return '';
  const body = content.slice(parts[0].length);
  try {
    const doc = parseDocument(parts[1]);
    if (doc.errors.length > 0) return body;
    let changed = false;
    for (const field of RECORDING_FIELDS) {
      for (const at of [field, ['metadata', ...field]]) {
        if (doc.hasIn(at)) changed = doc.deleteIn(at) || changed;
      }
    }
    if (!changed) return content;
    return `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n${body}`;
  } catch {
    return body;
  }
}

/** What this caller may read of a version of a record file. */
export async function versionReader(
  user: AuthUser | undefined
): Promise<(content: string | null) => string | null> {
  if (await canSeeUnpublished(user)) return (content) => content;
  return (content) => (content ? withoutRecordingFields(content) : content);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseRecordMetadata(content: string): Record<string, any> {
  const metadataMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
  if (!metadataMatch) {
    return {};
  }

  const metadataLines = metadataMatch[1].split('\n');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const metadata: Record<string, any> = {};

  for (const line of metadataLines) {
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const key = line.substring(0, colonIndex).trim();
      const value = line.substring(colonIndex + 1).trim();
      metadata[key] = value;
    }
  }

  return metadata;
}
