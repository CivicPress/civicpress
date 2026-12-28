/**
 * BroadcastBox must store recordings where storage.yml says.
 *
 * The storage service is registered with DEFAULT settings and only reads
 * storage.yml when something initializes it. Storage routes and the
 * transcription worker do; the broadcast-box mount did not. So on an instance
 * without transcription, a recording uploaded before any storage route had
 * been called was written under the default `.system-data/storage` — and then
 * could not be found once the configured location took over. Seen for real on
 * the 2026-12-11 hardware test (first recording after an API start).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import express from 'express';

import { CivicPress } from '@civicpress/core';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import { startInProcessBroadcastBox } from '../../modules/api/src/broadcast-box-bootstrap.js';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} } as any;

describe('broadcast-box mount applies storage.yml before any upload', () => {
  let testDir: string;
  let configuredStorage: string;
  let civic: any;
  let mount: { started: boolean; stop: () => void } | null = null;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-storage-cfg-'));
    configuredStorage = path.join(testDir, 'configured-storage');
    await fs.mkdir(path.join(testDir, '.system-data'), { recursive: true });
    await fs.mkdir(path.join(testDir, '.civic'), { recursive: true });
    await fs.mkdir(path.join(testDir, 'records'), { recursive: true });
    await fs.writeFile(
      path.join(testDir, '.system-data', 'storage.yml'),
      [
        'backend:',
        '  type: local',
        `  path: ${configuredStorage}`,
        'active_provider: local',
        'providers:',
        '  local:',
        '    type: local',
        '    enabled: true',
        `    path: ${configuredStorage}`,
        '',
      ].join('\n')
    );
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

  it('the storage service uses the configured location as soon as the module is mounted', async () => {
    const storage: any = civic.getService('storage');
    // Precondition — the reason this test exists: nothing has applied the
    // file yet, the service still holds the registration defaults.
    expect(storage._initialized).toBeFalsy();
    expect(storage.config.providers.local.path).toBe('storage');

    mount = await startInProcessBroadcastBox(civic, express(), silentLogger, {
      enabled: true,
    });

    expect(mount.started).toBe(true);
    expect(storage._initialized).toBe(true);
    expect(storage.config.providers.local.path).toBe(configuredStorage);
    // The raw-recordings folder exists where the file said, and nothing was
    // created at the default location.
    await expect(
      fs.stat(path.join(configuredStorage, 'recordings_raw'))
    ).resolves.toBeTruthy();
    await expect(
      fs.stat(path.join(testDir, '.system-data', 'storage'))
    ).rejects.toThrow();
  });
});
