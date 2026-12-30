/**
 * Unit Tests for Orphaned File Cleaner
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { StorageDatabaseService } from '../types/storage.types.js';
import { OrphanedFileCleaner } from '../cleanup/orphaned-file-cleaner.js';
import { PART_SUFFIX } from '../cloud-uuid-storage/internals.js';
import { Logger } from '@civicpress/core';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

// Mock database service
class MockDatabaseService {
  private files: Map<string, any> = new Map();

  async getAllStorageFiles(): Promise<any[]> {
    return Array.from(this.files.values());
  }

  async deleteStorageFile(id: string): Promise<boolean> {
    return this.files.delete(id);
  }

  addFile(file: any): void {
    this.files.set(file.id, file);
  }

  clear(): void {
    this.files.clear();
  }
}

describe('OrphanedFileCleaner', () => {
  let cleaner: OrphanedFileCleaner;
  let databaseService: MockDatabaseService;
  let mockLogger: Logger;
  let testDataDir: string;
  let config: any;

  beforeEach(async () => {
    mockLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as any;

    databaseService = new MockDatabaseService();

    testDataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'civicpress-orphan-test-')
    );
    const storageDir = path.join(testDataDir, 'storage');
    await fs.mkdir(path.join(storageDir, 'public'), { recursive: true });

    config = {
      providers: {
        local: {
          type: 'local',
          path: storageDir,
        },
      },
    };

    cleaner = new OrphanedFileCleaner(
      databaseService as unknown as StorageDatabaseService,
      config,
      null, // s3Client
      null, // azureContainerClient
      mockLogger
    );
  });

  // Two tests below mkdtemp their own root instead of using testDataDir.
  const extraDirs: string[] = [];

  afterEach(async () => {
    // This suite mkdtemp'd a data dir per test and removed none, so every run
    // left them in os.tmpdir() (60 across the three storage suites).
    for (const dir of [testDataDir, ...extraDirs.splice(0)]) {
      if (!dir) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe('findOrphanedFiles', () => {
    it('should find files in storage but not in database', async () => {
      // Create a file in storage but not in database
      const orphanPath = path.join(
        testDataDir,
        'storage',
        'public',
        'orphan.txt'
      );
      await fs.writeFile(orphanPath, 'orphan content');

      const orphaned = await cleaner.findOrphanedFiles('local');

      expect(orphaned.length).toBeGreaterThan(0);
      const orphan = orphaned.find((f) => f.type === 'in_storage');
      expect(orphan).toBeDefined();
      expect(orphan?.type).toBe('in_storage');
      expect(orphan?.path).toContain('orphan.txt');
    });

    it('should find files in database but not in storage', async () => {
      // Add file to database but don't create in storage
      databaseService.addFile({
        id: 'db-only-id',
        folder: 'public',
        provider_path: path.join(
          testDataDir,
          'storage',
          'public',
          'db-only.txt'
        ),
        size: 100,
      });

      const orphaned = await cleaner.findOrphanedFiles('local');

      expect(orphaned.length).toBeGreaterThan(0);
      const orphan = orphaned.find((f) => f.type === 'in_database');
      expect(orphan).toBeDefined();
      expect(orphan?.type).toBe('in_database');
      expect(orphan?.id).toBe('db-only-id');
    });

    it('should find mismatched paths', async () => {
      // Create file in storage
      const storagePath = path.join(
        testDataDir,
        'storage',
        'public',
        'mismatch.txt'
      );
      await fs.writeFile(storagePath, 'content');

      // Add file to database with different path
      databaseService.addFile({
        id: 'mismatch-id',
        folder: 'public',
        provider_path: path.join(
          testDataDir,
          'storage',
          'public',
          'different.txt'
        ),
        size: 100,
      });

      const orphaned = await cleaner.findOrphanedFiles('local');

      // Should find both the orphan in storage and the mismatch
      expect(orphaned.length).toBeGreaterThan(0);
    });

    it('should return empty array when no orphans', async () => {
      // Create file in storage
      const filePath = path.join(testDataDir, 'storage', 'public', 'valid.txt');
      await fs.writeFile(filePath, 'content');

      // Add matching file to database
      databaseService.addFile({
        id: 'valid-id',
        folder: 'public',
        provider_path: filePath,
        size: 7,
      });

      const orphaned = await cleaner.findOrphanedFiles('local');

      // Should not find any orphans (paths match)
      const actualOrphans = orphaned.filter(
        (f) =>
          f.type === 'in_storage' ||
          f.type === 'in_database' ||
          f.type === 'mismatched'
      );
      expect(actualOrphans.length).toBe(0);
    });

    it('should handle empty storage and database', async () => {
      const orphaned = await cleaner.findOrphanedFiles('local');
      expect(orphaned).toEqual([]);
    });
  });

  describe('cleanupOrphanedFiles', () => {
    it('should clean up orphaned files in dry-run mode', async () => {
      const orphanPath = path.join(
        testDataDir,
        'storage',
        'public',
        'dry-run-orphan.txt'
      );
      await fs.writeFile(orphanPath, 'content');

      const orphaned = await cleaner.findOrphanedFiles('local');
      const result = await cleaner.cleanupOrphanedFiles(orphaned, true); // dryRun = true

      expect(result.scanned).toBe(orphaned.length);
      expect(result.cleaned).toBeGreaterThan(0);
      expect(result.errors).toEqual([]);

      // File should still exist (dry run)
      const exists = await fs
        .access(orphanPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
    });

    it('should delete orphaned files in storage', async () => {
      const orphanPath = path.join(
        testDataDir,
        'storage',
        'public',
        'to-delete.txt'
      );
      await fs.writeFile(orphanPath, 'content');

      const orphaned = await cleaner.findOrphanedFiles('local');
      const storageOrphans = orphaned.filter((f) => f.type === 'in_storage');

      if (storageOrphans.length > 0) {
        const result = await cleaner.cleanupOrphanedFiles(
          storageOrphans,
          false
        );

        expect(result.cleaned).toBeGreaterThan(0);
        expect(result.errors).toEqual([]);

        // File should be deleted
        const exists = await fs
          .access(orphanPath)
          .then(() => true)
          .catch(() => false);
        expect(exists).toBe(false);
      }
    });

    it('should delete orphaned files from database', async () => {
      // Add file to database but don't create in storage
      databaseService.addFile({
        id: 'db-orphan-id',
        folder: 'public',
        provider_path: path.join(
          testDataDir,
          'storage',
          'public',
          'db-orphan.txt'
        ),
        size: 100,
      });

      const orphaned = await cleaner.findOrphanedFiles('local');
      const dbOrphans = orphaned.filter((f) => f.type === 'in_database');

      if (dbOrphans.length > 0) {
        const result = await cleaner.cleanupOrphanedFiles(dbOrphans, false);

        expect(result.cleaned).toBeGreaterThan(0);

        // File should be removed from database
        const file = await databaseService.getAllStorageFiles();
        expect(file.find((f) => f.id === 'db-orphan-id')).toBeUndefined();
      }
    });

    it('should handle cleanup errors gracefully', async () => {
      // Force deleteFromStorage to throw by referencing a provider that isn't
      // configured (orphaned-file-cleaner.ts:322 throws "Provider 'X' not
      // found"). The prior test used fs.remove on a non-existent path, but
      // fs-extra.remove is idempotent (silent on missing) — that path never
      // exercised the catch block at orphaned-file-cleaner.ts:170-181.
      const orphaned = [
        {
          id: undefined,
          path: '/nonexistent/path/file.txt',
          type: 'in_storage' as const,
          provider: 'unknown-provider',
        },
      ];

      const result = await cleaner.cleanupOrphanedFiles(orphaned, false);

      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0].file).toBe('/nonexistent/path/file.txt');
      expect(result.errors[0].error).toContain(
        "Provider 'unknown-provider' not found"
      );
    });

    it('should handle mismatched files', async () => {
      // Create file in storage
      const storagePath = path.join(
        testDataDir,
        'storage',
        'public',
        'mismatch.txt'
      );
      await fs.writeFile(storagePath, 'content');

      // Add file to database with different path
      databaseService.addFile({
        id: 'mismatch-id',
        folder: 'public',
        provider_path: path.join(
          testDataDir,
          'storage',
          'public',
          'different.txt'
        ),
        size: 100,
      });

      const orphaned = await cleaner.findOrphanedFiles('local');
      const mismatched = orphaned.filter((f) => f.type === 'mismatched');

      if (mismatched.length > 0) {
        const result = await cleaner.cleanupOrphanedFiles(mismatched, false);

        expect(result.cleaned).toBeGreaterThan(0);
        // Should delete from both storage and database
      }
    });
  });

  describe('reportOrphans', () => {
    it('leaves in-flight temp writes out but still reports an orphaned .part upload', async () => {
      const pub = path.join(testDataDir, 'storage', 'public');
      await fs.writeFile(path.join(pub, `rec.mp4${PART_SUFFIX}`), 'tmp');
      await fs.writeFile(path.join(pub, 'backup_abc.part'), 'user data');

      const report = await cleaner.reportOrphans('local');

      const paths = report.sample.map((s) => path.basename(s.path));
      expect(paths).toContain('backup_abc.part');
      expect(paths).not.toContain(`rec.mp4${PART_SUFFIX}`);
      expect(report.inStorage).toBe(1);
    });
  });

  describe('Error Handling', () => {
    it('should throw error for unknown provider', async () => {
      await expect(cleaner.findOrphanedFiles('unknown')).rejects.toThrow(
        "Provider 'unknown' not found"
      );
    });

    it('should handle database errors', async () => {
      const brokenDb = {
        getAllStorageFiles: vi.fn().mockRejectedValue(new Error('DB error')),
      };

      const brokenCleaner = new OrphanedFileCleaner(
        brokenDb as any,
        config,
        null,
        null,
        mockLogger
      );

      await expect(brokenCleaner.findOrphanedFiles('local')).rejects.toThrow(
        'DB error'
      );
    });
  });

  /**
   * A RELATIVE local provider path used to resolve against the literal
   * `.system-data`, i.e. against process.cwd(). Run from anywhere but the
   * instance root, the scan listed a different tree than the database it was
   * compared against — so every file it found looked like an `in_storage`
   * orphan, and cleanupOrphanedFiles() deletes those. The base must come from
   * the owning service instead.
   */
  describe('relative provider path resolution', () => {
    it('resolves a relative path against basePath, not the working directory', async () => {
      const base = await fs.mkdtemp(
        path.join(os.tmpdir(), 'civicpress-orphan-base-')
      );
      extraDirs.push(base);
      await fs.mkdir(path.join(base, 'storage', 'public'), { recursive: true });
      const orphan = path.join(base, 'storage', 'public', 'stray.txt');
      await fs.writeFile(orphan, 'stray');

      const relativeCleaner = new OrphanedFileCleaner(
        databaseService as unknown as StorageDatabaseService,
        { providers: { local: { type: 'local', path: 'storage' } } } as any,
        null,
        null,
        mockLogger,
        base
      );

      const orphaned = await relativeCleaner.findOrphanedFiles('local');

      expect(orphaned.map((o) => o.path)).toContain(orphan);
    });

    it('refuses to guess a base rather than scanning the wrong tree', async () => {
      const baseless = new OrphanedFileCleaner(
        databaseService as unknown as StorageDatabaseService,
        { providers: { local: { type: 'local', path: 'storage' } } } as any,
        null,
        null,
        mockLogger
        // no basePath
      );

      await expect(baseless.findOrphanedFiles('local')).rejects.toThrow(
        /needs an absolute basePath/
      );
    });

    it('rejects a RELATIVE basePath too, not just a missing one', async () => {
      // A relative base would re-introduce the cwd-anchored resolution this
      // guard exists to prevent — `.system-data` was exactly such a value.
      const relativeBase = new OrphanedFileCleaner(
        databaseService as unknown as StorageDatabaseService,
        { providers: { local: { type: 'local', path: 'storage' } } } as any,
        null,
        null,
        mockLogger,
        '.system-data'
      );

      await expect(relativeBase.findOrphanedFiles('local')).rejects.toThrow(
        /needs an absolute basePath/
      );
    });

    it('still honors an absolute provider path with no basePath', async () => {
      const absolute = await fs.mkdtemp(
        path.join(os.tmpdir(), 'civicpress-orphan-abs-')
      );
      extraDirs.push(absolute);
      await fs.mkdir(path.join(absolute, 'public'), { recursive: true });

      const absoluteCleaner = new OrphanedFileCleaner(
        databaseService as unknown as StorageDatabaseService,
        { providers: { local: { type: 'local', path: absolute } } } as any,
        null,
        null,
        mockLogger
      );

      await expect(
        absoluteCleaner.findOrphanedFiles('local')
      ).resolves.toBeInstanceOf(Array);
    });
  });
});
