export interface StorageConfig {
  backend: StorageBackend; // Legacy support
  providers?: Record<string, StorageProvider>;
  active_provider?: string;
  global?: GlobalStorageSettings;
  folders: Record<string, StorageFolder>;
  metadata: StorageMetadata;
}

export interface StorageBackend {
  type: 'local' | 's3' | 'minio' | 'ipfs';
  path?: string;
  endpoint?: string;
  bucket?: string;
  region?: string;
  credentials?: {
    access_key?: string;
    secret_key?: string;
  };
}

// New multi-provider configuration
export interface StorageProvider {
  type: 'local' | 's3' | 'azure' | 'gcs';
  enabled: boolean;
  // Local provider config
  path?: string;
  // S3 provider config
  region?: string;
  bucket?: string;
  endpoint?: string;
  prefix?: string;
  // Azure provider config
  account_name?: string;
  container_name?: string;
  // GCS provider config
  project_id?: string;
  // Provider-specific options
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  options?: Record<string, any>;
}

/**
 * Global storage tuning. Every field here is READ — that is the point of the
 * list, and it stopped being true once.
 *
 * Removed 2026-08-12 as unread (config sweep): `max_file_size`,
 * `cross_provider_backup`, `backup_providers`. The first was the dangerous
 * one — it looked like a platform-wide upload ceiling, but the only enforced
 * limit is the PER-FOLDER `max_size` (see cloud-uuid-storage/validation.ts),
 * which reaches 4096MB in the shipped folders. An operator setting a global
 * 100MB cap was capping nothing.
 */
export interface GlobalStorageSettings {
  max_concurrent_uploads?: number;
  max_concurrent_downloads?: number;
  max_concurrent_deletes?: number;
  circuit_breaker_enabled?: boolean;
  circuit_breaker_failure_threshold?: number;
  circuit_breaker_timeout?: number;
  upload_timeout?: number;
  download_timeout?: number;
  delete_timeout?: number;
  list_timeout?: number;
  quota_enforcement?: boolean;
  global_quota?: string; // e.g., "10GB"
}

// Provider-specific credential interfaces
export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface AzureCredentials {
  connectionString?: string;
  accountName?: string;
  accountKey?: string;
}

export interface GCSCredentials {
  projectId: string;
  keyFilename?: string;
  credentials?: Record<string, unknown>;
}

export type ProviderCredentials =
  | S3Credentials
  | AzureCredentials
  | GCSCredentials;

/**
 * Minimal structural interface for the methods on `DatabaseService`
 * that storage modules call. The real `DatabaseService` lives in
 * `@civicpress/core` and would create a circular import; this surface
 * lets storage type its `databaseService` field without that hazard.
 * Phase 2d W3-T6.
 *
 * Method signatures mirror the actual `DatabaseService` / `StorageFileStore`
 * return types so consumers (like `file-mgmt-ops.ts`) can treat the
 * `deleteStorageFile`/`updateStorageFile` results as booleans.
 */
export interface StorageDatabaseService {
  createStorageFile(file: {
    id: string;
    original_name: string;
    stored_filename: string;
    folder: string;
    relative_path: string;
    provider_path: string;
    size: number;
    mime_type: string;
    description?: string;
    uploaded_by?: string;
  }): Promise<void>;
  // FA-STOR-004: insert-or-replace, used by manifest reconstruction.
  upsertStorageFile(file: {
    id: string;
    original_name: string;
    stored_filename: string;
    folder: string;
    relative_path: string;
    provider_path: string;
    size: number;
    mime_type: string;
    description?: string;
    uploaded_by?: string;
  }): Promise<void>;
  getStorageFileById(id: string): Promise<StorageFile | null>;
  getStorageFilesByFolder(folder: string): Promise<StorageFile[]>;
  getAllStorageFiles(): Promise<StorageFile[]>;
  updateStorageFile(
    id: string,
    updates: { description?: string; updated_by?: string }
  ): Promise<boolean>;
  deleteStorageFile(id: string): Promise<boolean>;
}

export interface StorageFolder {
  path: string;
  access: 'public' | 'authenticated' | 'private';
  allowed_types: string[];
  max_size: string; // e.g., "10MB", "100MB"
  description?: string;
  quota?: string; // e.g., "5GB", "0" = unlimited
}

export interface StorageMetadata {
  auto_generate_thumbnails: boolean;
  store_exif: boolean;
  compress_images: boolean;
  backup_included: boolean;
}

export interface FileInfo {
  name: string;
  path: string;
  size: number;
  mime_type: string;
  created: Date;
  modified: Date;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: Record<string, any>;
}

export interface UploadResult {
  success: boolean;
  file: FileInfo;
  path: string;
  url: string;
  error?: string;
}

