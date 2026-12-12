/** `civic doctor` — storage.yml naming two different places. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import {
  collectStoragePathConflict,
  storageChecks,
} from '../storage-status.js';

let dir: string;
const write = (backend: string, local: string) =>
  writeFileSync(
    path.join(dir, 'storage.yml'),
    `backend:\n  type: local\n  path: ${backend}\nproviders:\n  local:\n    type: local\n    enabled: true\n    path: ${local}\n`
  );

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'civic-storage-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('collectStoragePathConflict', () => {
  it('is null without a storage.yml', () => {
    expect(collectStoragePathConflict(dir)).toBeNull();
  });

  it('is null when both settings name the same place', () => {
    write('/srv/files', '/srv/files');
    expect(collectStoragePathConflict(dir)).toBeNull();
  });

  it('says which one is used when they differ', () => {
    write('/mnt/big-disk', '/srv/files');
    const message = collectStoragePathConflict(dir);
    expect(message).toContain('providers.local.path (/srv/files)');
    expect(message).toContain('backend.path (/mnt/big-disk)');
  });

  it('is null for an empty file', () => {
    writeFileSync(path.join(dir, 'storage.yml'), '');
    expect(collectStoragePathConflict(dir)).toBeNull();
  });
});

describe('storageChecks', () => {
  it('adds nothing when there is no conflict', () => {
    expect(storageChecks(null)).toEqual([]);
  });

  it('warns and carries the explanation as the hint', () => {
    const [check] = storageChecks('files are stored under X; Y is not used');
    expect(check?.status).toBe('warn');
    expect(check?.label).toBe('Storage location');
    expect(check?.hint).toContain('not used');
  });
});
