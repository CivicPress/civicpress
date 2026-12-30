/**
 * Orphaned File Cleaner
 *
 * Cleans orphans from any source (failed uploads, partial deletes, etc.).
 * Originally also compensated for `LifecycleManager.archiveFile`, which was
 * a DB-only no-op (deleted in Phase 2c storage-003 closure). The cleaner
 * remains because other orphan sources still exist.
 */

import { Logger } from '@civicpress/core';
import type {
  StorageFile,
  StorageProvider,
  StorageDatabaseService,
  StorageConfig,
} from '../types/storage.types.js';
import fs from 'fs-extra';
import path from 'path';
import {
  SIDECAR_SUFFIX,
  PART_SUFFIX,
} from '../cloud-uuid-storage/internals.js';
import { loadAwsS3Sdk } from '../cloud-uuid-storage/sdk-loader.js';
import type { S3Client } from '@aws-sdk/client-s3';
import type { ContainerClient } from '@azure/storage-blob';

export interface OrphanedFile {
  id?: string; // Database ID if exists
  path: string; // Storage path
  type: 'in_storage' | 'in_database' | 'mismatched';
  size?: number;
  provider: string;
}

export interface CleanupResult {
  scanned: number;
  orphaned: OrphanedFile[];
  cleaned: number;
  errors: Array<{ file: string; error: string }>;
}

/** Summary of a dry-run orphan scan (nothing is deleted). */
export interface OrphanReport {
  provider: string;
  /** Files in storage with no storage_files row. */
  inStorage: number;
  inStorageBytes: number;
  /** Rows whose bytes are missing from storage. */
  inDatabase: number;
  mismatched: number;
  /** Up to `sampleSize` paths per kind, for the log line. */
  sample: Array<{ type: OrphanedFile['type']; path: string; size?: number }>;
}

/**
 * Orphaned file cleaner
 */
export class OrphanedFileCleaner {
  private logger: Logger;
  private databaseService: StorageDatabaseService;
  private s3Client: S3Client | null = null;
  private azureContainerClient: ContainerClient | null = null;
  private config: StorageConfig;
  /**
   * The instance's `.system-data` directory — the base a relative local
   * provider path resolves against. Supplied by the owning storage service
   * (which already holds the resolved, absolute value), because the cleaner
   * cannot derive it safely on its own — see `listLocalFiles`.
   */
  private basePath: string | null;

  constructor(
    databaseService: StorageDatabaseService,
    config: StorageConfig,
    s3Client?: S3Client | null,
    azureContainerClient?: ContainerClient | null,
    logger?: Logger,
    basePath?: string
  ) {
    this.logger = logger || new Logger();
    this.databaseService = databaseService;
    this.config = config;
    this.s3Client = s3Client || null;
    this.azureContainerClient = azureContainerClient || null;
    this.basePath = basePath ?? null;
  }

  /**
   * Find orphaned files
   */
  async findOrphanedFiles(provider: string): Promise<OrphanedFile[]> {
    const orphaned: OrphanedFile[] = [];

    // Get all files from database
    const dbFiles = await this.databaseService.getAllStorageFiles();
    const dbFileMap = new Map<string, StorageFile>();
    for (const file of dbFiles) {
      dbFileMap.set(file.id, file);
    }

    // Get all files from storage provider
    const storageFiles = await this.listStorageFiles(provider);
    const storageFileMap = new Map<string, { path: string; size?: number }>();
    for (const file of storageFiles) {
      // FA-STOR-004: sidecar manifests intentionally have no DB row — never
      // treat them as orphans (that would delete the recovery metadata).
      if (file.path.endsWith(SIDECAR_SUFFIX)) {
        continue;
      }
      storageFileMap.set(file.path, { path: file.path, size: file.size });
    }

    // Find files in storage but not in database
    for (const [storagePath, fileInfo] of storageFileMap.entries()) {
      const dbFile = Array.from(dbFileMap.values()).find(
        (f) => f.provider_path === storagePath
      );

      if (!dbFile) {
        orphaned.push({
          path: storagePath,
          type: 'in_storage',
          size: fileInfo.size,
          provider,
        });
      } else {
        // Check for mismatched paths
        if (dbFile.provider_path !== storagePath) {
          orphaned.push({
            id: dbFile.id,
            path: storagePath,
            type: 'mismatched',
            size: fileInfo.size,
            provider,
          });
        }
      }
    }

    // Find files in database but not in storage
    for (const [fileId, dbFile] of dbFileMap.entries()) {
      const storageFile = storageFileMap.get(dbFile.provider_path);
      if (!storageFile) {
        orphaned.push({
          id: fileId,
          path: dbFile.provider_path,
          type: 'in_database',
          size: dbFile.size,
          provider,
        });
      }
    }

    return orphaned;
  }

