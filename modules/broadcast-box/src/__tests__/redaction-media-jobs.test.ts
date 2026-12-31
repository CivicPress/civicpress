/**
 * Redaction + transcription on the durable media-job queue (resilience P1-C),
 * fault injection in-process: a real SQLite queue in os.tmpdir(), fake
 * records/storage/media, a fake clock and a fake statfs.
 *
 * Plan P1-C tests covered here:
 *  - redaction and transcription together → they serialise and both complete
 *  - ENOSPC during redaction → attempts stay at 0, recovers when space is freed
 *  - the 95 % heavy watermark → waits without an attempt, recovers
 *  - write-back fails → the file is kept until it is known to be an orphan
 *    (a partial core commit can leave the record pointing at it), one copy
 *  - crash between publish and write-back → the orphan is removed next run
 *  - stop mid-encode → ffmpeg killed, the job resumes with no attempt used
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '@civicpress/core';
import {
  TranscriptionWorker,
  type RecordsGateway,
  type SessionForTranscription,
  type TranscriptionEngine,
} from '@civicpress/transcription';
import { RedactionWorker } from '../services/redaction-worker.js';
import { MediaJobQueue } from '../services/media-jobs.js';
import type {
  MediaProcessor,
  MediaProbe,
} from '../services/redaction-ffmpeg.js';
import { applyMigration008, fakeStatfs } from './helpers/media-jobs-fixture.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;
const PROBE: MediaProbe = { durationS: 60, hasAudio: true, hasVideo: true };
const SEGMENTS = [
  { start: 0, end: 20, visibility: 'public' },
  { start: 20, end: 40, visibility: 'in_camera' },
  { start: 40, end: 60, visibility: 'public' },
];

function fakeMedia(overrides: Partial<MediaProcessor> = {}): MediaProcessor {
  return {
    available: vi.fn(async () => true),
    probe: vi.fn(async () => PROBE),
    copy: vi.fn(async (_i: string, out: string) => fs.writeFile(out, 'copied')),
    blank: vi.fn(async (_i: string, out: string) =>
      fs.writeFile(out, 'blanked')
    ),
    frameMaxLuma: vi.fn(async () => 16),
    meanVolumeDb: vi.fn(async () => -91),
    abort: vi.fn(),
    ...overrides,
  };
}

function fakeStorage(rawPath: string) {
  let n = 0;
  return {
    getFileById: vi.fn(async (id: string) => ({
      id,
      folder: 'recordings_raw',
      provider_path: rawPath,
      original_name: 'recording.mp4',
    })),
    uploadFileStream: vi.fn(async () => ({
      success: true,
      file: { id: `public-${++n}` },
    })),
    deleteFile: vi.fn(async () => true),
  };
}

function fakeRecords(records: Record<string, any>[]) {
  const byId = new Map(records.map((r) => [r.id, r]));
  return {
    byId,
    listRecords: vi.fn(async () => ({
      records: records.map((r) => ({
        id: r.id,
        metadata: JSON.stringify(r.metadata ?? {}),
      })),
    })),
    getRecord: vi.fn(async (id: string) => byId.get(id) ?? null),
    mergeCapture: vi.fn(
      async (id: string, patch: any, _u: any, options: any = {}) => {
        const rec = byId.get(id);
        if (!rec) throw new Error(`Record not found: ${id}`);
        const existing = rec.metadata?.capture ?? {};
        if (options.precondition && !options.precondition(existing))
          return null;
        const merged = { ...existing, ...patch };
        rec.metadata = { ...rec.metadata, capture: merged };
        const remove: string[] =
          options.removeAttachedFileIds?.(existing) ?? [];
        if (remove.length) {
          rec.attachedFiles = (rec.attachedFiles ?? []).filter(
            (f: any) => !remove.includes(f.id)
          );
        }
        if (options.appendAttachedFile) {
          rec.attachedFiles = [
            ...(rec.attachedFiles ?? []),
            options.appendAttachedFile,
          ];
        }
        return merged;
      }
    ),
  };
}

function session(id: string, capture: Record<string, unknown>) {
  return {
    id,
    type: 'session',
    attachedFiles: [] as any[],
    metadata: {
      capture: {
        device: 'bb-1',
        av_file: `raw-${id}`,
        duration_s: 60,
        segments: SEGMENTS,
        ...capture,
      },
    } as Record<string, any>,
  };
}

/** A transcription gateway over the same fake records. */
function transcriptionGateway(
  records: ReturnType<typeof fakeRecords>
): RecordsGateway {
  const toSession = (r: any): SessionForTranscription => ({
    id: r.id,
    capture: r.metadata.capture,
    transcript_status: r.metadata.transcript_status,
  });
  return {
    findNeedingTranscription: async () =>
      [...records.byId.values()]
        .filter(
          (r) => r.metadata.capture?.av_file && !r.metadata.transcript_status
        )
        .map(toSession),
    getSession: async (id) => {
      const r = records.byId.get(id);
      return r ? toSession(r) : null;
    },
    prepareAudio: async () => ({ path: '/dev/null' }),
    writeTranscript: async (id, payload) => {
      const r = records.byId.get(id)!;
      r.metadata.transcript_status = payload.status;
      return true;
    },
  };
}

