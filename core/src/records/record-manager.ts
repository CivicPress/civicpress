import { DatabaseService } from '../database/database-service.js';
import type { RecordRow } from '../database/types/row-types.js';
import { GitEngine } from '../git/git-engine.js';
import { HookSystem } from '../hooks/hook-system.js';
import { WorkflowEngine } from '../workflows/workflow-engine.js';
import { TemplateEngine } from '../utils/template-engine.js';
import { AuthUser } from '../auth/auth-service.js';
import { Logger } from '../utils/logger.js';
import { CreateRecordRequest, UpdateRecordRequest } from '../civic-core.js';
import { AuditChannel } from '../audit/audit-channel.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash } from 'crypto';
import { RecordParser } from './record-parser.js';
import { resolveDocumentNumber } from './document-numbering.js';
import { buildRecordRelativePath } from '../utils/record-paths.js';
import { UnifiedCacheManager } from '../cache/unified-cache-manager.js';
import { RecordSagas } from './record-manager/sagas.js';
// `import type` is erased at compile time so it does not reintroduce the
// runtime circular import these methods originally avoided via `any`.
import type { SagaExecutor } from '../saga/saga-executor.js';
import type { IndexingService } from '../indexing/indexing-service.js';
import type { PublishDraftContext } from '../saga/publish-draft-saga.js';
import { RecordSearch } from './record-manager/search.js';
import { RecordFileOps } from './record-manager/file-ops.js';

const logger = new Logger();

import { Geography } from '../types/geography.js';

export interface RecordData {
  id: string;
  title: string;
  type: string;
  status: string; // Legal status (stored in YAML + DB)
  // Internal editorial status (DB-only, never in YAML). `null` means the record
  // has no editorial state — the state published records land in (it is cleared
  // on publish). Distinct from an unset/`undefined` field.
  workflowState?: string | null;
  content?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: Record<string, any>;
  geography?: Geography;
  attachedFiles?: Array<{
    id: string;
    path: string;
    original_name: string;
    description?: string;
    category?:
      | string
      | {
          label: string;
          value: string;
          description: string;
        };
  }>;
  linkedRecords?: Array<{
    id: string;
    type: string;
    description: string;
    path?: string;
    category?: string;
  }>;
  linkedGeographyFiles?: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
  path?: string;

  // Authorship - support both formats
  author: string; // Required: primary author username
  authors?: Array<{
    // Optional: detailed author info
    name: string;
    username: string;
    role?: string;
    email?: string;
  }>;

  // Timestamps - use ISO 8601
  created_at: string; // Internal (database)
  updated_at: string; // Internal (database)
  // Note: Frontmatter uses 'created' and 'updated'

  // Source & Origin - for imported/legacy documents
  source?: {
    reference: string; // Required: Original document identifier/reference
    original_title?: string; // Optional: Original title from source system
    original_filename?: string; // Optional: Original filename from source system
    url?: string; // Optional: Link to original document
    type?: 'legacy' | 'import' | 'external'; // Optional: Source type
    imported_at?: string; // Optional: ISO 8601 import timestamp
    imported_by?: string; // Optional: Username who imported it
  };

  // Commit Linkage - populated during export/archive operations (not during normal operations)
  commit_ref?: string; // Git commit SHA that introduced or last modified this record
  commit_signature?: string; // Cryptographic or GPG signature reference associated with the commit
}

/**
 * RecordManager — thin orchestrator (Phase 2d W2-T6 decomposition).
 *
 * Heavy lifting now lives in four focused collaborators under
 * `./record-manager/`:
 *   - `helpers.ts` — pure functions (markdown serialization, date normalization)
 *   - `sagas.ts` — `RecordSagas` (saga-orchestration entry points)
 *   - `search.ts` — `RecordSearch` (search + suggestions + cache)
 *   - `file-ops.ts` — `RecordFileOps` (filesystem write + git commit + schema-validate-before-save)
 *
 * The orchestrator keeps the original public surface intact so external
 * consumers don't need to change: every method that used to be on
 * `RecordManager` is still on `RecordManager`, with the same signature.
 */
export class RecordManager {
  private db: DatabaseService;
  private git: GitEngine;
  private hooks: HookSystem;
  private workflows: WorkflowEngine;
  private templates: TemplateEngine;
  private dataDir: string;
  private cacheManager?: UnifiedCacheManager;
  private auditChannel?: AuditChannel;

  private sagas: RecordSagas;
  private search: RecordSearch;
  private fileOps: RecordFileOps;

