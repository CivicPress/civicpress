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

/**
 * S4 (2026-12-28): an instance created before S4 keeps its own storage.yml,
 * where `recordings`, `transcripts` and `sessions` are still `public`. Returns
 * the storage module's sentence naming them, or null. Reads the file directly
 * rather than through `loadConfig()`, which logs.
 */
export function collectPublicRecordFolders(
  systemDataDir?: string
): string | null {
  const dir = systemDataDir ?? CentralConfigManager.getSystemDataDir();
  const file = path.join(dir, 'storage.yml');
  if (!fs.existsSync(file)) return null;
  const parsed = yaml.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object') return null;
  return new StorageConfigManager(dir).describePublicRecordFolders(parsed);
}

export function storageChecks(
  conflict: string | null,
  publicRecordFolders: string | null = null
): EnvCheck[] {
  const checks: EnvCheck[] = [];
  if (conflict) {
    checks.push({
      label: 'Storage location',
      status: 'warn',
      detail: 'storage.yml names two different places',
      hint: conflict,
    });
  }
  if (publicRecordFolders) {
    checks.push({
      label: 'Record file access',
      status: 'warn',
      detail: 'record-file folders are public in storage.yml',
      hint: publicRecordFolders,
    });
  }
  return checks;
}
