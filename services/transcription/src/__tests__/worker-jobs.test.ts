/**
 * TranscriptionWorker on the media-job queue + transcript checkpoints
 * (resilience P1-C). The queue is a fake port here (the real one is tested
 * in modules/broadcast-box); checkpoints use the real file store in
 * os.tmpdir().
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptionWorker, transcriptionFailingKey } from '../worker.js';
import {
  FileTranscriptCheckpointStore,
  transcriptFingerprint,
} from '../checkpoints.js';
import type {
  MediaJobClaimPort,
  MediaJobLeasePort,
  MediaJobsPort,
  RecordsGateway,
  SessionForTranscription,
  TranscriptionEngine,
  TranscriptResult,
} from '../types.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const TRANSCRIPT: TranscriptResult = {
  language: 'fr',
  text: 'bonjour',
  segments: [{ start: 0, end: 2, text: 'bonjour' }],
};

class Gateway implements RecordsGateway {
  writes = 0;
  failWrites = 0;
  constructor(public sessions: SessionForTranscription[]) {}
  async findNeedingTranscription() {
    return this.sessions.filter(
      (s) => s.capture?.av_file && !s.transcript_status
    );
  }
  async getSession(id: string) {
    return this.sessions.find((s) => s.id === id) ?? null;
  }
  async prepareAudio() {
    return { path: '/dev/null' };
  }
  async writeTranscript(id: string, p: { status: 'automated' }) {
    if (this.failWrites > 0) {
      this.failWrites--;
      throw Object.assign(new Error('Failed to acquire lock: lock timeout'), {
        code: 'SAGA_LOCK_ERROR',
      });
    }
    this.writes++;
    this.sessions.find((s) => s.id === id)!.transcript_status = p.status;
    return true;
  }
}

function engine(impl?: () => Promise<TranscriptResult>): TranscriptionEngine & {
  transcribe: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
} {
  return {
    name: 'fake',
    available: async () => true,
    transcribe: vi.fn(impl ?? (async () => TRANSCRIPT)),
    abort: vi.fn(),
  };
}

/** A recording fake of the queue port. */
function fakeJobs(
  opts: {
    claim?: MediaJobClaimPort;
    failState?: string;
    redaction?: boolean;
  } = {}
) {
  const calls: string[] = [];
  const controller = new AbortController();
  // Like the real lease: the first settle wins, later ones are no-ops.
  let settled = false;
  const settle = (name: string) => {
    if (settled) return false;
    settled = true;
    calls.push(name);
    return true;
  };
  const lease: MediaJobLeasePort & { abortReason?: unknown } = {
    get signal() {
      return controller.signal;
    },
    abortReason: undefined,
    succeed: vi.fn(async () => {
      settle('succeed');
    }),
    defer: vi.fn(async () => {
      settle('defer');
    }),
    fail: vi.fn(async () => {
      settle('fail');
      return { state: opts.failState ?? 'queued', attempts: 1 };
    }),
  };
  const port: MediaJobsPort = {
    claim: vi.fn(async () => opts.claim ?? { ok: true as const, lease }),
    redactionEnabled: () => opts.redaction ?? true,
  };
  return { port, lease, calls, controller };
}

const session = (
  over: Partial<SessionForTranscription['capture']> = {}
): SessionForTranscription => ({
  id: 's1',
  capture: {
    av_file: 'raw-1',
    all_public: true,
    redaction_status: 'complete',
    ...over,
  },
});