  constructor(
    db: DatabaseService,
    git: GitEngine,
    hooks: HookSystem,
    workflows: WorkflowEngine,
    templates: TemplateEngine,
    dataDir: string,
    cacheManager?: UnifiedCacheManager,
    auditChannel?: AuditChannel
  ) {
    this.db = db;
    this.git = git;
    this.hooks = hooks;
    this.workflows = workflows;
    this.templates = templates;
    this.dataDir = dataDir;
    this.cacheManager = cacheManager;
    this.auditChannel = auditChannel;

    this.sagas = new RecordSagas({
      db: this.db,
      git: this.git,
      hooks: this.hooks,
      workflows: this.workflows,
      templates: this.templates,
      dataDir: this.dataDir,
      auditChannel: this.auditChannel,
      recordManager: this,
      writeAudit: this.writeAudit.bind(this),
    });

    this.search = new RecordSearch({
      db: this.db,
      cacheManager: this.cacheManager,
    });

    this.fileOps = new RecordFileOps({
      git: this.git,
      dataDir: this.dataDir,
    });
  }

  /**
   * Write an audit entry through the unified AuditChannel if available,
   * otherwise fall back to the legacy direct `db.logAuditEvent` call.
   *
   * Phase 2c (Task 9) introduced the channel as the canonical path; the
   * fallback exists only for transitional safety. Once all RecordManager
   * call sites use this helper and the DI container always provides the
   * channel, the fallback can be removed.
   */
  private async writeAudit(event: {
    action: string;
    resourceType: 'record' | 'user' | 'config' | 'system' | string;
    resourceId?: string;
    userId?: number;
    message?: string;
    outcome?: 'success' | 'failure';
  }): Promise<void> {
    if (this.auditChannel) {
      await this.auditChannel.record({
        action: event.action,
        resourceType: event.resourceType,
        resourceId: event.resourceId,
        userId: event.userId,
        source: 'core',
        outcome: event.outcome ?? 'success',
        message: event.message,
      });
      return;
    }
    await this.db.logAuditEvent({
      userId: event.userId,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      details: event.message,
    });
  }

  /**
   * Create a new record
   *
   * Note: For published records (status !== 'draft'), this method uses the saga pattern
   * for better error handling and compensation. Drafts use the legacy flow.
   */
  async createRecord(
    request: CreateRecordRequest,
    user: AuthUser
  ): Promise<RecordData> {
    // Use saga for published records (non-draft) that will create files
    // Drafts don't need saga since they don't commit to Git
    const isPublished = request.status && request.status !== 'draft';
    if (isPublished && !request.skipFileGeneration) {
      return this.createRecordSaga(request, user);
    }

    // Legacy flow for drafts or when file generation is skipped
    const recordId = `record-${Date.now()}`;
    const creationDate = request.createdAt
      ? new Date(request.createdAt)
      : new Date();
    const createdAt =
      !request.createdAt || Number.isNaN(creationDate.getTime())
        ? new Date().toISOString()
        : creationDate.toISOString();
    const updatedAt =
      request.updatedAt && !Number.isNaN(new Date(request.updatedAt).getTime())
        ? new Date(request.updatedAt).toISOString()
        : createdAt;
    const status = request.status || 'draft';
    const workflowState = request.workflowState || 'draft';
    const recordPath = request.relativePath
      ? request.relativePath.replace(/\\/g, '/')
      : buildRecordRelativePath(request.type, recordId, createdAt);
    // Remove any author property from request.metadata to avoid overwriting existing values unintentionally
    const safeMetadata = { ...(request.metadata || {}) };

    // Document number: assigned, or validated if the caller supplied one.
    const documentNumber = await resolveDocumentNumber({
      recordId,
      recordType: request.type,
      supplied: safeMetadata.document_number,
      createdAt: request.createdAt,
      fallbackDate: creationDate,
      db: this.db,
      skip: request.skipDocumentNumbering,
    });

    // Ensure metadata defaults
    if (user?.username && safeMetadata.author === undefined) {
      safeMetadata.author = user.username;
    }
    if (user?.id && safeMetadata.authorId === undefined) {
      safeMetadata.authorId = user.id;
    }
    if (user?.name && safeMetadata.authorName === undefined) {
      safeMetadata.authorName = user.name;
    }
    if (user?.email && safeMetadata.authorEmail === undefined) {
      safeMetadata.authorEmail = user.email;
    }
    if (safeMetadata.created === undefined) {
      safeMetadata.created = createdAt;
    }
    if (safeMetadata.updated === undefined) {
      safeMetadata.updated = updatedAt;
    }

    // Create the record object
    const record: RecordData = {
      id: recordId,
      title: request.title,
      type: request.type,
      status, // Legal status (stored in YAML + DB)
      workflowState, // Internal editorial status (DB-only, never in YAML)
      content: request.content,
      geography: request.geography,
      attachedFiles: request.attachedFiles,
      linkedRecords: request.linkedRecords,
      linkedGeographyFiles: request.linkedGeographyFiles,
      metadata: {
        ...safeMetadata,
        ...(documentNumber && { document_number: documentNumber }),
      },
      path: recordPath,
      author: user.username, // Required: primary author username
      authors: request.authors || [
        // Default to single author from user
        {
          name: user.name || user.username,
          username: user.username,
          role: user.role,
          email: user.email,
        },
      ],
      source: request.source,
      created_at: createdAt,
      updated_at: updatedAt,
    };

    // Save to database
    await this.db.createRecord({
      id: record.id,
      title: record.title,
      type: record.type,
      status: record.status,
      workflow_state: record.workflowState,
      content: record.content,
      metadata: JSON.stringify(record.metadata),
      geography: record.geography
        ? JSON.stringify(record.geography)
        : undefined,
      attached_files: record.attachedFiles
        ? JSON.stringify(record.attachedFiles)
        : undefined,
      linked_records: record.linkedRecords
        ? JSON.stringify(record.linkedRecords)
        : undefined,
      linked_geography_files: record.linkedGeographyFiles
        ? JSON.stringify(record.linkedGeographyFiles)
        : undefined,
      path: record.path,
      author: record.author,
      created_at: record.created_at,
      updated_at: record.updated_at,
    });

    // Create file in git repository (unless explicitly skipped)
    if (!request.skipFileGeneration) {
      await this.fileOps.createRecordFile(record);
    }

    // Log audit event (routed through unified AuditChannel — closes core-001)
    await this.writeAudit({
      action: 'create_record',
      resourceType: 'record',
      resourceId: record.id,
      userId: typeof user?.id === 'number' ? user.id : undefined,
      message: `Created record ${record.id} of type ${record.type}`,
    });

    // Trigger hooks
    await this.hooks.emit('record:created', {
      record,
      user: user,
      action: 'create',
    });

    return record;
  }