  /**
   * Dry-run report: find orphans and summarise them WITHOUT deleting
   * anything. In-flight PART_SUFFIX temp files (an atomic write still
   * running, or one a crash left behind — the temp sweeper removes those) are not orphans and
   * are left out. Resilience P0-A runs this at boot and daily so orphaned
   * recordings (e.g. a 1.87 GB public partial) show up in the logs instead of
   * only in a manual `du`.
   */
  async reportOrphans(
    provider: string,
    sampleSize = 10
  ): Promise<OrphanReport> {
    const orphaned = (await this.findOrphanedFiles(provider)).filter(
      (o) => !(o.type === 'in_storage' && o.path.endsWith(PART_SUFFIX))
    );
    const report: OrphanReport = {
      provider,
      inStorage: 0,
      inStorageBytes: 0,
      inDatabase: 0,
      mismatched: 0,
      sample: [],
    };
    const perType: Record<string, number> = {};
    for (const o of orphaned) {
      if (o.type === 'in_storage') {
        report.inStorage += 1;
        report.inStorageBytes += o.size ?? 0;
      } else if (o.type === 'in_database') {
        report.inDatabase += 1;
      } else {
        report.mismatched += 1;
      }
      perType[o.type] = (perType[o.type] ?? 0) + 1;
      if (perType[o.type] <= sampleSize) {
        report.sample.push({ type: o.type, path: o.path, size: o.size });
      }
    }
    return report;
  }

  /**
   * Clean up orphaned files
   */
  async cleanupOrphanedFiles(
    orphaned: OrphanedFile[],
    dryRun: boolean = false
  ): Promise<CleanupResult> {
    const result: CleanupResult = {
      scanned: orphaned.length,
      orphaned,
      cleaned: 0,
      errors: [],
    };

    for (const file of orphaned) {
      try {
        if (dryRun) {
          this.logger.info(
            `[DRY RUN] Would clean up orphaned file: ${file.path}`,
            {
              type: file.type,
              id: file.id,
            }
          );
          result.cleaned++;
          continue;
        }

        // Delete from storage if file exists in storage
        if (file.type === 'in_storage' || file.type === 'mismatched') {
          await this.deleteFromStorage(file.path, file.provider);
        }

        // Delete from database if file exists in database
        if (file.type === 'in_database' || file.type === 'mismatched') {
          if (file.id) {
            await this.databaseService.deleteStorageFile(file.id);
          }
        }

        result.cleaned++;
        this.logger.info(`Cleaned up orphaned file: ${file.path}`, {
          type: file.type,
          id: file.id,
        });
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        result.errors.push({
          file: file.path,
          error: errorMessage,
        });
        this.logger.error(
          `Failed to clean up orphaned file ${file.path}:`,
          error
        );
      }
    }

    return result;
  }

  /**
   * List all files in storage provider
   */
  private async listStorageFiles(
    provider: string
  ): Promise<Array<{ path: string; size?: number }>> {
    const providerConfig = this.config.providers?.[provider];
    if (!providerConfig) {
      throw new Error(`Provider '${provider}' not found`);
    }

    switch (providerConfig.type) {
      case 'local':
        return await this.listLocalFiles(providerConfig);
      case 's3':
        return await this.listS3Files(providerConfig);
      case 'azure':
        return await this.listAzureFiles(providerConfig);
      default:
        throw new Error(`Unsupported provider type: ${providerConfig.type}`);
    }
  }

