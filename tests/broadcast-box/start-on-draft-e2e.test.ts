/**
 * S1 (UI test 2026-12-28): record into the agenda the clerk wrote first.
 *
 * The agenda is written in the editor, so it exists only in `record_drafts`.
 * `startSession` accepted such a record, but everything that writes the
 * recording onto it — upload finalize (`linkFileToSession`), the device
 * manifest, redaction, transcription — reads the `records` table, so the
 * video never reached it. Against a REAL CivicPress (tmpdir instance, its own
 * git repo), with the device faked at the controller's edge:
 *   draft agenda → startSession → linkFileToSession
 *     → the record has its capture, its agenda body, its title and links,
 *       is still a draft, and the draft row is gone.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';

import { CivicPress } from '@civicpress/core';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import {
  RecordSchemaBuilder,
  setModuleResolver,
} from '../../core/dist/records/record-schema-builder.js';
import { ModuleResolver } from '../../core/dist/modules/module-resolver.js';
import { startInProcessBroadcastBox } from '../../modules/api/src/broadcast-box-bootstrap.js';

const MODULES_ROOT = path.join(process.cwd(), 'modules');
const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as any;

const AGENDA = '# Agenda\n\n1. Opening\n2. Budget 2027';

describe('recording into a draft agenda (real CivicPress)', () => {
  let testDir: string;
  let civic: any;
  let db: any;
  let recordManager: any;
  let bbMount: { started: boolean; stop: () => void } | null = null;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-start-draft-e2e-'));
    await fs.mkdir(path.join(testDir, '.system-data'), { recursive: true });
    await fs.mkdir(path.join(testDir, '.civic'), { recursive: true });
    await fs.mkdir(path.join(testDir, 'records'), { recursive: true });
    execSync('git init', { cwd: testDir, stdio: 'ignore' });
    execSync('git config user.name "Test"', { cwd: testDir, stdio: 'ignore' });
    execSync('git config user.email "t@e.com"', {
      cwd: testDir,
      stdio: 'ignore',
    });

    civic = new CivicPress({
      dataDir: testDir,
      systemDataDir: path.join(testDir, '.system-data'),
      database: {
        type: 'sqlite',
        sqlite: { file: path.join(testDir, '.system-data', 'test.db') },
      },
    });
    await civic.initialize();
    db = civic.getDatabaseService();
    recordManager = civic.getRecordManager();

    setModuleResolver(new ModuleResolver(MODULES_ROOT));
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);
    RecordSchemaBuilder.clearCache();
  });

  afterEach(async () => {
    try {
      bbMount?.stop();
    } catch {
      /* ignore */
    }
    bbMount = null;
    vi.restoreAllMocks();
    RecordSchemaBuilder.clearCache();
    try {
      await civic?.shutdown();
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 200));
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  });

  it('lands the recording on the agenda record and keeps the agenda', async () => {
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    bbMount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(bbMount.started).toBe(true);
    const controller: any = civic
      .getContainer()
      .resolve('broadcastBoxSessionController');

    // Who wrote it: the editor stores the user id in created_by.
    const authorId = await db.createUser({
      username: 'agnes',
      role: 'editor',
      name: 'Agnes Roy',
      email: 'agnes@example.org',
    });

    // The agenda, as the editor saves it: a record_drafts row only.
    const id = 'record-agenda-e2e';
    await db.createDraft({
      id,
      title: 'Council, 12 January',
      type: 'session',
      status: 'draft',
      workflow_state: 'draft',
      markdown_body: AGENDA,
      metadata: JSON.stringify({ location: 'Council room' }),
      linked_records: JSON.stringify([
        { id: 'meeting-x', type: 'meeting', description: 'Meeting' },
      ]),
      author: 'agnes',
      created_by: String(authorId),
    });
    expect(await recordManager.getRecord(id)).toBeNull();

    // A real device row (the sessions table has a foreign key to it), seen
    // as active, connected and idle, that acks start_session.
    const deviceManager = civic
      .getContainer()
      .resolve('broadcastBoxDeviceManager');
    const enrollment = await deviceManager.enrollDevice({ name: 'Cam' });
    const device = await deviceManager.registerDevice({
      deviceUuid: enrollment.deviceUuid,
      enrollmentCode: enrollment.enrollmentCode,
      name: 'Cam',
    });
    const deviceId = device.id;
    controller.deviceManager = {
      getDevice: async (d: string) => ({
        ...(await deviceManager.getDevice(d)),
        status: 'active',
      }),
    };
    controller.connectionTracker = {
      isConnected: () => true,
      getConnectionState: () => ({ state: { status: 'idle' } }),
      updateDeviceState: () => {},
    };
    controller.deviceCommandService = {
      executeCommand: async () => ({ success: true }),
    };

    const session = await controller.startSession(
      { deviceId, civicpressSessionId: id, metadata: {} },
      { refuseIfRecorded: true }
    );
    expect(session.status).toBe('recording');
    expect(session.metadata.title).toBe('Council, 12 January');

    // A second start into the same record is refused while it records.
    await expect(
      controller.startSession(
        { deviceId, civicpressSessionId: id, metadata: {} },
        { refuseIfRecorded: true }
      )
    ).rejects.toThrow('already being recorded');

    // The recording lands (what upload finalize does).
    await controller.linkFileToSession(session.id, 'raw-file-1');

    const rec = await recordManager.getRecord(id);
    expect(rec).not.toBeNull();
    expect(rec.status).toBe('draft');
    expect(rec.title).toBe('Council, 12 January');
    expect(rec.content).toContain('2. Budget 2027');
    expect(rec.metadata.location).toBe('Council room');
    expect(rec.metadata.capture).toMatchObject({
      av_file: 'raw-file-1',
      redaction_status: 'pending',
    });
    expect(rec.linkedRecords).toEqual([
      { id: 'meeting-x', type: 'meeting', description: 'Meeting' },
    ]);
    // The person who wrote the agenda stays its author, as on publish.
    expect(rec.metadata.authorId).toBe(authorId);
    expect(rec.metadata.authorEmail).toBe('agnes@example.org');
    expect(rec.authors?.[0]).toMatchObject({
      username: 'agnes',
      role: 'editor',
      name: 'Agnes Roy',
    });
    // No draft row left to overwrite the capture when it is published.
    expect(await db.getDraft(id)).toBeNull();
  }, 30000);
});
