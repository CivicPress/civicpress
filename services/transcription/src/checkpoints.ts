/**
 * Transcript checkpoints (resilience P1-C).
 *
 * Transcribing a meeting takes hours; writing the result back to the record
 * takes a second and can fail (a lock timeout, a full disk, a git error).
 * The worker saves the finished transcript here BEFORE the write-back, so a
 * failed write-back is retried from the saved JSON instead of running
 * whisper again. A checkpoint is only reused when its fingerprint (the A/V
 * file, the public ranges, the language) still matches: a manifest that
 * changes which parts are public must never get an old transcript.
 *
 * One JSON file per record, written to a temp file, fsynced and renamed, so
 * a crash mid-write leaves the previous checkpoint or none, never half a
 * file. The directory must NOT be one the temp sweeper empties.
 */

import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  TimeRange,
  TranscriptCheckpoint,
  TranscriptCheckpointStore,
} from './types.js';

/** Hash of the inputs a transcript was computed from. */
export function transcriptFingerprint(input: {
  avFile: string | undefined;
  publicRanges: TimeRange[] | null;
  language: string;
  engine: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.avFile ?? '',
        input.publicRanges,
        input.language,
        input.engine,
      ])
    )
    .digest('hex');
}

/** A file name that cannot leave the directory, unique per record id. */
function fileNameFor(recordId: string): string {
  const safe = recordId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  const hash = createHash('sha256').update(recordId).digest('hex').slice(0, 12);
  return `${safe}-${hash}.json`;
}

export class FileTranscriptCheckpointStore implements TranscriptCheckpointStore {
  constructor(private readonly dir: string) {}

  private pathFor(recordId: string): string {
    return join(this.dir, fileNameFor(recordId));
  }

  async load(recordId: string): Promise<TranscriptCheckpoint | null> {
    try {
      const raw = await readFile(this.pathFor(recordId), 'utf-8');
      const parsed = JSON.parse(raw) as TranscriptCheckpoint;
      if (
        typeof parsed?.fingerprint !== 'string' ||
        !parsed.transcript ||
        !Array.isArray(parsed.transcript.segments)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null; // none, or unreadable: recompute
    }
  }

  async save(
    recordId: string,
    checkpoint: TranscriptCheckpoint
  ): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.pathFor(recordId);
    const temp = `${target}.${process.pid}.tmp`;
    const handle = await open(temp, 'w');
    try {
      await handle.writeFile(JSON.stringify(checkpoint));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async clear(recordId: string): Promise<void> {
    await rm(this.pathFor(recordId), { force: true }).catch(() => {});
  }
}
