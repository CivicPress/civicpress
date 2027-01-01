import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import path from 'path';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import {
  RecordSchemaBuilder,
  setModuleResolver,
} from '../../core/dist/records/record-schema-builder.js';
import { ModuleResolver } from '../../core/dist/modules/module-resolver.js';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
  type APITestContext,
} from '../fixtures/test-setup';

await setupGlobalTestEnvironment();

const SYSTEM_USER = { id: 1, username: 'system', role: 'admin' };
const GAP = {
  at: 840,
  wall_start: '2026-06-01T20:14:00.000Z',
  wall_end: '2026-06-01T20:52:00.000Z',
  reason: 'closed',
  recorded: false,
};

/** The closed periods of a meeting are public with its record, never before. */
describe('closed periods of a session record', () => {
  let context: APITestContext;

  beforeEach(async () => {
    context = await createAPITestContext();
    setModuleResolver(new ModuleResolver(path.join(process.cwd(), 'modules')));
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);
    RecordSchemaBuilder.clearCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    RecordSchemaBuilder.clearCache();
    await cleanupAPITestContext(context);
  });

  const session = async (status: string) => {
    const rm = context.civic.getRecordManager();
    const { id } = await rm.createRecord(
      {
        title: `Meeting ${status}`,
        type: 'session',
        status,
        content: '# Meeting',
        metadata: {},
      },
      SYSTEM_USER
    );
    await rm.mergeCapture(id, { device: 'box-1', gaps: [GAP] }, SYSTEM_USER);
    return id as string;
  };
  const anonymous = (url: string) => request(context.api.getApp()).get(url);

  it('an anonymous reader sees them on a public record only', async () => {
    const open = await anonymous(
      `/api/v1/records/${await session('published')}`
    );
    expect(open.status).toBe(200);
    expect(open.body.data.metadata.capture.gaps).toEqual([GAP]);

    const id = await session('draft');
    for (const url of [
      `/api/v1/records/${id}`,
      `/api/v1/records/${id}/frontmatter`,
      '/api/v1/records?type=session&limit=200',
    ]) {
      const res = await anonymous(url);
      expect(JSON.stringify(res.body)).not.toContain(id);
    }
    expect((await anonymous(`/api/v1/records/${id}`)).status).toBe(404);
  });
});
