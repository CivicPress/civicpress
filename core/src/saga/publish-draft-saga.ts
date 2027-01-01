/**
 * Publish Draft Saga
 *
 * Orchestrates the multi-step process of publishing a draft record.
 */

import { Saga, SagaContext, SagaStep } from './types.js';
import { BaseSagaStep } from './saga-step.js';
import { DatabaseService } from '../database/database-service.js';
import { toDbTimestamp } from '../database/stores/record-store.js';
import { RecordManager, RecordData } from '../records/record-manager.js';
import { GitEngine } from '../git/git-engine.js';
import { HookSystem } from '../hooks/hook-system.js';
import { IndexingService } from '../indexing/indexing-service.js';
import { AuthUser } from '../auth/auth-service.js';
import { CreateRecordRequest } from '../civic-core.js';
import { coreDebug, coreError } from '../utils/core-output.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { RecordParser } from '../records/record-parser.js';
import { RecordSchemaValidator } from '../records/record-schema-validator.js';
import { ensureDirectoryForRecordPath } from '../utils/record-paths.js';
import { parseFrontmatter } from '../utils/frontmatter.js';
import {
  DraftInternalOnlyError,
  RecordValidationError,
} from '../errors/domain-errors.js';
import {
  keepServerOwnedFields,
  serverOwnedFieldsLockKey,
  stripServerOwnedFields,
} from '../records/server-owned-fields.js';
import { ResourceLockManager } from './resource-lock.js';

/**
 * Context for PublishDraft saga
 */
export interface PublishDraftContext extends SagaContext {
  /** Draft ID to publish */
  draftId: string;
  /** Target status for published record */
  targetStatus?: string;
  /** User performing the publish (overrides SagaContext user with AuthUser) */
  user: AuthUser;
  /** Draft data (loaded in step 1) */
  draft?: Record<string, unknown>;
  /** Record data (created/updated in step 1) */
  record?: RecordData;
  /** File path (created in step 2) */
  filePath?: string;
  /** Git commit hash (from step 3) */
  commitHash?: string;
  /** Whether record already existed (for compensation logic) */
  recordExisted?: boolean;
  /** Snapshot of the deleted draft (captured in step 4 to enable rollback) */
  deletedDraftBackup?: Record<string, unknown>;
}

/**
 * Step 1: Move from record_drafts to records table (ACID)
 */
class MoveToRecordsStep extends BaseSagaStep<PublishDraftContext, RecordData> {
  name = 'MoveToRecords';
  isCompensatable = true;
  timeout = 30000; // 30 seconds

  constructor(
    private db: DatabaseService,
    private recordManager: RecordManager
  ) {
    super(30000);
  }

  async execute(context: PublishDraftContext): Promise<RecordData> {
    this.logStep('start', context);

    try {
      // Read the record and write it under the lock its server-owned fields'
      // writers take (mergeCapture), so a capture write cannot land between
      // the read and the write and be overwritten by this stale snapshot.
      const record = await new ResourceLockManager(this.db).withExternalLock(
        serverOwnedFieldsLockKey(context.draftId),
        'publish-draft',
        () => this.moveToRecords(context)
      );
      context.record = record;
      this.logStep('complete', context, record);

      return record;
    } catch (error) {
      this.logStep('fail', context, undefined, error as Error);
      throw error;
    }
  }

