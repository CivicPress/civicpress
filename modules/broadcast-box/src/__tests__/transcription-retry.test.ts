/**
 * Staff recovery for the P1-C media jobs (review findings on P1-C/P1-D):
 *  - a transcription that ran out of attempts (needs_attention) has a Retry:
 *    SessionController.retryTranscription + POST .../records/:id/transcription,
 *    and its state is readable (GET .../records/:id/media-jobs);
 *  - a manifest that changed after redaction marks the capture
 *    (`manifest_changed_after_redaction_at`), and the override Retry clears it.
 *
 * A real SQLite queue in os.tmpdir() (migration 008), fake records.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { DatabaseService, initializeRoleManager } from '@civicpress/core';
import { MediaJobQueue } from '../services/media-jobs.js';
import {
  PublishRefusedError,
  SessionController,
} from '../services/session-controller.js';
import { createSessionsRouter } from '../api/sessions.js';
import { applyMigration008, fakeStatfs } from './helpers/media-jobs-fixture.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function fakeRecordManager(records: Record<string, any>) {
  return {
    getRecord: vi.fn(async (id: string) => records[id] ?? null),
    mergeCapture: vi.fn(
      async (id: string, patch: any, _u: any, options: any = {}) => {
        const rec = records[id];
        if (!rec) throw new Error(`Record not found: ${id}`);
        const existing = rec.metadata.capture ?? {};
        if (options.precondition && !options.precondition(existing))
          return null;
        rec.metadata.capture = { ...existing, ...patch };
        return rec.metadata.capture;
      }
    ),
  };
}

function controllerWith(recordManager: any, db: any) {
  return new SessionController(
    {} as any,
    {} as any,
    null,
    {} as any,
    recordManager,
    db,
    logger
  );
}

describe('transcription Retry + manifest-changed marker', () => {
  let dir: string;
  let db: DatabaseService;
  let now: number;
  let queue: MediaJobQueue;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'bb-transcription-retry-'));
    expect(dir.startsWith(os.tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: path.join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration008(db);
    now = 1_800_000_000_000;
    queue = new MediaJobQueue(db, {
      logger,
      now: () => now,
      random: () => 0.5,
      leaseMs: 60_000,
      renewMs: 3_600_000,
      maxAttempts: 2,
      disk: { statfs: fakeStatfs(() => 10), reserveBytes: 0 },
    });
  });

  afterEach(async () => {
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  async function exhaust(recordId: string) {
    for (let i = 0; i < 2; i++) {
      const c = await queue.claim('transcription', recordId, 'raw-1');
      if (!c.ok) throw new Error(`claim ${c.reason}`);
      await c.lease.fail(new Error('whisper: model not found'));
      now = (await queue.get('transcription', recordId))!.nextRunAt + 1;
    }
    expect((await queue.get('transcription', recordId))!.state).toBe(
      'needs_attention'
    );
  }

  it('retryTranscription re-arms a needs_attention job; the next claim runs with a fresh budget', async () => {
    const rm = fakeRecordManager({
      r1: { id: 'r1', metadata: { capture: {} } },
    });
    const sc = controllerWith(rm, db);
    sc.setMediaJobs(queue);
    await exhaust('r1');
    expect((await queue.claim('transcription', 'r1', 'raw-1')).ok).toBe(false);

    expect(await sc.getMediaJobStates('r1')).toEqual([
      expect.objectContaining({
        kind: 'transcription',
        state: 'needs_attention',
        attempts: 2,
      }),
    ]);
    // No raw error text in the staff view.
    expect(JSON.stringify(await sc.getMediaJobStates('r1'))).not.toContain(
      'model not found'
    );

    expect(await sc.retryTranscription('r1', 'clerk')).toBe(1);
    const job = (await queue.get('transcription', 'r1'))!;
    expect(job).toMatchObject({ state: 'queued', attempts: 0 });
    expect((await queue.claim('transcription', 'r1', 'raw-1')).ok).toBe(true);
  });

  it('retryTranscription refuses a job that is not in needs_attention, an unknown record, and no queue', async () => {
    const rm = fakeRecordManager({
      r1: { id: 'r1', metadata: { capture: {} } },
    });
    const sc = controllerWith(rm, db);
    await expect(sc.retryTranscription('r1', 'x')).rejects.toThrow(
      /unavailable/
    );
    expect(await sc.getMediaJobStates('r1')).toBeNull();
    sc.setMediaJobs(queue);
    await expect(sc.retryTranscription('r1', 'x')).rejects.toThrow(
      /not retryable \(state: none\)/
    );
    await queue.ensure('transcription', 'r1', 'raw-1');
    await expect(sc.retryTranscription('r1', 'x')).rejects.toThrow(
      /not retryable \(state: queued\)/
    );
    await expect(sc.retryTranscription('nope', 'x')).rejects.toThrow(
      /not found/
    );
  });

  it('a manifest that changed after redaction marks the capture; the override Retry clears the mark', async () => {
    const records = {
      r1: {
        id: 'r1',
        metadata: {
          capture: {
            av_file: 'raw-1',
            redaction_status: 'complete',
            public_file: 'public-1',
            manifest_content_digest: 'a'.repeat(64),
            segments: [{ start: 0, end: 10, visibility: 'in_camera' }],
          },
        },
      },
    };
    const rm = fakeRecordManager(records);
    const alerts = {
      raise: vi.fn(),
      manifestChangedAfterRedaction: vi.fn(async () => 1),
    };
    const sc = new SessionController(
      {} as any,
      {} as any,
      null,
      {} as any,
      rm as any,
      db,
      logger,
      undefined,
      alerts as any
    );
    (sc as any).sessionModel = { list: vi.fn(async () => []) };
    const result = await (sc as any).applySessionManifest(
      'r1',
      { segments: [{ start: 0, end: 12, visibility: 'in_camera' }] },
      { digest: 'b'.repeat(64), contentDigest: 'b'.repeat(64), deviceId: 'd1' }
    );
    expect(result.changedAfterRedaction).toBe(true);
    const cap = records.r1.metadata.capture as Record<string, any>;
    expect(cap.redaction_status).toBe('complete'); // never reset
    expect(cap.public_file).toBe('public-1');
    expect(typeof cap.manifest_changed_after_redaction_at).toBe('string');

    await sc.overrideRedaction('r1', 'retry', 'clerk');
    const after = records.r1.metadata.capture as Record<string, any>;
    expect(after.redaction_status).toBe('pending');
    expect(after.manifest_changed_after_redaction_at).toBeNull();
  });
});

describe('staff media-job routes', () => {
  let roleDir: string;
  let server: Server;
  let base: string;
  let role = 'admin';
  const controller = {
    getMediaJobStates: vi.fn(),
    retryTranscription: vi.fn(),
    overrideRedaction: vi.fn(),
  } as any;

  beforeAll(async () => {
    roleDir = mkdtempSync(path.join(os.tmpdir(), 'bb-route-media-jobs-'));
    // storage:manage is granted by the shipped roles.yml, not the built-in
    // fallback: a minimal roles file in the temp dir.
    mkdirSync(path.join(roleDir, '.civic'));
    writeFileSync(
      path.join(roleDir, '.civic', 'roles.yml'),
      [
        'roles:',
        '  admin:',
        '    name: Administrator',
        '    permissions: [storage:manage]',
        '  public:',
        '    name: Public',
        '    permissions: [records:view]',
        'role_hierarchy:',
        '  admin: []',
        '  public: []',
        '',
      ].join('\n')
    );
    initializeRoleManager(roleDir);
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = { id: 7, username: 'op-1', role };
      next();
    });
    app.use('/sessions', createSessionsRouter(controller, logger));
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(roleDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    role = 'admin';
    controller.getMediaJobStates.mockReset();
    controller.retryTranscription.mockReset();
  });

  const retry = (body: unknown = { action: 'retry' }) =>
    fetch(`${base}/sessions/records/r1/transcription`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('GET media-jobs returns the states; 503 without a queue', async () => {
    controller.getMediaJobStates.mockResolvedValueOnce([
      { kind: 'transcription', state: 'needs_attention', attempts: 5 },
    ]);
    let res = await fetch(`${base}/sessions/records/r1/media-jobs`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      data: { jobs: [{ kind: 'transcription', state: 'needs_attention' }] },
    });
    controller.getMediaJobStates.mockResolvedValueOnce(null);
    res = await fetch(`${base}/sessions/records/r1/media-jobs`);
    expect(res.status).toBe(503);
  });

  it('POST transcription retry: 200, the actor is the signed-in user', async () => {
    controller.retryTranscription.mockResolvedValue(1);
    const res = await retry();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      data: { rearmed: 1 },
    });
    expect(controller.retryTranscription).toHaveBeenCalledWith('r1', 'op-1');
  });

  it.each([
    ['Session record not found: r1', 404],
    ['Transcription for r1 is not retryable (state: queued)', 409],
    ['Media-job queue unavailable', 503],
    ['database is locked', 500],
  ])('maps "%s" to %i', async (message, status) => {
    controller.retryTranscription.mockRejectedValue(new Error(message));
    const res = await retry();
    expect(res.status).toBe(status);
    const json = await res.json();
    if (status === 500) {
      expect(json.error.message).toBe('Failed to retry the transcription');
    }
  });

  it('a refused manual publish is a 409 with its code', async () => {
    controller.overrideRedaction.mockRejectedValueOnce(
      new PublishRefusedError('NOTHING_PUBLIC')
    );
    const res = await fetch(`${base}/sessions/records/r1/redaction`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'publish_public' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      success: false,
      error: {
        code: 'NOTHING_PUBLIC',
        message: expect.stringContaining('nothing to publish'),
      },
    });
  });

  it('400 for another action; 403 without storage:manage', async () => {
    expect((await retry({ action: 'publish' })).status).toBe(400);
    role = 'public';
    expect((await retry()).status).toBe(403);
    expect((await fetch(`${base}/sessions/records/r1/media-jobs`)).status).toBe(
      403
    );
    expect(controller.retryTranscription).not.toHaveBeenCalled();
  });
});
