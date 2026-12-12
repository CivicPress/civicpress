import * as fs from 'fs';
import * as path from 'path';
import { CentralConfigManager } from '@civicpress/core';
import { StorageConfigManager } from '@civicpress/storage';
import yaml from 'yaml';
import type { EnvCheck } from './env-status.js';

/**
 * `storage.yml` has two places that look like "where files go": the old
 * `backend.path` at the top, and `providers.<active>.path`, which is the one
 * in use. Returns a sentence when they point at different places — an edit to
 * `backend.path` alone silently does nothing — or null.
 *
 * Reads the file directly rather than through `loadConfig()`, which logs.
 */
export function collectStoragePathConflict(
  systemDataDir?: string
): string | null {
  const dir = systemDataDir ?? CentralConfigManager.getSystemDataDir();
  const file = path.join(dir, 'storage.yml');
  if (!fs.existsSync(file)) return null;
  const parsed = yaml.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object') return null;
  return new StorageConfigManager(dir).describeLocalPathConflict(parsed);
}

export function storageChecks(conflict: string | null): EnvCheck[] {
  if (!conflict) return [];
  return [
    {
      label: 'Storage location',
      status: 'warn',
      detail: 'storage.yml names two different places',
      hint: conflict,
    },
  ];
}