describe('redaction on the media-job queue (P1-C)', () => {
  let dir: string;
  let rawPath: string;
  let db: DatabaseService;
  let now: number;
  let used: number;
  let queue: MediaJobQueue;

  const makeQueue = (extra: Record<string, unknown> = {}) =>
    new MediaJobQueue(db, {
      logger,
      now: () => now,
      random: () => 0.5,
      leaseMs: 60_000,
      renewMs: 3_600_000,
      disk: { statfs: fakeStatfs(() => used), reserveBytes: 0 },
      ...extra,
    });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'bb-redaction-jobs-'));
    expect(dir.startsWith(os.tmpdir())).toBe(true);
    rawPath = path.join(dir, 'raw.mp4');
    await fs.writeFile(rawPath, 'raw-bytes');
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: path.join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration008(db);
    now = 1_800_000_000_000;
    used = 50;
    queue = makeQueue();
  });

  afterEach(async () => {
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  function worker(
    records: any,
    media: MediaProcessor,
    storage: any,
    extra = {}
  ) {
    return new RedactionWorker({
      records,
      storage,
      media,
      logger,
      jobs: queue,
      workDir: dir,
      ...extra,
    });
  }

  it('fault: ENOSPC during redaction → attempts stay at 0 and it recovers once space is freed', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    let full = true;
    const media = fakeMedia({
      blank: vi.fn(async (_i: string, out: string) => {
        if (full) {
          throw new Error(
            'Command failed: ffmpeg … av_interleaved_write_frame(): No space left on device'
          );
        }
        await fs.writeFile(out, 'blanked');
      }),
    });
    const storage = fakeStorage(rawPath);
    const w = worker(records, media, storage);

    await w.runOnce();
    const cap = rec.metadata.capture;
    expect(cap.redaction_status).toBe('pending');
    expect(cap.redaction_attempts ?? 0).toBe(0);
    expect(cap.redaction_last_error).toBe('processing error');
    let job = (await queue.get('redaction', 's1'))!;
    expect(job).toMatchObject({
      state: 'queued',
      attempts: 0,
      transientFailures: 1,
    });

    // Many more ENOSPC cycles never escalate (the cap is 5 counted failures).
    for (let i = 0; i < 8; i++) {
      now = (await queue.get('redaction', 's1'))!.nextRunAt;
      await w.runOnce();
    }
    expect(rec.metadata.capture.redaction_status).toBe('pending');
    expect(rec.metadata.capture.redaction_attempts ?? 0).toBe(0);
    // The public-safe error is written once, not on every cycle (each is a commit).
    const errorWrites = records.mergeCapture.mock.calls.filter(
      (c) => 'redaction_last_error' in c[1] && !('public_file' in c[1])
    );
    expect(errorWrites).toHaveLength(1);

    full = false;
    now = (await queue.get('redaction', 's1'))!.nextRunAt;
    await w.runOnce();
    expect(rec.metadata.capture.redaction_status).toBe('complete');
    expect(rec.metadata.capture.public_file).toBe('public-1');
    job = (await queue.get('redaction', 's1'))!;
    expect(job.state).toBe('done');
  });

  it('fault: disk past the 95 % heavy watermark → no encode, no attempt; runs when space is freed', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    const media = fakeMedia();
    const w = worker(records, media, fakeStorage(rawPath));
    used = 96;
    await w.runOnce();
    expect(media.blank).not.toHaveBeenCalled();
    expect(rec.metadata.capture.redaction_attempts ?? 0).toBe(0);
    expect(rec.metadata.capture.redaction_last_error).toBe(
      'processing error (ERR_INSUFFICIENT_STORAGE)'
    );
    used = 40;
    now = (await queue.get('redaction', 's1'))!.nextRunAt;
    await w.runOnce();
    expect(rec.metadata.capture.redaction_status).toBe('complete');
  });

  it('fault: the disk crosses 95 % mid-encode → ffmpeg is killed, back-off with no attempt', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    let rejectBlank: ((e: Error) => void) | null = null;
    const media = fakeMedia({
      blank: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectBlank = reject;
          })
      ),
      abort: vi.fn(() =>
        rejectBlank?.(new Error('Command failed: ffmpeg (killed)'))
      ),
    });
    queue = makeQueue({ renewMs: 10 });
    const w = worker(records, media, fakeStorage(rawPath));
    const run = w.runOnce();
    await vi.waitFor(() => expect(media.blank).toHaveBeenCalled());
    used = 97;
    await run;
    expect(media.abort).toHaveBeenCalled();
    expect(rec.metadata.capture.redaction_status).toBe('pending');
    expect(rec.metadata.capture.redaction_attempts ?? 0).toBe(0);
    expect((await queue.get('redaction', 's1'))!).toMatchObject({
      state: 'queued',
      attempts: 0,
      transientFailures: 1,
    });
  });

  it('fault: write-back throws before writing → the file is kept until the next run removes the orphan; one copy in the end', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    const realMerge = records.mergeCapture.getMockImplementation()!;
    let failOnce = true;
    records.mergeCapture.mockImplementation(async (id, patch, u, o) => {
      if (failOnce && 'public_file' in patch) {
        failOnce = false;
        throw Object.assign(new Error('git index.lock exists'), {
          code: 'EBUSY',
        });
      }
      return realMerge(id, patch, u, o);
    });
    const storage = fakeStorage(rawPath);
    const w = worker(records, fakeMedia(), storage);

    await w.runOnce();
    // Unknown whether the DB row took it: nothing is deleted yet, the
    // `uploaded` intent stays for the next run to reconcile.
    expect(storage.deleteFile).not.toHaveBeenCalled();
    expect(rec.metadata.capture.public_file).toBeUndefined();
    expect(rec.metadata.capture.redaction_attempts ?? 0).toBe(0); // EBUSY is transient
    expect((await queue.get('redaction', 's1'))!.publishIntent).toMatchObject({
      stage: 'uploaded',
      fileId: 'public-1',
    });

    now = (await queue.get('redaction', 's1'))!.nextRunAt;
    await w.runOnce();
    // The record is still pending: the orphan goes BEFORE the new publish.
    expect(storage.deleteFile).toHaveBeenCalledWith('public-1', 'system');
    expect(storage.deleteFile.mock.invocationCallOrder[0]).toBeLessThan(
      storage.uploadFileStream.mock.invocationCallOrder[1]
    );
    expect(rec.metadata.capture.public_file).toBe('public-2');
    expect(rec.attachedFiles.map((f: any) => f.id)).toEqual(['public-2']);
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    expect((await queue.get('redaction', 's1'))!.publishIntent).toBeNull();
  });

  it('fault: write-back throws AFTER the record took the file (YAML/audit/hook) → the file is kept and the run counts as published', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    const realMerge = records.mergeCapture.getMockImplementation()!;
    records.mergeCapture.mockImplementation(async (id, patch, u, o) => {
      const merged = await realMerge(id, patch, u, o);
      if ('public_file' in patch) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
      }
      return merged;
    });
    const storage = fakeStorage(rawPath);
    const w = worker(records, fakeMedia(), storage);

    const summary = await w.runOnce();
    expect(summary.published).toBe(1);
    expect(storage.deleteFile).not.toHaveBeenCalled();
    expect(rec.metadata.capture).toMatchObject({
      redaction_status: 'complete',
      public_file: 'public-1',
    });
    expect(rec.attachedFiles.map((f: any) => f.id)).toEqual(['public-1']);
    const job = (await queue.get('redaction', 's1'))!;
    expect(job.publishIntent).toBeNull();
    expect(job.state).toBe('done');
  });

  it('fault: the DB row committed but the YAML write failed → the file the row points at is never deleted', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    // Two views, as in core's legacy draft path: the DB row (listRecords)
    // commits first; the markdown (getRecord) write then throws.
    let dbMeta: Record<string, any> = structuredClone(rec.metadata);
    records.listRecords.mockImplementation(async () => ({
      records: [{ id: rec.id, metadata: JSON.stringify(dbMeta) }],
    }));
    const realMerge = records.mergeCapture.getMockImplementation()!;
    records.mergeCapture.mockImplementation(async (id, patch, u, o) => {
      if ('public_file' in patch) {
        dbMeta = {
          ...dbMeta,
          capture: { ...dbMeta.capture, ...patch },
        };
        throw Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
      }
      const merged = await realMerge(id, patch, u, o);
      if (merged)
        dbMeta = { ...dbMeta, capture: { ...dbMeta.capture, ...patch } };
      return merged;
    });
    const storage = fakeStorage(rawPath);
    const w = worker(records, fakeMedia(), storage);

    await w.runOnce();
    expect(storage.deleteFile).not.toHaveBeenCalled();
    expect(dbMeta.capture.public_file).toBe('public-1');

    // Later runs: the DB row says complete, so the scan skips the record and
    // the referenced file is never removed.
    now = (await queue.get('redaction', 's1'))!.nextRunAt + 1;
    await w.runOnce();
    expect(storage.deleteFile).not.toHaveBeenCalled();
    expect(storage.uploadFileStream).toHaveBeenCalledTimes(1);
  });

  it('fault: a crash between publish and write-back → the next run removes the orphan first', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    // The crashed run: it published `orphan-1`, recorded the intent, died.
    const crashed = makeQueue({ owner: 'gone:1:x' });
    const c = await crashed.claim('redaction', 's1', 'raw-s1');
    if (!c.ok) throw new Error('claim');
    await c.lease.setPublishIntent({
      stage: 'uploaded',
      fileId: 'orphan-1',
      at: now,
    });
    now += 60_001; // its lease expires

    const storage = fakeStorage(rawPath);
    await worker(records, fakeMedia(), storage).runOnce();
    expect(storage.deleteFile).toHaveBeenCalledWith('orphan-1', 'system');
    expect(storage.deleteFile.mock.invocationCallOrder[0]).toBeLessThan(
      storage.uploadFileStream.mock.invocationCallOrder[0]
    );
    expect(rec.metadata.capture.public_file).toBe('public-1');
    expect((await queue.get('redaction', 's1'))!.publishIntent).toBeNull();
  });

  it('a Retry on a COMPLETED record (corrected manifest) replaces the earlier public variant instead of adding a second', async () => {
    const rec = session('s1', {
      redaction_status: 'pending', // back on the automatic path after Retry
      public_file: 'public-old',
    });
    rec.attachedFiles = [{ id: 'raw-s1' }, { id: 'public-old' }];
    const records = fakeRecords([rec]);
    const storage = fakeStorage(rawPath);
    await worker(records, fakeMedia(), storage).runOnce();

    expect(rec.metadata.capture).toMatchObject({
      redaction_status: 'complete',
      public_file: 'public-1',
    });
    expect(rec.attachedFiles.map((f: any) => f.id)).toEqual([
      'raw-s1',
      'public-1',
    ]);
    expect(storage.deleteFile).toHaveBeenCalledWith('public-old', 'system');
    // The old file goes only after the record stopped pointing at it.
    const writeOrder = records.mergeCapture.mock.invocationCallOrder.at(-1)!;
    expect(storage.deleteFile.mock.invocationCallOrder[0]).toBeGreaterThan(
      writeOrder
    );
  });

  it('a re-run that now finds nothing public withdraws the earlier public variant', async () => {
    const rec = session('s1', {
      redaction_status: 'pending',
      public_file: 'public-old',
      segments: [{ start: 0, end: 60, visibility: 'in_camera' }],
    });
    rec.attachedFiles = [{ id: 'public-old' }];
    const records = fakeRecords([rec]);
    const storage = fakeStorage(rawPath);
    await worker(records, fakeMedia(), storage).runOnce();

    expect(rec.metadata.capture.redaction_status).toBe('complete');
    expect(rec.metadata.capture.public_file).toBeNull();
    expect(rec.attachedFiles).toEqual([]);
    expect(storage.uploadFileStream).not.toHaveBeenCalled();
    expect(storage.deleteFile).toHaveBeenCalledWith('public-old', 'system');
  });

  it('another heavy job holds the slot → redaction waits (no encode)', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    const other = await makeQueue({ owner: 'x:1:y' }).claim(
      'transcription',
      'other',
      'raw-o'
    );
    expect(other.ok).toBe(true);
    const media = fakeMedia();
    const summary = await worker(
      records,
      media,
      fakeStorage(rawPath)
    ).runOnce();
    expect(summary).toEqual({ published: 0, held: 0, failed: 0 });
    expect(media.probe).not.toHaveBeenCalled();
    expect(rec.metadata.capture.redaction_status).toBe('pending');
  });

  it('fault: stop mid-encode → ffmpeg is killed and the job resumes, no attempt used', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    let rejectBlank: ((e: Error) => void) | null = null;
    const media = fakeMedia({
      blank: vi.fn(
        () =>
          new Promise<void>((_r, reject) => {
            rejectBlank = reject;
          })
      ),
      abort: vi.fn(() => rejectBlank?.(new Error('killed'))),
    });
    const w = worker(records, media, fakeStorage(rawPath));
    const run = w.runOnce();
    await vi.waitFor(() => expect(media.blank).toHaveBeenCalled());
    w.stop();
    await run;
    expect(media.abort).toHaveBeenCalled();
    expect(rec.metadata.capture.redaction_attempts ?? 0).toBe(0);
    expect(rec.metadata.capture.redaction_last_error).toBeUndefined();
    expect((await queue.get('redaction', 's1'))!).toMatchObject({
      state: 'queued',
      attempts: 0,
    });
    // No temp dir left behind by the interrupted job.
    const left = (await fs.readdir(dir)).filter((f) =>
      f.startsWith('redaction-')
    );
    expect(left).toEqual([]);
  });

  it('counted failures still escalate to needs_attention (D9) and the job follows', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    const media = fakeMedia({ frameMaxLuma: vi.fn(async () => 200) });
    const w = worker(records, media, fakeStorage(rawPath), { maxAttempts: 2 });
    await w.runOnce();
    expect(rec.metadata.capture.redaction_attempts).toBe(1);
    now = (await queue.get('redaction', 's1'))!.nextRunAt;
    await w.runOnce();
    expect(rec.metadata.capture.redaction_status).toBe('needs_attention');
    expect((await queue.get('redaction', 's1'))!.state).toBe('needs_attention');
  });

  it('operator Retry (capture back to pending) re-arms the redaction AND the transcription job', async () => {
    const rec = session('s1', { redaction_status: 'pending' });
    const records = fakeRecords([rec]);
    for (const kind of ['redaction', 'transcription'] as const) {
      const c = await queue.claim(kind, 's1', 'raw-s1');
      if (!c.ok) throw new Error('claim');
      await c.lease.fail(new Error('x'), { maxAttempts: 1 });
    }
    await worker(records, fakeMedia(), fakeStorage(rawPath)).runOnce();
    expect(rec.metadata.capture.redaction_status).toBe('complete');
    expect((await queue.get('transcription', 's1'))!).toMatchObject({
      state: 'queued',
      attempts: 0,
    });
  });

  it('redaction and transcription together → they serialise (never at once) and both complete', async () => {
    // s1: redaction pending (transcription of s1 must wait for it);
    // s2: already redacted, so its transcription competes for the slot with s1's redaction.
    const s1 = session('s1', { redaction_status: 'pending' });
    const s2 = session('s2', {
      redaction_status: 'complete',
      public_file: 'p',
    });
    const records = fakeRecords([s1, s2]);
    let active = 0;
    let maxActive = 0;
    const heavy = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
    };
    const media = fakeMedia({
      blank: vi.fn(async (_i: string, out: string) => {
        await heavy();
        await fs.writeFile(out, 'blanked');
      }),
    });
    const order: string[] = [];
    const engine: TranscriptionEngine = {
      name: 'fake',
      available: async () => true,
      transcribe: vi.fn(async () => {
        await heavy();
        return {
          language: 'fr',
          text: 'x',
          segments: [{ start: 0, end: 1, text: 'x' }],
        };
      }),
    };
    const redaction = worker(records, media, fakeStorage(rawPath));
    const gateway = transcriptionGateway(records);
    const origWrite = gateway.writeTranscript.bind(gateway);
    gateway.writeTranscript = async (id, p) => {
      order.push(`transcribed:${id}`);
      return origWrite(id, p);
    };
    const transcription = new TranscriptionWorker({
      records: gateway,
      engine,
      logger,
      jobs: () => ({
        claim: (k, id, s, o) => queue.claim(k, id, s, o),
        rearm: (id, k) => queue.rearm(id, k),
        redactionEnabled: () => true,
      }),
    });

    for (let round = 0; round < 6; round++) {
      await Promise.all([redaction.runOnce(), transcription.runOnce()]);
      if (s1.metadata.capture.redaction_status === 'complete')
        order.push('redacted:s1');
      now += 10 * 60_000;
    }

    expect(maxActive).toBe(1);
    expect(s1.metadata.capture.redaction_status).toBe('complete');
    expect(s1.metadata.transcript_status).toBe('automated');
    expect(s2.metadata.transcript_status).toBe('automated');
    // s1 was transcribed only after its redaction completed.
    expect(order.indexOf('transcribed:s1')).toBeGreaterThan(
      order.indexOf('redacted:s1')
    );
    expect(await queue.slotHolder()).toBeNull();
  });
});
