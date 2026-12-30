/**
 * BroadcastBox Phase 5 — 4b: mount the broadcast-box module into a running API.
 *
 * Proves the module is no longer dead-exported: startInProcessBroadcastBox runs
 * its container-based registration hooks (DI services + SQL migrations) against
 * a REAL CivicPress, mounts the device/session routers onto an Express app, and
 * the public device-registration endpoint is reachable and validating.
 *
 * Core registers a storage service in this fixture, so the uploads router is
 * mounted here too; the test that needs an instance without storage makes the
 * upload processor unresolvable itself, and the bootstrap then omits the
 * uploads router gracefully (resolveOptional). The device path is what 4b
 * wires; the full upload→capture→worker chain is covered by upload-e2e.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';

import { CivicPress } from '@civicpress/core';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import { startInProcessBroadcastBox } from '../../modules/api/src/broadcast-box-bootstrap.js';
import { notFoundHandler } from '../../modules/api/src/middleware/not-found.js';

const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as any;

describe('broadcast-box in-process mount (real CivicPress)', () => {
  let testDir: string;
  let civic: any;
  let mount: { started: boolean; stop: () => void } | null = null;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-mount-e2e-'));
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
      // Explicit, not inferred. `resolveSystemDataDir` falls back to
      // `dirname(dataDir)` as the instance root, and `dataDir` here is a bare
      // mkdtemp directory — so the root resolved to the SHARED `/tmp` and this
      // instance's secrets, storage and DB landed in `/tmp/.system-data`:
      // outside the tree teardown removes, and shared with every other test and
      // concurrent run on the machine. This is the path the file already
      // assumes for its own sqlite file.
      systemDataDir: path.join(testDir, '.system-data'),
      database: {
        type: 'sqlite',
        sqlite: { file: path.join(testDir, '.system-data', 'test.db') },
      },
    });
    await civic.initialize();

    // The mount gate reads the config `modules:` list.
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);
  });

  afterEach(async () => {
    try {
      mount?.stop();
    } catch {
      /* ignore */
    }
    mount = null;
    vi.restoreAllMocks();
    try {
      await civic?.shutdown();
    } catch {
      /* ignore */
    }
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  });

  it('mounts services + device routes; the public registration endpoint validates', async () => {
    const app = express();
    app.use(express.json());

    mount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(mount.started).toBe(true);

    // The device self-registration endpoint is public (no token) and validates
    // its body — an empty body is rejected with 400, proving the router + its
    // validation chain are wired onto the app.
    const res = await request(app)
      .post('/api/v1/broadcast-box/devices')
      .send({})
      .set('Content-Type', 'application/json');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('does not mount when broadcast-box is absent from config modules:', async () => {
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([]);
    const app = express();
    app.use(express.json());

    mount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(mount.started).toBe(false);

    // No router mounted → the path 404s.
    const res = await request(app)
      .post('/api/v1/broadcast-box/devices')
      .send({});
    expect(res.status).toBe(404);
  });

  // Regression guard for the middleware-ordering bug in modules/api/src/index.ts:
  // the catch-all `notFoundHandler` was registered in initialize() (before
  // listen()), but broadcast-box mounts its routers in start() (after listen()).
  // Express matches middleware in registration order, so the 404 handler shadowed
  // EVERY device/session/upload route on the real server — the routes returned 404
  // instead of running. The fix registers notFoundHandler LAST (after the
  // post-listen mounts). These two tests pin the ordering contract with the REAL
  // notFoundHandler + the real mount hook.
  it('does NOT shadow broadcast-box routes when the 404 handler is registered AFTER the mount (the fix)', async () => {
    const app = express();
    app.use(express.json());

    // Correct order: mount the module's routers FIRST …
    mount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(mount.started).toBe(true);
    // … THEN the catch-all 404 (as start() now does after startBroadcastBox()).
    app.use(notFoundHandler);

    // The device route is reachable → its validation runs (400), not the 404.
    const res = await request(app)
      .post('/api/v1/broadcast-box/devices')
      .send({});
    expect(res.status).toBe(400);
  });

  // Device-token renewal (POST /device-token/renew) is mounted outside the
  // uploads block, so it exists even when storage (and with it the uploads
  // router) is absent: an unauthenticated call gets the device middleware's
  // 401, not the 404.
  it('with the module mounted but storage absent, the renew path answers 401 (not 404), no-store', async () => {
    // Core registers a storage service in this fixture, so the uploads router
    // would mount. Make the upload processor unavailable, as on an instance
    // without storage: the bootstrap then omits the uploads router.
    const container = civic.getContainer();
    const realResolve = container.resolve.bind(container);
    vi.spyOn(container, 'resolve').mockImplementation(((
      key: string,
      ...rest: unknown[]
    ) => {
      if (key === 'broadcastBoxUploadProcessor') {
        throw new Error('storage is not available');
      }
      return realResolve(key, ...rest);
    }) as any);

    const app = express();
    app.use(express.json());
    mount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(mount.started).toBe(true);
    app.use(notFoundHandler);

    // Storage really is absent: the uploads router was omitted.
    const upload = await request(app)
      .post('/api/v1/broadcast-box/uploads')
      .send({});
    expect(upload.status).toBe(404);

    const res = await request(app)
      .post('/api/v1/broadcast-box/device-token/renew')
      .send({});
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: false,
      error: { message: expect.any(String), code: 'UNAUTHENTICATED' },
    });
  });

  // What the firmware relies on to recognise a server that does not offer
  // renewal: the API's JSON 404 with error.code NOT_FOUND and NO success field.
  it('with the module absent, the renew path answers the JSON 404 NOT_FOUND without a success field', async () => {
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([]);
    const app = express();
    app.use(express.json());
    mount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(mount.started).toBe(false);
    app.use(notFoundHandler);

    const res = await request(app)
      .post('/api/v1/broadcast-box/device-token/renew')
      .set('Authorization', 'Bearer not-a-real-token')
      .send({});
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect('success' in res.body).toBe(false);
  });

  it('reproduces the bug: a 404 handler registered BEFORE the mount shadows the routes', async () => {
    const app = express();
    app.use(express.json());

    // Wrong order (the original bug): catch-all 404 before the module mounts.
    app.use(notFoundHandler);
    mount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
    });
    expect(mount.started).toBe(true);

    // The device route is shadowed by the earlier catch-all → 404, never 400.
    const res = await request(app)
      .post('/api/v1/broadcast-box/devices')
      .send({});
    expect(res.status).toBe(404);
  });
});