  private async moveToRecords(
    context: PublishDraftContext
  ): Promise<RecordData> {
    // Get draft
    const draft = await this.db.getDraft(context.draftId);
    if (!draft) {
      throw new Error(`Draft not found: ${context.draftId}`);
    }
    if (draft.workflow_state === 'internal_only') {
      throw new DraftInternalOnlyError(context.draftId);
    }

    context.draft = draft;

    // Use target status or draft's current status (schema default: 'draft')
    const finalStatus = context.targetStatus || draft.status || 'draft';

    // Check if record already exists
    const existingRecord = await this.db.getRecord(context.draftId);
    context.recordExisted = !!existingRecord;

    let record: RecordData;

    if (existingRecord) {
      // Record exists: UPDATE it
      // We need to update the DB without calling updateRecordFile (saga handles file separately)
      // So we'll update the DB directly
      //
      // The draft replaces the record's metadata and attachments, EXCEPT
      // what the server wrote onto the record (BroadcastBox capture and
      // recording, transcript, document number) and the draft minutes the
      // draft does not hold: the draft was taken before those writes or
      // never loaded them. See server-owned-fields.
      const kept = keepServerOwnedFields(
        {
          metadata: existingRecord.metadata,
          attachedFiles: existingRecord.attached_files,
        },
        {
          metadata: draft.metadata ? JSON.parse(draft.metadata) : {},
          attachedFiles: draft.attached_files
            ? JSON.parse(draft.attached_files)
            : undefined,
        }
      );
      const now = new Date().toISOString();
      // S12: the creation date never changes on a publish. Before the fix,
      // the row of a record published from a draft held the time of its
      // FIRST publication, while metadata.created kept the real date; take
      // the earliest of the two, which also repairs such a record.
      const createdAt =
        earliestDate(
          metadataCreated(existingRecord.metadata),
          existingRecord.created_at
        ) ?? now;
      kept.metadata = {
        ...kept.metadata,
        created: createdAt,
        updated: now,
      };
      const updatedRecord: RecordData = {
        ...existingRecord,
        author: existingRecord.author || draft.author || '',
        created_at: createdAt,
        title: draft.title,
        content: draft.markdown_body,
        status: finalStatus,
        workflowState: null, // Clear editorial state (published records have no workflowState)
        updated_at: now,
        metadata: kept.metadata,
        geography: draft.geography ? JSON.parse(draft.geography) : undefined,
        attachedFiles: kept.attachedFiles as RecordData['attachedFiles'],
        linkedRecords: draft.linked_records
          ? JSON.parse(draft.linked_records)
          : undefined,
        linkedGeographyFiles: draft.linked_geography_files
          ? JSON.parse(draft.linked_geography_files)
          : undefined,
      };

      // Ensure path is set (use existing path or generate new one)
      if (!updatedRecord.path) {
        const { buildRecordRelativePath } =
          await import('../utils/record-paths.js');
        updatedRecord.path = buildRecordRelativePath(
          updatedRecord.type,
          updatedRecord.id,
          updatedRecord.created_at
        );
      }

      // Update in database directly (without file operations)
      const dbUpdates: Record<string, unknown> = {
        title: updatedRecord.title,
        content: updatedRecord.content,
        status: updatedRecord.status,
        workflow_state: null, // Clear editorial state
        updated_at: updatedRecord.updated_at,
        // Compared as times: the row holds the database's text form, so a
        // text comparison rewrote the date of every older record (Mac check).
        ...(toDbTimestamp(createdAt) !==
          toDbTimestamp(existingRecord.created_at) && {
          created_at: createdAt,
        }),
        geography: updatedRecord.geography
          ? JSON.stringify(updatedRecord.geography)
          : undefined,
        attached_files: updatedRecord.attachedFiles
          ? JSON.stringify(updatedRecord.attachedFiles)
          : undefined,
        linked_records: updatedRecord.linkedRecords
          ? JSON.stringify(updatedRecord.linkedRecords)
          : undefined,
        linked_geography_files: updatedRecord.linkedGeographyFiles
          ? JSON.stringify(updatedRecord.linkedGeographyFiles)
          : undefined,
        metadata: JSON.stringify({
          ...updatedRecord.metadata,
          ...(updatedRecord.authors && { authors: updatedRecord.authors }),
          ...(updatedRecord.source && { source: updatedRecord.source }),
        }),
      };

      await this.db.updateRecord(context.draftId, dbUpdates);

      record = updatedRecord;
    } else {
      // Record doesn't exist: CREATE it
      const createRequest: CreateRecordRequest = {
        title: draft.title,
        type: draft.type,
        content: draft.markdown_body,
        // A draft never sets server-owned keys, on a first publish either
        // (see server-owned-fields).
        metadata: stripServerOwnedFields(
          draft.metadata ? JSON.parse(draft.metadata) : {}
        ),
        geography: draft.geography ? JSON.parse(draft.geography) : undefined,
        attachedFiles: draft.attached_files
          ? JSON.parse(draft.attached_files)
          : undefined,
        linkedRecords: draft.linked_records
          ? JSON.parse(draft.linked_records)
          : undefined,
        linkedGeographyFiles: draft.linked_geography_files
          ? JSON.parse(draft.linked_geography_files)
          : undefined,
        status: finalStatus,
        workflowState: null, // Clear editorial state (published records have no workflowState)
        // The draft row's CURRENT_TIMESTAMP form has no zone: read as UTC
        // (new Date() alone would take it as server-local time).
        createdAt: earliestDate(draft.created_at) ?? undefined,
        updatedAt: new Date().toISOString(),
        skipFileGeneration: true, // Saga will handle file creation separately
      };

      record = await this.recordManager.createRecordWithId(
        context.draftId,
        createRequest,
        context.user
      );
    }

    return record;
  }

