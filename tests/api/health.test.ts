import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fsp } from 'fs';
import request from 'supertest';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
} from '../fixtures/test-setup';

// Setup global test environment
await setupGlobalTestEnvironment();

describe('Health API', () => {
  let context: any;

  beforeEach(async () => {
    // The detailed health checks the free disk against the D3 watermarks;
    // report a half-full disk so the result does not depend on the machine
    // running the tests (a 97 %-full laptop made these fail).
    vi.spyOn(fsp, 'statfs').mockResolvedValue({
      bsize: 4096,
      blocks: 1_000_000,
      bavail: 500_000,
    } as any);
    context = await createAPITestContext();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupAPITestContext(context);
  });

  it('should return health status', async () => {
    const response = await request(context.api.getApp())
      .get('/api/v1/health')
      .expect(200);

    expect(response.body.data.status).toBe('healthy');
    expect(response.body.data.timestamp).toBeDefined();
    expect(response.body.data.uptime).toBeDefined();
    expect(response.body.data.environment).toBeDefined();
  });

  it('should return detailed health status', async () => {
    const response = await request(context.api.getApp())
      .get('/api/v1/health/detailed')
      .expect(200);

    expect(response.body.data.status).toBe('healthy');
    expect(response.body.data.timestamp).toBeDefined();
    expect(response.body.data.uptime).toBeDefined();
    expect(response.body.data.memory).toBeDefined();
    expect(response.body.data.version).toBeDefined();
    expect(response.body.data.platform).toBeDefined();
    expect(response.body.data.arch).toBeDefined();
    expect(response.body.data.pid).toBeDefined();
    // P0-E: dependency checks — a real database write and the instance's disk.
    expect(response.body.data.checks.database.status).toBe('ok');
    expect(
      response.body.data.checks.disk.map((d: { label: string }) => d.label)
    ).toEqual(expect.arrayContaining(['data']));
    expect(response.body.data.problems).toEqual([]);
  });

  it('should test validation error logging', async () => {
    const response = await request(context.api.getApp())
      .post('/api/v1/health/test-error')
      .send({ errorType: 'validation' })
      .expect(400);

    expect(response.body.error.message).toBe('Validation error test');
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('should test not found error logging', async () => {
    const response = await request(context.api.getApp())
      .post('/api/v1/health/test-error')
      .send({ errorType: 'not_found' })
      .expect(404);

    expect(response.body.error.message).toBe('Not found error test');
    expect(response.body.error.code).toBe('NOT_FOUND_ERROR');
  });

  it('should test server error logging', async () => {
    const response = await request(context.api.getApp())
      .post('/api/v1/health/test-error')
      .send({ errorType: 'server_error' })
      .expect(500);

    expect(response.body.error.message).toBe('Server error test');
    expect(response.body.error.code).toBe('TEST_ERROR');
  });

  it('should test generic error logging', async () => {
    const response = await request(context.api.getApp())
      .post('/api/v1/health/test-error')
      .send({ errorType: 'generic' })
      .expect(500);

    expect(response.body.error.message).toBe('Generic error test');
    expect(response.body.error.code).toBe('TEST_ERROR');
  });
});
