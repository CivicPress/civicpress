/** Shared set-up for the room screen tests. Not a test file. */
import { mkdtempSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseService } from '@civicpress/core';
import { DeviceEventModel } from '../../models/device-event.js';
import { DisplaySettingsModel } from '../../models/display-settings.js';
import { DeviceConnectionTracker } from '../../services/device-connection-tracker.js';
import { DeviceManager } from '../../services/device-manager.js';
import { DisplayImageStore } from '../../services/display-image.js';
import { DisplayService } from '../../services/display-service.js';
import { runMigrationFile } from '../../storage/migration-runner.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as any;

const MIGRATIONS = [
  '001_initial_schema',
  '002_enrollment_codes',
  '003_add_active_sources_pip',
  '004_add_device_public_key',
  '010_display_settings',
];

/**
 * The real service, models and connection tracker on a database in a temp
 * folder; only the command channel is played: `sent` is what the boxes got,
 * and `answer` decides what they say.
 */
export async function displayFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'bb-display-'));
  const db = new DatabaseService({
    type: 'sqlite',
    sqlite: { file: join(dir, 'test.db') },
  });
  await db.initialize();
  for (const name of MIGRATIONS) {
    await runMigrationFile(
      db,
      join(__dirname, `../../storage/migrations/${name}.sql`),
      name,
      quiet
    );
  }
  const devices = new DeviceManager(db, quiet);
  const tracker = new DeviceConnectionTracker(
    devices,
    new DeviceEventModel(db, quiet),
    quiet
  );
  const imagesDir = join(dir, 'display-images');
  const f = {
    dir,
    db,
    devices,
    tracker,
    now: 1_800_000_000_000,
    sent: [] as Array<{ deviceId: string; action: string; payload: any }>,
    answer: ((payload: any) => ({
      success: true,
      ack: { payload: { applied_revision: payload.revision, image: 'ok' } },
    })) as (payload: any) => any,
    settings: new DisplaySettingsModel(db),
    service: null as unknown as DisplayService,
    imageFiles: () => readdir(imagesDir).catch(() => [] as string[]),
    /** A registered box, by default one with a room screen. */
    async addDevice(name: string, capabilities: object = { display: 1 }) {
      const { deviceUuid, enrollmentCode } = await devices.enrollDevice({
        name,
      });
      return devices.registerDevice({
        deviceUuid,
        enrollmentCode,
        name,
        capabilities: capabilities as any,
      });
    },
    /** The box connects and says what it can do. */
    async connect(id: string, capabilities: object = { display: 1 }) {
      await tracker.registerConnection(id, `client-${id}-${f.now}`);
      await f.service.onConnected(id, { capabilities });
    },
    async report(id: string, display: object = {}) {
      await f.service.onStatus(id, {
        display: {
          connected: true,
          resolution: '1920x1080',
          state: 'waiting',
          applied_revision: 0,
          image_sha256: null,
          error: null,
          ...display,
        },
      });
    },
    async close() {
      await db.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
  f.service = new DisplayService({
    settings: f.settings,
    images: new DisplayImageStore(imagesDir),
    devices,
    tracker,
    commands: {
      executeCommand: async (request: any) => {
        f.sent.push(request);
        return f.answer(request.payload);
      },
    } as any,
    language: () => 'en',
    now: () => f.now,
  });
  return f;
}
export type DisplayFixture = Awaited<ReturnType<typeof displayFixture>>;
