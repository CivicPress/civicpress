/** Shared fixtures for the media-job queue tests (P1-C). Not a test file. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseService } from '@civicpress/core';

export async function applyMigration008(db: DatabaseService): Promise<void> {
  const sql = readFileSync(
    join(__dirname, '../../storage/migrations/008_media_jobs.sql'),
    'utf-8'
  )
    .split('\n')
    .map((l) => {
      const i = l.indexOf('--');
      return i >= 0 ? l.slice(0, i) : l;
    })
    .join('\n');
  for (const stmt of sql.split(';')) {
    if (stmt.trim()) await db.getAdapter().execute(stmt);
  }
}

/** statfs reporting `usedPercent` of a 100 GB disk. */
export function fakeStatfs(usedPercent: () => number) {
  const blocks = 100 * 1024 * 1024; // 1 KiB blocks → 100 GiB
  return async () => ({
    bsize: 1024,
    blocks,
    bavail: Math.floor((blocks * (100 - usedPercent())) / 100),
  });
}