  /**
   * Create a new record with a specific ID
   */
  async createRecordWithId(
    recordId: string,
    request: CreateRecordRequest,
    user: AuthUser
  ): Promise<RecordData> {
    const creationDate = request.createdAt
      ? new Date(request.createdAt)
      : new Date();
    const createdAt =
      request.createdAt && !Number.isNaN(creationDate.getTime())
        ? creationDate.toISOString()
        : new Date().toISOString();
    const updatedAt =
      request.updatedAt && !Number.isNaN(new Date(request.updatedAt).getTime())
        ? new Date(request.updatedAt).toISOString()
        : createdAt;
    const status = request.status || 'draft';
    // Allow null for workflowState (published records don't need editorial state)
    const workflowState =
      request.workflowState !== undefined ? request.workflowState : 'draft'; // Internal editorial status (DB-only)
    const recordPath = request.relativePath
      ? request.relativePath.replace(/\\/g, '/')
      : buildRecordRelativePath(request.type, recordId, createdAt);

    // Remove any author property from request.metadata to avoid overwriting existing values unintentionally
    const safeMetadata2 = { ...(request.metadata || {}) };

    // Document number. This path had no numbering at all, which is why records
    // published from a draft — the primary editor flow — were created without
    // one. A draft that already carries a number keeps it (validated); one
    // that does not is numbered here, at publish, which is also the right
    // moment for a legal register: abandoned drafts do not burn sequences.
    const documentNumber = await resolveDocumentNumber({
      recordId,
      recordType: request.type,
      supplied: safeMetadata2.document_number,
      createdAt: request.createdAt,
      fallbackDate: creationDate,
      db: this.db,
      skip: request.skipDocumentNumbering,
    });
    if (documentNumber) {
      safeMetadata2.document_number = documentNumber;
    }

    if (user?.username && safeMetadata2.author === undefined) {
      safeMetadata2.author = user.username;
    }
    if (user?.id && safeMetadata2.authorId === undefined) {
      safeMetadata2.authorId = user.id;
    }
    if (user?.name && safeMetadata2.authorName === undefined) {
      safeMetadata2.authorName = user.name;
    }
    if (user?.email && safeMetadata2.authorEmail === undefined) {
      safeMetadata2.authorEmail = user.email;
    }
    if (safeMetadata2.created === undefined) {
      safeMetadata2.created = createdAt;
    }
    if (safeMetadata2.updated === undefined) {
      safeMetadata2.updated = updatedAt;
    }

    // Create the record object
    const record: RecordData = {
      id: recordId,
      title: request.title,
      type: request.type,
      status, // Legal status (stored in YAML + DB)
      workflowState, // Internal editorial status (DB-only, never in YAML)
      content: request.content,
      geography: request.geography,
      attachedFiles: request.attachedFiles,
      linkedRecords: request.linkedRecords,
      linkedGeographyFiles: request.linkedGeographyFiles,
      metadata: {
        ...safeMetadata2,
      },
      path: recordPath,
      author: user.username, // Always set as string
      authors: request.authors || [
        {
          name: user.name || user.username,
          username: user.username,
          role: user.role,
          email: user.email,
        },
      ],
      source: request.source,
      created_at: createdAt,
      updated_at: updatedAt,
    };

    // Save to database
    await this.db.createRecord({
      id: record.id,
      title: record.title,
      type: record.type,
      status: record.status,
      workflow_state: record.workflowState,
      content: record.content,
      metadata: JSON.stringify(record.metadata),
      geography: record.geography
        ? JSON.stringify(record.geography)
        : undefined,
      attached_files: record.attachedFiles
        ? JSON.stringify(record.attachedFiles)
        : undefined,
      linked_records: record.linkedRecords
        ? JSON.stringify(record.linkedRecords)
        : undefined,
      linked_geography_files: record.linkedGeographyFiles
        ? JSON.stringify(record.linkedGeographyFiles)
        : undefined,
      path: record.path,
      author: record.author,
      created_at: record.created_at,
      updated_at: record.updated_at,
    });

    // Create file in git repository unless explicitly skipped
    if (!request.skipFileGeneration) {
      await this.fileOps.createRecordFile(record);
    }

    // Log audit event (routed through unified AuditChannel — closes core-001)
    await this.writeAudit({
      action: 'create_record',
      resourceType: 'record',
      resourceId: record.id,
      userId: typeof user?.id === 'number' ? user.id : undefined,
      message: `Created record ${record.id} of type ${record.type}`,
    });

    // Trigger hooks
    await this.hooks.emit('record:created', {
      record,
      user: user,
      action: 'create',
    });

    return record;
  }