describe('TranscriptionWorker + media jobs (P1-C)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tx-jobs-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('fault: write-back fails → the transcript is NOT recomputed on the retry', async () => {
    const gw = new Gateway([session()]);
    gw.failWrites = 1;
    const eng = engine();
    const checkpoints = new FileTranscriptCheckpointStore(dir);
    const jobs = fakeJobs();
    const w = new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      checkpoints,
      jobs: () => jobs.port,
    });

    expect((await w.runOnce()).failed).toBe(1);
    expect(jobs.lease.fail).toHaveBeenCalledTimes(1); // classified by the queue
    expect(readdirSync(dir).filter((f) => f.endsWith('.json'))).toHaveLength(1);

    expect((await w.runOnce()).processed).toBe(1);
    expect(eng.transcribe).toHaveBeenCalledTimes(1); // reused the checkpoint
    expect(gw.writes).toBe(1);
    expect(readdirSync(dir)).toEqual([]); // cleared after the write-back
  });

  it('a checkpoint computed for other public ranges is never reused', async () => {
    const checkpoints = new FileTranscriptCheckpointStore(dir);
    await checkpoints.save('s1', {
      fingerprint: transcriptFingerprint({
        avFile: 'raw-1',
        publicRanges: [{ start: 0, end: 10 }],
        language: 'fr-CA',
        engine: 'fake',
      }),
      transcript: { language: 'fr', text: 'OLD', segments: [] },
      savedAt: new Date().toISOString(),
    });
    const gw = new Gateway([session()]); // all_public now: different ranges
    const eng = engine();
    await new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      checkpoints,
    }).runOnce();
    expect(eng.transcribe).toHaveBeenCalledTimes(1);
    expect(gw.writes).toBe(1);
  });

  it('waits while the record’s redaction is pending (redaction enabled)', async () => {
    const gw = new Gateway([session({ redaction_status: 'pending' })]);
    const eng = engine();
    const jobs = fakeJobs();
    const summary = await new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      jobs: () => jobs.port,
    }).runOnce();
    expect(summary.skipped).toBe(1);
    expect(jobs.port.claim).not.toHaveBeenCalled();
    expect(eng.transcribe).not.toHaveBeenCalled();
  });

  it('does not wait for a redaction that will never run (redaction disabled)', async () => {
    const gw = new Gateway([session({ redaction_status: 'pending' })]);
    const eng = engine();
    const jobs = fakeJobs({ redaction: false });
    await new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      jobs: () => jobs.port,
    }).runOnce();
    expect(eng.transcribe).toHaveBeenCalledTimes(1);
  });

  it('slot busy → no engine run, and the rest of the scan waits too', async () => {
    const gw = new Gateway([session(), { ...session(), id: 's2' }]);
    const eng = engine();
    const jobs = fakeJobs({ claim: { ok: false, reason: 'busy' } });
    await new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      jobs: () => jobs.port,
    }).runOnce();
    expect(jobs.port.claim).toHaveBeenCalledTimes(1);
    expect(eng.transcribe).not.toHaveBeenCalled();
  });

  it('passes the scratch dir and the WAV size to the disk admission', async () => {
    const gw = new Gateway([session({ duration_s: 3600 })]);
    const jobs = fakeJobs();
    await new TranscriptionWorker({
      records: gw,
      engine: engine(),
      logger,
      jobs: () => jobs.port,
      scratchDir: dir,
    }).runOnce();
    expect(jobs.port.claim).toHaveBeenCalledWith(
      'transcription',
      's1',
      'raw-1',
      {
        diskPaths: [dir],
        neededBytes: 3600 * 32_000,
      }
    );
  });

  it('needs_attention after the last attempt → one critical operator alert', async () => {
    const gw = new Gateway([session()]);
    const eng = engine(async () => {
      throw new Error('whisper-cli exited 1: bad model');
    });
    const notifier = { systemError: vi.fn(async () => 1) };
    const jobs = fakeJobs({ failState: 'needs_attention' });
    await new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      notifier,
      jobs: () => jobs.port,
    }).runOnce();
    expect(notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: transcriptionFailingKey('s1'),
        severity: 'critical',
      })
    );
  });

  it('fault: ENOSPC on every run, with back-off cycles in between → the "keeps failing" warning still fires after 3', async () => {
    const gw = new Gateway([session()]);
    const eng = engine(async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
      });
    });
    const notifier = { systemError: vi.fn(async () => 1) };
    let due = true;
    const make = () => fakeJobs(); // a fresh lease per run
    let current = make();
    const port: MediaJobsPort = {
      claim: vi.fn(async (...args: Parameters<MediaJobsPort['claim']>) => {
        if (!due) {
          return {
            ok: false as const,
            reason: 'not_due' as const,
          } as unknown as MediaJobClaimPort;
        }
        current = make();
        return current.port.claim(...args);
      }),
      redactionEnabled: () => true,
    };
    const w = new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      notifier,
      jobs: () => port,
    });
    for (let i = 0; i < 3; i++) {
      due = true;
      await w.runOnce(); // a run that fails (transient: backs off)
      due = false;
      await w.runOnce(); // back-off cycles: nothing runs
      await w.runOnce();
    }
    expect(eng.transcribe).toHaveBeenCalledTimes(3);
    expect(notifier.systemError).toHaveBeenCalledTimes(1);
    expect(notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: transcriptionFailingKey('s1'),
        severity: 'warning',
      })
    );
  });

  it('a success still resets the failure count', async () => {
    const gw = new Gateway([session()]);
    let fail = true;
    const eng = engine(async () => {
      if (fail) throw new Error('whisper-cli exited 1');
      return TRANSCRIPT;
    });
    const notifier = { systemError: vi.fn(async () => 1) };
    const w = new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      notifier,
      jobs: () => fakeJobs().port,
    });
    await w.runOnce();
    await w.runOnce();
    fail = false;
    await w.runOnce();
    expect(gw.writes).toBe(1);
    gw.sessions[0].transcript_status = undefined;
    fail = true;
    await w.runOnce();
    await w.runOnce();
    expect(notifier.systemError).not.toHaveBeenCalled();
  });

  it('fault: stop mid-transcription → the engine child is killed and the job deferred, not failed', async () => {
    const gw = new Gateway([session()]);
    let rejectRun: ((e: Error) => void) | null = null;
    const eng = engine(
      () =>
        new Promise<TranscriptResult>((_r, reject) => {
          rejectRun = reject;
        })
    );
    eng.abort.mockImplementation(() =>
      rejectRun?.(Object.assign(new Error('stopped'), { code: 'ABORT_ERR' }))
    );
    const jobs = fakeJobs();
    const w = new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      jobs: () => jobs.port,
    });
    const run = w.runOnce();
    await vi.waitFor(() => expect(eng.transcribe).toHaveBeenCalled());
    w.stop();
    await run;
    expect(eng.abort).toHaveBeenCalled();
    expect(jobs.calls).toEqual(['defer']);
  });

  it('the lease aborting (disk past 95 %) kills the engine and backs off as a disk error', async () => {
    const gw = new Gateway([session()]);
    let rejectRun: ((e: Error) => void) | null = null;
    const eng = engine(
      () =>
        new Promise<TranscriptResult>((_r, reject) => {
          rejectRun = reject;
        })
    );
    eng.abort.mockImplementation(() => rejectRun?.(new Error('killed')));
    const jobs = fakeJobs();
    const w = new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      jobs: () => jobs.port,
    });
    const run = w.runOnce();
    await vi.waitFor(() => expect(eng.transcribe).toHaveBeenCalled());
    const reason = Object.assign(new Error('Disk 96% full'), {
      code: 'ERR_INSUFFICIENT_STORAGE',
    });
    (jobs.lease as any).abortReason = reason;
    jobs.controller.abort(reason);
    await run;
    expect(eng.abort).toHaveBeenCalled();
    expect(jobs.lease.fail).toHaveBeenCalledWith(reason);
  });

  it('without the queue it behaves as before (no claim, transcribes)', async () => {
    const gw = new Gateway([session({ redaction_status: 'pending' })]);
    const eng = engine();
    await new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
    }).runOnce();
    expect(eng.transcribe).toHaveBeenCalledTimes(1);
  });

  it('a manual publish never sends a declared closed part to the engine', async () => {
    const gw = new Gateway([
      session({
        duration_s: 100,
        segments: [
          { start: 0, end: 40, visibility: 'public' },
          { start: 40, end: 60, visibility: 'in_camera' },
          { start: 60, end: 100, visibility: 'public' },
        ],
      }),
    ]);
    const eng = engine();
    await new TranscriptionWorker({ records: gw, engine: eng, logger }).runOnce();
    expect(eng.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        publicRanges: [
          { start: 0, end: 37 },
          { start: 65, end: 100 },
        ],
      })
    );
  });

  it('discards a transcript when a closed part was declared while it ran', async () => {
    const gw = new Gateway([session()]);
    const eng = engine(async () => {
      gw.sessions = [
        session({
          duration_s: 100,
          segments: [
            { start: 0, end: 40, visibility: 'public' },
            { start: 40, end: 100, visibility: 'in_camera' },
          ],
        }),
      ];
      return TRANSCRIPT;
    });
    const jobs = fakeJobs();
    const checkpoints = new FileTranscriptCheckpointStore(dir);
    const w = new TranscriptionWorker({
      records: gw,
      engine: eng,
      logger,
      checkpoints,
      jobs: () => jobs.port,
    });
    await w.runOnce();
    expect(gw.writes).toBe(0);
    expect(jobs.calls).toEqual(['defer']);
    expect(readdirSync(dir)).toEqual([]);

    // The next cycle transcribes only what is public now.
    await w.runOnce();
    expect(eng.transcribe).toHaveBeenLastCalledWith(
      expect.objectContaining({ publicRanges: [{ start: 0, end: 37 }] })
    );
    expect(gw.writes).toBe(1);
  });
});

describe('FileTranscriptCheckpointStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tx-cp-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('round-trips, clears, and keeps hostile ids inside its directory', async () => {
    const store = new FileTranscriptCheckpointStore(join(dir, 'cp'));
    const cp = { fingerprint: 'f', transcript: TRANSCRIPT, savedAt: 'now' };
    await store.save('../../etc/passwd', cp);
    expect(readdirSync(join(dir, 'cp'))).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(['cp']);
    expect(await store.load('../../etc/passwd')).toEqual(cp);
    expect(await store.load('other')).toBeNull();
    await store.clear('../../etc/passwd');
    expect(readdirSync(join(dir, 'cp'))).toEqual([]);
  });

  it('a corrupt checkpoint is ignored (recompute), not thrown', async () => {
    const store = new FileTranscriptCheckpointStore(dir);
    await store.save('s1', {
      fingerprint: 'f',
      transcript: TRANSCRIPT,
      savedAt: 'x',
    });
    const [file] = readdirSync(dir);
    writeFileSync(join(dir, file), '{"fingerprint": "f", "transcr');
    expect(await store.load('s1')).toBeNull();
  });
});
