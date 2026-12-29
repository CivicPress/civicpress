import { findRecordFileSync } from '@civicpress/core';
import { HttpError } from '../../utils/http-error.js';
import { resolveInsideRecordsRoot } from '../../utils/record-path-guard.js';
import * as fs from 'fs';
import * as path from 'path';
import type { AuthUser, CivicPress } from '@civicpress/core';
import { canSeeStatus } from '../../services/records-service/visibility.js';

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
  if (await canSeeStatus(user, row?.status)) return;
  throw new HttpError(
    404,
    `Record not found: ${recordRef}`,
    'RECORD_NOT_FOUND'
  );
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