  /**
   * Get a specific record
   * Reads from markdown file (source of truth) and merges with database record
   */
  async getRecord(id: string): Promise<RecordData | null> {
    const dbRecord = await this.db.getRecord(id);
    if (!dbRecord) {
      return null;
    }

    // Try to read from markdown file (source of truth)
    if (dbRecord.path) {
      try {
        const filePath = path.join(this.dataDir, dbRecord.path);
        const fileContent = await fs.readFile(filePath, 'utf8');

        // Use RecordParser for consistent parsing
        const parsedRecord = RecordParser.parseFromMarkdown(
          fileContent,
          dbRecord.path
        );

        // Merge database record with parsed record
        // Database has latest sync info, parsed record has accurate frontmatter data
        const mergedRecord: RecordData = {
          ...parsedRecord,
          // Keep database fields for internal tracking
          path: dbRecord.path,
          // workflowState is DB-only (never in YAML), so always get it from database
          workflowState: dbRecord.workflow_state ?? null, // Internal editorial status (DB-only, never in YAML). null = cleared (published)
          // Ensure timestamps are set (use parsed if available, otherwise database)
          created_at:
            parsedRecord.created_at ||
            dbRecord.created_at ||
            new Date().toISOString(),
          updated_at:
            parsedRecord.updated_at ||
            dbRecord.updated_at ||
            new Date().toISOString(),
        };

        return mergedRecord;
      } catch (error) {
        logger.warn(
          `Failed to read record file for ${id}, falling back to database: ${error}`
        );
        // Fall through to database-only record
      }
    }

    // Fallback to database record if file doesn't exist or can't be read
    // Parse JSON fields from database
    const record: RecordData = {
      id: dbRecord.id,
      title: dbRecord.title,
      type: dbRecord.type,
      status: dbRecord.status || 'draft', // Legal status (stored in YAML + DB)
      workflowState: dbRecord.workflow_state ?? null, // Internal editorial status (DB-only, never in YAML). null = cleared (published)
      content: dbRecord.content || '',
      path: dbRecord.path,
      author: dbRecord.author || 'unknown',
      created_at: dbRecord.created_at || new Date().toISOString(),
      updated_at: dbRecord.updated_at || new Date().toISOString(),
    };

    // Parse metadata
    if (dbRecord.metadata) {
      try {
        const parsedMetadata = JSON.parse(dbRecord.metadata);
        record.metadata = parsedMetadata;
        // Extract authors and source from metadata if present
        if (parsedMetadata.authors) {
          record.authors = parsedMetadata.authors;
        }
        if (parsedMetadata.source) {
          // Normalize source: if it's a string (old format), convert to object
          if (typeof parsedMetadata.source === 'string') {
            record.source = {
              reference: parsedMetadata.source,
            };
          } else {
            record.source = parsedMetadata.source;
          }
        }
      } catch (error) {
        logger.warn(`Failed to parse metadata for record ${id}:`, error);
        record.metadata = {};
      }
    }

    // Parse geography
    if (dbRecord.geography) {
      try {
        record.geography = JSON.parse(dbRecord.geography);
      } catch (error) {
        logger.warn(`Failed to parse geography for record ${id}:`, error);
      }
    }

    // Parse attached files
    if (dbRecord.attached_files) {
      try {
        record.attachedFiles = JSON.parse(dbRecord.attached_files);
      } catch (error) {
        logger.warn(`Failed to parse attached files for record ${id}:`, error);
        record.attachedFiles = [];
      }
    } else {
      record.attachedFiles = [];
    }

    // Parse linked records
    if (dbRecord.linked_records) {
      try {
        record.linkedRecords = JSON.parse(dbRecord.linked_records);
      } catch (error) {
        logger.warn(`Failed to parse linked records for record ${id}:`, error);
        record.linkedRecords = [];
      }
    } else {
      record.linkedRecords = [];
    }

    // Parse linked geography files
    if (dbRecord.linked_geography_files) {
      try {
        record.linkedGeographyFiles = JSON.parse(
          dbRecord.linked_geography_files
        );
      } catch (error) {
        logger.warn(
          `Failed to parse linked geography files for record ${id}:`,
          error
        );
        record.linkedGeographyFiles = [];
      }
    } else {
      record.linkedGeographyFiles = [];
    }

    return record;
  }

