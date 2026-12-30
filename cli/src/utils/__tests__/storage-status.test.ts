/** `civic doctor` — storage.yml naming two different places. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import {
  collectPublicRecordFolders,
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

// S4 (2026-12-28): an instance born before S4 has its own storage.yml with the
// record-file folders still `public`. The read gate already refuses a draft's
// files there, but doctor says so, so the operator can close the folders.
describe('collectPublicRecordFolders', () => {
  const writeFolders = (folders: Record<string, string>) =>
    writeFileSync(
      path.join(dir, 'storage.yml'),
      'folders:\n' +
        Object.entries(folders)
          .map(
            ([name, access]) =>
              `  ${name}:\n    path: ${name}\n    access: ${access}\n`
          )
          .join('')
    );

  it('is null without a storage.yml', () => {
    expect(collectPublicRecordFolders(dir)).toBeNull();
  });

  it('is null when the record-file folders are not public', () => {
    writeFolders({
      recordings: 'authenticated',
      transcripts: 'authenticated',
      sessions: 'authenticated',
      public: 'public',
      icons: 'public',
    });
    expect(collectPublicRecordFolders(dir)).toBeNull();
  });

  it('names the folders an old storage.yml still marks public', () => {
    writeFolders({
      recordings: 'public',
      transcripts: 'public',
      sessions: 'authenticated',
    });
    const message = collectPublicRecordFolders(dir);
    expect(message).toContain('recordings');
    expect(message).toContain('transcripts');
    expect(message).not.toContain('sessions');
  });
});

describe('storageChecks with public record folders', () => {
  it('warns with the explanation as the hint', () => {
    const checks = storageChecks(null, 'storage.yml: recordings is public');
    expect(checks).toHaveLength(1);
    expect(checks[0]?.status).toBe('warn');
    expect(checks[0]?.label).toBe('Record file access');
    expect(checks[0]?.hint).toContain('recordings');
  });

  it('reports both problems side by side', () => {
    expect(storageChecks('two places', 'public folders')).toHaveLength(2);
  });
});