  async compensate(
    context: PublishDraftContext,
    result: RecordData
  ): Promise<void> {
    // If record was created (didn't exist before), delete it
    if (!context.recordExisted && result) {
      try {
        await this.db
          .getAdapter()
          .execute('DELETE FROM records WHERE id = ?', [result.id]);
        coreDebug(
          `Compensated: Deleted record ${result.id} from records table`,
          {
            recordId: result.id,
            correlationId: context.correlationId,
          }
        );
      } catch (error) {
        coreError(
          `Failed to compensate MoveToRecords step: ${result.id}`,
          'SAGA_COMPENSATION_ERROR',
          {
            recordId: result.id,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        throw error;
      }
    }
    // If record was updated, we can't easily rollback without storing previous state
    // This is a limitation - in production, we might want to store previous state
  }
}

/**
 * Step 2: Create/update file in Git working tree
 */
class CreateOrUpdateFileStep extends BaseSagaStep<PublishDraftContext, string> {
  name = 'CreateOrUpdateFile';
  isCompensatable = true;
  timeout = 30000; // 30 seconds

  constructor(
    private recordManager: RecordManager,
    private dataDir: string,
    private db: DatabaseService
  ) {
    super(30000);
  }

  async execute(context: PublishDraftContext): Promise<string> {
    this.logStep('start', context);

    if (!context.record) {
      throw new Error('Record not available in context');
    }

    const filePath = context.record.path;
    if (!filePath) {
      throw new Error(`Record ${context.record.id} has no path`);
    }

    try {
      // The file is written from MoveToRecords' snapshot. A server write can
      // land on the row after that step released the lock (and the
      // transcription write-back takes none): re-read the row under the lock
      // and take its server-owned fields, so the file says what the row says.
      await new ResourceLockManager(this.db).withExternalLock(
        serverOwnedFieldsLockKey(context.record.id),
        'publish-draft-file',
        async () => {
          const row = await this.db.getRecord(context.record!.id);
          if (row) {
            const current = context.record!;
            const kept = keepServerOwnedFields(
              { metadata: row.metadata, attachedFiles: row.attached_files },
              {
                metadata: current.metadata ?? {},
                attachedFiles: current.attachedFiles as
                  | Array<{ id?: unknown } & Record<string, unknown>>
                  | undefined,
              }
            );
            context.record = {
              ...current,
              metadata: kept.metadata,
              attachedFiles: kept.attachedFiles as RecordData['attachedFiles'],
            };
          }
          await this.writeRecordFile(context.record!, filePath);
        }
      );

      context.filePath = filePath;
      this.logStep('complete', context, filePath);

      return filePath;
    } catch (error) {
      this.logStep('fail', context, undefined, error as Error);
      throw error;
    }
  }

  private async writeRecordFile(
    record: RecordData,
    filePath: string
  ): Promise<void> {
    // Normalize source field
    const normalizedRecord = { ...record };
    if (
      normalizedRecord.source &&
      typeof normalizedRecord.source === 'string'
    ) {
      normalizedRecord.source = {
        reference: normalizedRecord.source,
      };
    }

    // Create markdown content
    const content = this.createMarkdownContent(normalizedRecord);

    // Validate schema
    const { data: frontmatter } = parseFrontmatter(content);
    const normalizedFrontmatter =
      this.normalizeFrontmatterForValidation(frontmatter);

    const schemaValidation = RecordSchemaValidator.validate(
      normalizedFrontmatter,
      record.type,
      {
        includeModuleExtensions: true,
        includeTypeExtensions: true,
        strict: false,
      }
    );

    if (!schemaValidation.isValid && schemaValidation.errors.length > 0) {
      const errorMessages = schemaValidation.errors
        .map((err) => `${err.field}: ${err.message}`)
        .join('; ');
      throw new RecordValidationError(
        `Schema validation failed: ${errorMessages}`,
        { recordId: record.id, validationErrors: schemaValidation.errors }
      );
    }

    // Ensure directory exists
    ensureDirectoryForRecordPath(this.dataDir, filePath);
    const fullPath = path.join(this.dataDir, filePath);

    // Write file (without committing)
    await fs.writeFile(fullPath, content, 'utf8');
  }

  async compensate(
    context: PublishDraftContext,
    result: string
  ): Promise<void> {
    // Delete the file if it was created
    if (result) {
      try {
        const fullPath = path.join(this.dataDir, result);
        await fs.unlink(fullPath).catch(() => {
          // File might not exist, that's okay
        });
        coreDebug(`Compensated: Deleted file ${result}`, {
          filePath: result,
          correlationId: context.correlationId,
        });
      } catch (error) {
        coreError(
          `Failed to compensate CreateOrUpdateFile step: ${result}`,
          'SAGA_COMPENSATION_ERROR',
          {
            filePath: result,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        // Don't throw - file cleanup is best effort
      }
    }
  }

  private createMarkdownContent(record: RecordData): string {
    // Use RecordParser to serialize record to markdown
    return RecordParser.serializeToMarkdown(record);
  }

  private normalizeFrontmatterForValidation(
    frontmatter: Record<string, unknown>
  ): Record<string, unknown> {
    const normalized = { ...frontmatter };
    // Convert Date objects to ISO strings
    if (normalized.created && normalized.created instanceof Date) {
      normalized.created = normalized.created.toISOString();
    }
    if (normalized.updated && normalized.updated instanceof Date) {
      normalized.updated = normalized.updated.toISOString();
    }
    return normalized;
  }
}

/**
 * Step 3: Commit to Git (Authoritative - no rollback)
 */
class CommitToGitStep extends BaseSagaStep<PublishDraftContext, string> {
  name = 'CommitToGit';
  isCompensatable = false; // Git commits are never rolled back
  timeout = 30000; // 30 seconds

  constructor(private git: GitEngine) {
    super(30000);
  }

  async execute(context: PublishDraftContext): Promise<string> {
    this.logStep('start', context);

    if (!context.record || !context.filePath) {
      throw new Error('Record and filePath not available in context');
    }

    try {
      const record = context.record;
      const filePath = context.filePath;
      const message = context.recordExisted
        ? `Update record: ${record.title}`
        : `Create record: ${record.title}`;

      // Commit to Git
      const commitHash = await this.git.commit(message, [filePath]);

      context.commitHash = commitHash;
      this.logStep('complete', context, commitHash);

      return commitHash;
    } catch (error) {
      this.logStep('fail', context, undefined, error as Error);
      throw error;
    }
  }
}

/**
 * Step 4: Delete from record_drafts (ACID)
 */
class DeleteDraftStep extends BaseSagaStep<PublishDraftContext, void> {
  name = 'DeleteDraft';
  isCompensatable = true;
  timeout = 10000; // 10 seconds

  constructor(private db: DatabaseService) {
    super(10000);
  }

  async execute(context: PublishDraftContext): Promise<void> {
    this.logStep('start', context);

    try {
      // Snapshot the draft BEFORE deleting so compensate() can restore it.
      // Fire-and-forget steps run after this one, but a future failing step
      // (or a DB hiccup) would otherwise lose the draft permanently while the
      // irreversible git commit stands.
      const backup = await this.db.getDraft(context.draftId);
      if (backup) {
        context.deletedDraftBackup = backup as Record<string, unknown>;
      }
      await this.db.deleteDraft(context.draftId);
      this.logStep('complete', context);
    } catch (error) {
      this.logStep('fail', context, undefined, error as Error);
      throw error;
    }
  }

  async compensate(context: PublishDraftContext): Promise<void> {
    const backup = context.deletedDraftBackup;
    if (!backup) {
      coreDebug(`Draft ${context.draftId} deletion had no backup to restore`, {
        draftId: context.draftId,
        correlationId: context.correlationId,
      });
      return;
    }
    try {
      // Re-create the draft from the snapshot so a failed publish leaves the
      // author's CONTENT intact (no manual intervention needed). Note:
      // createDraft does not accept timestamps, so the restored draft gets
      // fresh created_at/updated_at/last_draft_saved_at — content and all
      // fields are preserved, only the original save times are not. That is
      // an acceptable trade for a rare rollback path.
      await this.db.createDraft({
        id: String(backup.id),
        title: String(backup.title),
        type: String(backup.type),
        status: backup.status as string | undefined,
        workflow_state: backup.workflow_state as string | undefined,
        markdown_body: (backup.markdown_body as string | null) ?? null,
        metadata: (backup.metadata as string | null) ?? null,
        geography: (backup.geography as string | null) ?? null,
        attached_files: (backup.attached_files as string | null) ?? null,
        linked_records: (backup.linked_records as string | null) ?? null,
        linked_geography_files:
          (backup.linked_geography_files as string | null) ?? null,
        author: String(backup.author ?? ''),
        created_by: String(backup.created_by ?? backup.author ?? ''),
        // Same version and last editor as before the delete, so the editor
        // that still has this draft open is not told of a conflict on its
        // next save after a failed publish.
        version:
          typeof backup.version === 'number' ? backup.version : undefined,
        last_edit_session: (backup.last_edit_session as string | null) ?? null,
      });
      coreDebug(`Restored draft ${context.draftId} after saga rollback`, {
        draftId: context.draftId,
        correlationId: context.correlationId,
      });
    } catch (error) {
      coreError(
        `Failed to restore draft ${context.draftId} during compensation`,
        'SAGA_DRAFT_RESTORE_ERROR',
        {
          draftId: context.draftId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }
}

/**
 * Step 5: Queue indexing (Derived - fire and forget)
 */
class QueueIndexingStep extends BaseSagaStep<PublishDraftContext, void> {
  name = 'QueueIndexing';
  isCompensatable = false; // Derived state
  timeout = 5000; // 5 seconds

  constructor(private indexingService: IndexingService | null) {
    super(5000);
  }

  async execute(context: PublishDraftContext): Promise<void> {
    this.logStep('start', context);

    if (!context.record) {
      // No record, nothing to index
      return;
    }

    // Indexing is fire-and-forget derived state; skip cleanly when no
    // indexing service is wired (callers may legitimately run without one).
    if (!this.indexingService) {
      this.logStep('complete', context);
      return;
    }

    try {
      // Queue indexing (fire and forget - don't wait)
      // Indexing service will handle retries
      this.indexingService
        .generateIndexes({
          types: [context.record.type],
        })
        .catch((error) => {
          // Log but don't fail - indexing is derived state
          coreDebug(
            `Indexing queued but failed (will retry): ${context.record?.id}`,
            {
              recordId: context.record?.id,
              error: error instanceof Error ? error.message : String(error),
            }
          );
        });

      this.logStep('complete', context);
    } catch (error) {
      // Don't fail saga for indexing errors
      this.logStep('fail', context, undefined, error as Error);
      // Swallow error - indexing is derived state
    }
  }
}

/**
 * Step 6: Emit hooks (Derived - fire and forget)
 */
class EmitHooksStep extends BaseSagaStep<PublishDraftContext, RecordData> {
  name = 'EmitHooks';
  isCompensatable = false; // Derived state
  timeout = 5000; // 5 seconds

  constructor(private hooks: HookSystem) {
    super(5000);
  }

  async execute(context: PublishDraftContext): Promise<RecordData> {
    this.logStep('start', context);

    if (!context.record) {
      throw new Error('Record not available in context');
    }

    try {
      // Emit hook (fire and forget - hooks handle their own retries)
      await this.hooks.emit('record:published', {
        record: context.record,
        user: context.user,
        action: 'publish',
      });

      this.logStep('complete', context);
    } catch (error) {
      // Don't fail saga for hook errors
      this.logStep('fail', context, undefined, error as Error);
      // Swallow error - hooks are derived state
      coreDebug(`Hook emission failed (will retry): record:published`, {
        recordId: context.record.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Return the record (saga result)
    return context.record;
  }
}

/**
 * Publish Draft Saga
 */
/** `metadata.created` of a record row (its metadata is stored as JSON). */
function metadataCreated(metadata: unknown): unknown {
  let value = metadata;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>).created
    : undefined;
}

/**
 * The earliest of the given dates as an ISO string, or null when none is a
 * date. SQLite's CURRENT_TIMESTAMP form (`2026-12-28 23:36:59`) is UTC.
 */
export function earliestDate(...values: unknown[]): string | null {
  let best: number | null = null;
  for (const value of values) {
    let ms = NaN;
    if (value instanceof Date) ms = value.getTime();
    else if (typeof value === 'string' && value.trim()) {
      const v = value.trim();
      ms = Date.parse(
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v)
          ? `${v.replace(' ', 'T')}Z`
          : v
      );
    }
    if (Number.isFinite(ms) && (best === null || ms < best)) best = ms;
  }
  return best === null ? null : new Date(best).toISOString();
}

export class PublishDraftSaga implements Saga<PublishDraftContext, RecordData> {
  name = 'PublishDraft';
  version = '1.0.0';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  steps: SagaStep<PublishDraftContext, any>[];

  constructor(
    db: DatabaseService,
    recordManager: RecordManager,
    git: GitEngine,
    hooks: HookSystem,
    indexingService: IndexingService | null,
    dataDir: string
  ) {
    this.steps = [
      new MoveToRecordsStep(db, recordManager),
      new CreateOrUpdateFileStep(recordManager, dataDir, db),
      new CommitToGitStep(git),
      new DeleteDraftStep(db),
      new QueueIndexingStep(indexingService),
      new EmitHooksStep(hooks),
    ];
  }

  validateContext(context: PublishDraftContext): {
    valid: boolean;
    errors?: string[];
  } {
    const errors: string[] = [];

    if (!context.draftId) {
      errors.push('draftId is required');
    }

    if (!context.user) {
      errors.push('user is required');
    }

    if (!context.correlationId) {
      errors.push('correlationId is required');
    }

    return {
      valid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
    };
  }
}