  /**
   * Update a record using the saga pattern
   * This orchestrates the multi-step process of updating a published record
   */
  async updateRecordSaga(
    ...args: Parameters<RecordSagas['updateRecordSaga']>
  ): Promise<RecordData | null> {
    return this.sagas.updateRecordSaga(...args);
  }

  /**
   * Field-level, concurrency-safe merge into `metadata.capture` (FA-BB-002 E).
   *
   * The capture block has several independent writers (upload finalize, the
   * device manifest, the redaction worker, a manual publish) that each
   * read-merge-write. Two stale snapshots racing shallow-merge would silently
   * drop the other writer's fields — including the security-critical
   * `public_file`/`redaction_status` latch. This method serializes capture
   * writers on a DB-backed `capture:<id>` resource lock so the read and the
   * write are atomic with respect to each other.
   *
   * @param partialCapture  Only these keys are overlaid onto the existing capture.
   * @param options.precondition  Evaluated INSIDE the lock against the current
   *        capture (and the record holding it); returning false skips the
   *        write (returns null). Use for idempotency latches ("don't overwrite
   *        a completed redaction").
   * @param options.appendAttachedFile  Appended to `attached_files` (if not
   *        already present by id) in the SAME atomic update.
   * @param options.removeAttachedFileIds  Evaluated INSIDE the lock against
   *        the current capture: attachments with these ids are removed in the
   *        SAME update (a superseded public recording variant) and listed in
   *        `capture.detached_files`, which keeps user input from attaching
   *        them again.
   * @param options.patchMetadata  Evaluated INSIDE the lock, after the
   *        precondition: other metadata keys to write in the SAME update
   *        (`undefined` removes the key). Lets a recording and its transcript
   *        be taken offline together. `capture` in it is ignored.
   * @returns the merged capture that was written, or null when the
   *          precondition declined the write.
   * @throws when the record does not exist or the lock cannot be acquired.
   */
  async mergeCapture(
    id: string,
    partialCapture: Record<string, unknown>,
    user: AuthUser,
    options: {
      precondition?: (
        existingCapture: Record<string, unknown>,
        record: RecordData
      ) => boolean;
      appendAttachedFile?: { id: string } & Record<string, unknown>;
      removeAttachedFileIds?: (
        existingCapture: Record<string, unknown>
      ) => string[];
      patchMetadata?: (
        metadata: Record<string, unknown>
      ) => Record<string, unknown>;
    } = {}
  ): Promise<Record<string, unknown> | null> {
    const { ResourceLockManager } = await import('../saga/resource-lock.js');
    const { serverOwnedFieldsLockKey } =
      await import('./server-owned-fields.js');
    const lockManager = new ResourceLockManager(this.db);

    // Bounded acquire (withExternalLock: 60 × 250 ms): capture merges are one
    // record update each, but that update commits through the serialized git
    // index, so N racing writers legitimately queue for N full update
    // durations (seconds each under load). Budget generously and still give
    // up loudly rather than write unlocked. Publishing a draft over the record
    // takes the same lock (PublishDraftSaga), so neither overwrites the other.
    return lockManager.withExternalLock(
      serverOwnedFieldsLockKey(id),
      'merge-capture',
      () => this.mergeCaptureLocked(id, partialCapture, user, options)
    );
  }

  private async mergeCaptureLocked(
    id: string,
    partialCapture: Record<string, unknown>,
    user: AuthUser,
    options: {
      precondition?: (
        existingCapture: Record<string, unknown>,
        record: RecordData
      ) => boolean;
      appendAttachedFile?: { id: string } & Record<string, unknown>;
      removeAttachedFileIds?: (
        existingCapture: Record<string, unknown>
      ) => string[];
      patchMetadata?: (
        metadata: Record<string, unknown>
      ) => Record<string, unknown>;
    }
  ): Promise<Record<string, unknown> | null> {
    const record = await this.getRecord(id);
    if (!record) {
      throw new Error(`Record not found: ${id}`);
    }
    // Extension fields may surface top-level after parse.
    const existing: Record<string, unknown> =
      (record.metadata?.capture as Record<string, unknown> | undefined) ??
      ((record as unknown as Record<string, unknown>).capture as
        | Record<string, unknown>
        | undefined) ??
      {};

    if (options.precondition && !options.precondition(existing, record)) {
      return null;
    }

    const removeIds = new Set(
      (options.removeAttachedFileIds?.(existing) ?? []).filter(
        (fileId) => fileId !== options.appendAttachedFile?.id
      )
    );
    const merged: Record<string, unknown> = { ...existing, ...partialCapture };
    if (removeIds.size > 0) {
      // Remembered, so that a draft taken before cannot attach them again
      // (keepServerOwnedFields).
      const before = existing.detached_files;
      merged.detached_files = [
        ...new Set([...(Array.isArray(before) ? before : []), ...removeIds]),
      ];
    }
    const request: UpdateRecordRequest = {
      metadata: {
        ...options.patchMetadata?.({ ...(record.metadata ?? {}) }),
        capture: merged,
      },
    };
    let attached = record.attachedFiles ?? [];
    let attachedChanged = false;
    if (removeIds.size > 0) {
      const kept = attached.filter((f) => !removeIds.has(f?.id as string));
      attachedChanged = kept.length !== attached.length;
      attached = kept;
    }
    if (options.appendAttachedFile) {
      if (!attached.some((f) => f?.id === options.appendAttachedFile!.id)) {
        attached = [
          ...attached,
          options.appendAttachedFile,
        ] as RecordData['attachedFiles'] & unknown[];
        attachedChanged = true;
      }
    }
    if (attachedChanged) {
      request.attachedFiles = attached as RecordData['attachedFiles'];
    }
    await this.updateRecord(id, request, user);
    return merged;
  }