export interface StorageOperation {
  operation: 'upload' | 'download' | 'delete' | 'list' | 'move';
  path: string;
  user_id?: string;
  timestamp: Date;
  success: boolean;
  error?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: Record<string, any>;
}

export interface StorageQuota {
  used: number;
  limit: number;
  available: number;
  unit: 'bytes' | 'KB' | 'MB' | 'GB';
}

export interface FileValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

// UUID-based file system interfaces
// Field shapes match `StorageFileRow` from `@civicpress/core`: SQLite returns
// `DATETIME` columns as ISO-ish strings (not Date objects), and nullable
// columns surface as `undefined` (per the per-table-Row typing convention).
// Consumers that need a Date should parse with `new Date(row.created_at)`.
export interface StorageFile {
  id: string; // UUID
  original_name: string;
  stored_filename: string; // filename with UUID suffix
  folder: string;
  relative_path: string; // folder/stored_filename
  provider_path: string; // full path in storage provider
  size: number;
  mime_type: string;
  description?: string;
  uploaded_by?: string;
  created_at?: string | Date;
  updated_at?: string | Date;
}

// Multer file interface
export interface MulterFile {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  destination: string;
  filename: string;
  path: string;
  buffer: Buffer;
}

export interface UploadFileRequest {
  file: Buffer | MulterFile;
  folder: string;
  description?: string;
  uploaded_by?: string;
}

export interface UploadFileResponse {
  success: boolean;
  file?: StorageFile;
  error?: string;
}

// Enhanced file info with UUID support
export interface FileInfoWithId extends FileInfo {
  id?: string; // UUID if tracked in database
  relative_path?: string;
}

// Batch operation interfaces
export interface BatchUploadRequest {
  files: MulterFile[];
  folder: string;
  uploaded_by?: string;
}

export interface BatchUploadResult {
  file: StorageFile;
  success: boolean;
  error?: string;
  errorCode?: string;
}

export interface BatchUploadResponse {
  successful: BatchUploadResult[];
  failed: BatchUploadResult[];
  total: number;
  successfulCount: number;
  failedCount: number;
  errorSummary?: {
    byType: Record<string, number>;
    byError: Array<{ error: string; count: number }>;
    totalErrors: number;
  };
}

export interface BatchDeleteRequest {
  fileIds: string[];
  userId?: string;
}

export interface BatchDeleteResult {
  fileId: string;
  success: boolean;
  error?: string;
  errorCode?: string;
}

export interface BatchDeleteResponse {
  successful: BatchDeleteResult[];
  failed: BatchDeleteResult[];
  total: number;
  successfulCount: number;
  failedCount: number;
  errorSummary?: {
    byType: Record<string, number>;
    byError: Array<{ error: string; count: number }>;
    totalErrors: number;
  };
}

export interface BatchOperationProgress {
  completed: number;
  total: number;
  current?: string; // Current file being processed
  percentage: number;
}

// Streaming interfaces
import type { Readable } from 'stream';

export interface StreamUploadOptions {
  threshold?: number; // Stream if file size > threshold (default: 10MB)
  chunkSize?: number; // Chunk size for streaming (default: 5MB)
  contentType?: string;
  metadata?: Record<string, string>;
}

export interface StreamDownloadOptions {
  start?: number; // Start byte for range requests
  end?: number; // End byte for range requests
}

/**
 * A local-provider upload whose bytes the CALLER writes (resilience P1-B):
 * the service validates, reserves quota and picks the final name up front,
 * and hands back a temp path in the final file's own directory. The caller
 * fills `partPath` (e.g. combining chunks while hashing them), then calls
 * `commit()` (fsync + rename onto the final name + storage row) or
 * `abort()` (remove the temp, release the quota). Exactly one of the two
 * must be called; both are idempotent and never leave a file behind on
 * failure. No second copy is ever made.
 */
export interface StagedLocalUpload {
  fileId: string;
  /** Absolute path of the temp file to write (ends with PART_SUFFIX). */
  partPath: string;
  /** `partPath` relative to the local storage root (for crash cleanup). */
  relativePartPath: string;
  commit(): Promise<UploadFileResponse>;
  abort(): Promise<void>;
}

export type StagedUploadRequest = Omit<
  StreamUploadRequest,
  'stream' | 'filePath' | 'options'
>;

export interface StreamUploadRequest {
  // Provide EITHER a ready stream OR a filePath. With filePath the service opens
  // the stream only AFTER validation passes, so a rejected upload never leaves a
  // dangling fs.ReadStream racing the caller's temp-file cleanup (FA-API-016).
  stream?: Readable;
  filePath?: string;
  filename: string;
  folder: string;
  size?: number; // Optional size hint
  contentType?: string;
  uploaded_by?: string;
  description?: string;
  options?: StreamUploadOptions;
}