  /**
   * List files in local storage.
   *
   * A relative provider path used to resolve against the LITERAL `.system-data`
   * — i.e. against process.cwd() — so this scanned `<cwd>/.system-data/storage`
   * rather than the instance's storage root. Whenever the process ran from
   * anywhere but the instance root, the scan listed a different tree than the
   * database it was being compared against, and every file it found there
   * looked like an `in_storage` orphan. `cleanupOrphanedFiles` deletes those
   * (`fs.remove`), so this was a live data-loss path, not just a no-op scan.
   *
   * The base now comes from the owning storage service, which holds the
   * instance's absolute systemDataDir — the same value every other
   * local-storage read resolves against.
   */
  private async listLocalFiles(
    provider: StorageProvider
  ): Promise<Array<{ path: string; size?: number }>> {
    const storagePath = provider.path || 'storage';
    if (
      !path.isAbsolute(storagePath) &&
      !path.isAbsolute(this.basePath ?? '')
    ) {
      // Refuse to guess: scanning the wrong tree and calling its contents
      // orphans is worse than reporting nothing. The base must be ABSOLUTE, not
      // merely present — a relative basePath would re-introduce exactly the
      // cwd-anchored resolution this guard exists to prevent.
      throw new Error(
        'OrphanedFileCleaner: a relative local provider path needs an absolute ' +
          'basePath; construct it via ' +
          'CloudUuidStorageService.getOrphanedFileCleaner().'
      );
    }
    const resolvedPath = path.isAbsolute(storagePath)
      ? storagePath
      : path.resolve(this.basePath as string, storagePath);

    const files: Array<{ path: string; size?: number }> = [];

    const scanDirectory = async (dir: string, basePath: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          await scanDirectory(fullPath, basePath);
        } else if (entry.isFile()) {
          const stats = await fs.stat(fullPath);
          files.push({
            path: fullPath,
            size: stats.size,
          });
        }
      }
    };

    if (await fs.pathExists(resolvedPath)) {
      await scanDirectory(resolvedPath, resolvedPath);
    }

    return files;
  }

  /**
   * List files in S3
   */
  private async listS3Files(
    provider: StorageProvider
  ): Promise<Array<{ path: string; size?: number }>> {
    if (!this.s3Client) {
      throw new Error('S3 client not initialized');
    }

    const files: Array<{ path: string; size?: number }> = [];
    const prefix = provider.prefix || '';
    let continuationToken: string | undefined;

    const { ListObjectsV2Command } = await loadAwsS3Sdk();
    do {
      const command = new ListObjectsV2Command({
        Bucket: provider.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      });

      const response = await this.s3Client.send(command);

      if (response.Contents) {
        for (const object of response.Contents) {
          if (object.Key) {
            files.push({
              path: `s3://${provider.bucket}/${object.Key}`,
              size: object.Size,
            });
          }
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return files;
  }

  /**
   * List files in Azure Blob Storage
   */
  private async listAzureFiles(
    provider: StorageProvider
  ): Promise<Array<{ path: string; size?: number }>> {
    if (!this.azureContainerClient) {
      throw new Error('Azure container client not initialized');
    }

    const files: Array<{ path: string; size?: number }> = [];
    const prefix = provider.prefix || '';

    let iterator = this.azureContainerClient.listBlobsFlat({ prefix });
    for await (const blob of iterator) {
      files.push({
        path: `azure://${provider.account_name}/${provider.container_name}/${blob.name}`,
        size: blob.properties.contentLength,
      });
    }

    return files;
  }

  /**
   * Delete file from storage
   */
  private async deleteFromStorage(
    filePath: string,
    provider: string
  ): Promise<void> {
    const providerConfig = this.config.providers?.[provider];
    if (!providerConfig) {
      throw new Error(`Provider '${provider}' not found`);
    }

    switch (providerConfig.type) {
      case 'local':
        await fs.remove(filePath);
        break;
      case 's3':
        await this.deleteFromS3(filePath, providerConfig);
        break;
      case 'azure':
        await this.deleteFromAzure(filePath, providerConfig);
        break;
      default:
        throw new Error(`Unsupported provider type: ${providerConfig.type}`);
    }
  }

  /**
   * Delete file from S3
   */
  private async deleteFromS3(
    filePath: string,
    provider: StorageProvider
  ): Promise<void> {
    if (!this.s3Client) {
      throw new Error('S3 client not initialized');
    }

    // Extract key from path (s3://bucket/key)
    const key = filePath.replace(`s3://${provider.bucket}/`, '');

    const { DeleteObjectCommand } = await loadAwsS3Sdk();
    const command = new DeleteObjectCommand({
      Bucket: provider.bucket,
      Key: key,
    });

    await this.s3Client.send(command);
  }

  /**
   * Delete file from Azure Blob Storage
   */
  private async deleteFromAzure(
    filePath: string,
    provider: StorageProvider
  ): Promise<void> {
    if (!this.azureContainerClient) {
      throw new Error('Azure container client not initialized');
    }

    // Extract blob name from path (azure://account/container/blobname)
    const blobName = filePath.replace(
      `azure://${provider.account_name}/${provider.container_name}/`,
      ''
    );

    const blockBlobClient =
      this.azureContainerClient.getBlockBlobClient(blobName);
    await blockBlobClient.deleteIfExists();
  }
}