  /**
   * Update a record from USER INPUT (PUT /api/v1/records/:id): the request's
   * metadata and attachedFiles go through guardServerOwnedFieldsOnUpdate
   * first, so an editor can neither set nor remove the record's server-owned
   * fields (`capture`, `transcript_status`, `media.transcript*`, an assigned
   * `document_number`, the public recording attachment) — the record's values
   * are kept silently, as when a draft is published.
   *
   * Runs under serverOwnedFieldsLockKey(id), the lock mergeCapture and
   * PublishDraftSaga take, and reads the record INSIDE it, so a capture write
   * cannot land between the read and the update and be reverted.
   *
   * API-only. The lock is not re-entrant: a caller already holding it (e.g.
   * from inside mergeCapture) would wait out the acquire budget and fail with
   * SagaLockError (409). Internal writers that own these fields call
   * updateRecord directly.
   *
   * @returns null when the record does not exist.
   */
  async updateRecordFromUserInput(
    id: string,
    request: UpdateRecordRequest,
    user: AuthUser
  ): Promise<RecordData | null> {
    const { ResourceLockManager } = await import('../saga/resource-lock.js');
    const { serverOwnedFieldsLockKey, guardServerOwnedFieldsOnUpdate } =
      await import('./server-owned-fields.js');
    const lockManager = new ResourceLockManager(this.db);

    return lockManager.withExternalLock(
      serverOwnedFieldsLockKey(id),
      'user-update',
      async () => {
        const record = await this.getRecord(id);
        if (!record) return null;
        const guarded = guardServerOwnedFieldsOnUpdate(
          { metadata: record.metadata, attachedFiles: record.attachedFiles },
          {
            metadata: request.metadata,
            attachedFiles: request.attachedFiles as
              | Array<{ id?: unknown } & Record<string, unknown>>
              | undefined,
          }
        );
        const guardedRequest: UpdateRecordRequest = {
          ...request,
          metadata: guarded.metadata,
          attachedFiles:
            guarded.attachedFiles as UpdateRecordRequest['attachedFiles'],
          // Internal-only switches; user input never sets them.
          relativePath: undefined,
          skipSaga: undefined,
          skipFileGeneration: undefined,
          skipAudit: undefined,
          skipHooks: undefined,
          keepUpdatedAt: undefined,
          commitMessage: undefined,
        };
        return this.updateRecord(id, guardedRequest, user);
      }
    );
  }

  /**
   * Update a record
   *
   * Note: For published records, this method uses the saga pattern for better
   * error handling and compensation. Drafts use the legacy flow.
   */
  async updateRecord(
    id: string,
    request: UpdateRecordRequest,
    user: AuthUser
  ): Promise<RecordData | null> {
    // Check if record exists and is published
    const existingRecordForCheck = await this.getRecord(id);
    if (!existingRecordForCheck) {
      return null;
    }

    // Use saga for published records (non-draft) unless explicitly skipped
    const isPublished =
      existingRecordForCheck.status &&
      existingRecordForCheck.status !== 'draft';
    if (isPublished && !request.skipSaga) {
      return this.updateRecordSaga(id, request, user);
    }

    // Legacy flow for drafts
    const existingRecord = await this.getRecord(id);
    if (!existingRecord) {
      return null;
    }

    // Update the record
    const updatedRecord: RecordData = {
      ...existingRecord,
      updated_at: new Date().toISOString(),
    };

    // Normalize source field if it's a string (from old database format)
    if (updatedRecord.source && typeof updatedRecord.source === 'string') {
      updatedRecord.source = {
        reference: updatedRecord.source,
      };
    }

    // Update basic fields
    if (request.title !== undefined) updatedRecord.title = request.title;
    if (request.content !== undefined) updatedRecord.content = request.content;
    if (request.status !== undefined) updatedRecord.status = request.status; // Legal status (stored in YAML + DB)
    if (request.workflowState !== undefined)
      updatedRecord.workflowState = request.workflowState; // Internal editorial status (DB-only, never in YAML)
    if (request.geography !== undefined)
      updatedRecord.geography = request.geography;
    if (request.attachedFiles !== undefined)
      updatedRecord.attachedFiles = request.attachedFiles;
    if (request.linkedRecords !== undefined)
      updatedRecord.linkedRecords = request.linkedRecords;
    if (request.linkedGeographyFiles !== undefined)
      updatedRecord.linkedGeographyFiles = request.linkedGeographyFiles;
    if (request.relativePath !== undefined) {
      const sanitizedPath = request.relativePath.replace(/\\/g, '/');
      updatedRecord.path = sanitizedPath;
    }

    // Update authors if provided
    if (request.authors !== undefined) {
      updatedRecord.authors = request.authors;
    }

    // Update source if provided
    if (request.source !== undefined) {
      updatedRecord.source = request.source;
    }

    // Update metadata
    updatedRecord.metadata = {
      ...existingRecord.metadata,
      ...(request.metadata || {}),
    };

    // Normalize source in metadata if it's a string (from old database format)
    if (
      updatedRecord.metadata.source &&
      typeof updatedRecord.metadata.source === 'string'
    ) {
      if (!updatedRecord.source) {
        updatedRecord.source = {
          reference: updatedRecord.metadata.source,
        };
      }
      // Remove source from metadata (it should be top-level)
      delete updatedRecord.metadata.source;
    }

    // Prepare database updates
    const dbUpdates: Record<string, unknown> = {};
    if (request.title !== undefined) dbUpdates.title = request.title;
    if (request.content !== undefined) dbUpdates.content = request.content;
    if (request.status !== undefined) dbUpdates.status = request.status;
    if (request.workflowState !== undefined)
      dbUpdates.workflow_state = request.workflowState;
    if (request.geography !== undefined)
      dbUpdates.geography = JSON.stringify(request.geography);
    if (request.attachedFiles !== undefined)
      dbUpdates.attached_files = JSON.stringify(request.attachedFiles);
    if (request.linkedRecords !== undefined)
      dbUpdates.linked_records = JSON.stringify(request.linkedRecords);
    if (request.linkedGeographyFiles !== undefined)
      dbUpdates.linked_geography_files = JSON.stringify(
        request.linkedGeographyFiles
      );
    if (request.relativePath !== undefined) {
      dbUpdates.path = updatedRecord.path;
    }

    // Include authors and source in metadata JSON for database storage
    dbUpdates.metadata = JSON.stringify({
      ...updatedRecord.metadata,
      ...(updatedRecord.authors && { authors: updatedRecord.authors }),
      ...(updatedRecord.source && { source: updatedRecord.source }),
    });

    // Update in database
    await this.db.updateRecord(id, dbUpdates);

    // Update file in git repository (skip during sync operations)
    if (!request.skipFileGeneration) {
      await this.fileOps.updateRecordFile(updatedRecord);
    }

    // Log audit event (skip during sync operations)
    // Routed through unified AuditChannel — closes core-001 (the audit
    // finding named this specific call site as the userId-missing example).
    if (!request.skipAudit) {
      await this.writeAudit({
        action: 'update_record',
        resourceType: 'record',
        resourceId: id,
        userId: typeof user?.id === 'number' ? user.id : undefined,
        message: `Updated record ${id}`,
      });
    }

    // Trigger hooks (skip during sync operations to avoid infinite loops)
    if (!request.skipHooks && !request.skipFileGeneration) {
      await this.hooks.emit('record:updated', {
        record: updatedRecord,
        user: user,
        action: 'update',
      });
    }

    return updatedRecord;
  }

  /**
   * Archive a record using the saga pattern
   * This orchestrates the multi-step process of archiving a record
   */
  async archiveRecordSaga(
    ...args: Parameters<RecordSagas['archiveRecordSaga']>
  ): Promise<boolean> {
    return this.sagas.archiveRecordSaga(...args);
  }

  /**
   * Archive a record (soft delete)
   *
   * Note: This method uses the saga pattern for better error handling and compensation.
   */
  async archiveRecord(
    ...args: Parameters<RecordSagas['archiveRecord']>
  ): Promise<boolean> {
    return this.sagas.archiveRecord(...args);
  }

  /**
   * List records with optional filtering and sorting.
   *
   * `limit` is a page size, or `'all'` for the complete set (the default). See
   * RecordStore.listRecords for why omitting it must not mean a silent page.
   */
  async listRecords(
    options: {
      type?: string;
      status?: string;
      /** Page size, or `'all'` for the complete set. Defaults to `'all'`. */
      limit?: number | 'all';
      offset?: number;
      sort?: string;
      /** Pass-through to RecordStore: keep only records linking this geography id. */
      linkedGeographyId?: string;
      /** Pass-through to RecordStore: also return `internal_only` records. */
      includeInternalOnly?: boolean;
    } = {}
  ): Promise<{ records: RecordRow[]; total: number }> {
    const result = await this.db.listRecords(options);

    return {
      records: result.records,
      total: result.total,
    };
  }

  /**
   * Search records with pagination, filtering, and sorting
   */
  async searchRecords(
    ...args: Parameters<RecordSearch['searchRecords']>
  ): ReturnType<RecordSearch['searchRecords']> {
    return this.search.searchRecords(...args);
  }

  /**
   * Get search suggestions based on record titles and content
   * Optimized: Uses lightweight query + caching (no full record fetches)
   */
  async getSearchSuggestions(
    ...args: Parameters<RecordSearch['getSearchSuggestions']>
  ): Promise<string[]> {
    return this.search.getSearchSuggestions(...args);
  }

  /**
   * Publish a draft record using the saga pattern
   * This orchestrates the multi-step process of publishing a draft
   */
  async publishDraft(
    draftId: string,
    user: AuthUser,
    targetStatus?: string,
    sagaExecutor?: SagaExecutor,
    indexingService?: IndexingService | null,
    correlationId?: string
  ): Promise<RecordData> {
    // Import saga components dynamically to avoid circular dependencies
    const { PublishDraftSaga } = await import('../saga/publish-draft-saga.js');
    const {
      SagaExecutor,
      SagaStateStore,
      IdempotencyManager,
      ResourceLockManager,
    } = await import('../saga/index.js');

    // Create saga executor if not provided
    let executor = sagaExecutor;
    if (!executor) {
      const stateStore = new SagaStateStore(this.db);
      const idempotencyManager = new IdempotencyManager(stateStore);
      const lockManager = new ResourceLockManager(this.db);
      executor = new SagaExecutor(stateStore, idempotencyManager, lockManager);
    }

    // Create saga instance
    const saga = new PublishDraftSaga(
      this.db,
      this,
      this.git,
      this.hooks,
      indexingService || null, // Will be set if provided
      this.dataDir
    );

    // Scope the idempotency key to the draft's actual CONTENT + target status,
    // not just (user, draftId). The derived key otherwise collapses every
    // publish of one record by one user onto a single key, so a re-publish
    // after an edit — same record id, within the dedupe TTL — collides with the
    // previous publish and is answered with its cached result, silently dropping
    // the edited draft (the FA-CORE-008 follow-up: "include targetStatus in
    // derived publish keys"). Hashing the draft body means a TRUE retry
    // (identical content + target) still maps to the same key and is correctly
    // deduped, while an edited republish (or a different target) gets a fresh key.
    const draftForKey = await this.db.getDraft(draftId).catch(() => null);
    const opDigest = createHash('sha256')
      .update(
        JSON.stringify({
          draftId,
          targetStatus: targetStatus ?? draftForKey?.status ?? null,
          title: draftForKey?.title ?? null,
          status: draftForKey?.status ?? null,
          markdown_body: draftForKey?.markdown_body ?? null,
          metadata: draftForKey?.metadata ?? null,
        })
      )
      .digest('hex');

    // Create context
    const context = {
      correlationId: correlationId || `publish-${draftId}-${Date.now()}`,
      startedAt: new Date(),
      draftId,
      targetStatus,
      user,
      idempotencyKey: `publish:${draftId}:${opDigest}`,
      metadata: {
        recordId: draftId,
        draftId,
      },
    };

    // Execute saga
    const result = await executor.execute<PublishDraftContext, RecordData>(
      saga,
      context
    );

    // Emit the domain audit entry for the publish.
    //
    // `PublishDraftSaga` has two branches and only one of them audited:
    // publishing a draft whose record does NOT yet exist goes through
    // `RecordManager.createRecordWithId`, which writes a `create_record` entry,
    // while RE-publishing over an existing record writes the row with
    // `this.db.updateRecord(...)` directly and produced no audit row at all.
    // So the audit trail silently lost every republish — exactly the edit path
    // most worth auditing. Emitting `publish_record` here covers both branches
    // uniformly (the create branch keeps its `create_record` entry too, which
    // is correct: the record really was created).
    //
    // Written after `execute()` resolves: the executor THROWS on step failure
    // or timeout, so reaching this line means the publish committed.
    await this.writeAudit({
      action: 'publish_record',
      resourceType: 'record',
      resourceId: draftId,
      userId: typeof user?.id === 'number' ? user.id : undefined,
      message: `Published draft ${draftId}${
        targetStatus ? ` as ${targetStatus}` : ''
      }`,
    });

    return result.result;
  }

  /**
   * Create a record using the saga pattern
   * This orchestrates the multi-step process of creating a published record
   */
  async createRecordSaga(
    ...args: Parameters<RecordSagas['createRecordSaga']>
  ): Promise<RecordData> {
    return this.sagas.createRecordSaga(...args);
  }
}
