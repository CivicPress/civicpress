/**
 * Frontmatter + publish helpers for RecordsService.
 *
 * Phase 2d W2-T8: extracted verbatim from the prior monolithic
 * records-service.ts. Method bodies unchanged; `this.foo` rewritten to
 * `this.deps.foo`, `this.normalizeDateString` → module helper,
 * `this.getRecord` → injected callback from the orchestrator.
 */

import {
  CivicPress,
  RecordManager,
  RecordParser,
  RecordData,
  WorkflowConfigManager,
  userCan,
  DatabaseService,
  Logger,
} from '@civicpress/core';
import type { AuthUser, Geography, TableInfoRow } from '@civicpress/core';
import { HttpError } from '../../utils/http-error.js';
import { normalizeDateString } from './helpers.js';
import { assertStatusWritableByRole } from './status-transition-guard.js';
import { canSeeStatus } from './visibility.js';

/** Hybrid envelope returned by getDraftOrRecord — covers both draft + record paths. */
interface DraftOrRecord {
  id: string;
  title?: string;
  type?: string;
  status?: string;
  workflowState?: string;
  markdownBody?: string;
  content?: string;
  metadata: Record<string, unknown>;
  geography?: Geography;
  attachedFiles: unknown[];
  linkedRecords: unknown[];
  linkedGeographyFiles: unknown[];
  authors?: RecordData['authors'];
  source?: RecordData['source'];
  author?: string;
  created_by?: string;
  created_at: string | null | undefined;
  updated_at: string | null | undefined;
  last_draft_saved_at?: string | null;
  path?: string;
  commit_ref?: string;
  commit_signature?: string;
  isDraft: boolean;
  /** Draft rows only: the version an editor's next save is based on. */
  draftVersion?: number;
  /**
   * Draft rows only: the version of the record the public reads, or null
   * when the record was never published. Lets the editor say "the public
   * still sees the version of <date>" (S11).
   */
  publishedVersion?: { status: string; updatedAt: string | null } | null;
}

function parseJsonObject(
  value: string | undefined | null
): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonArray<T = unknown>(value: string | undefined | null): T[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseGeography(
  value: string | undefined | null
): Geography | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as Geography;
  } catch {
    return undefined;
  }
}

export interface RecordsFrontmatterAndPublishDeps {
  civicPress: CivicPress;
  recordManager: RecordManager;
  /** Workflow config — enforces the target status at publish (FA-API-008). */
  workflowManager: WorkflowConfigManager;
  db: DatabaseService;
  logger: Logger;
  /**
   * Callback to RecordsCrud.getRecord — required because
   * getDraftOrRecord falls back to the published-record path when no
   * draft is found, and we don't want to thread the entire CRUD collab.
   * Returns the published-record api envelope shape; we re-narrow into
   * DraftOrRecord at the call site since the field set is a superset.
   */
  getRecord: (id: string) => Promise<unknown>;
}

export class RecordsFrontmatterAndPublish {
  constructor(private readonly deps: RecordsFrontmatterAndPublishDeps) {}

  async getFrontmatterYaml(
    id: string,
    user: AuthUser | undefined
  ): Promise<string | null> {
    const recordData = await this.getDraftOrRecord(id, user);
    if (!recordData) {
      return null;
    }

    // PUBLISHED-ONLY GATE. This endpoint serves the record's frontmatter and
    // full markdown body, so it needs the same status gate as the list and
    // by-id reads — otherwise it is the way around them. Null becomes a 404 in
    // the handler, which is the right answer: the existence of an unpublished
    // record at a given id is not public either.
    if (
      !(await canSeeStatus(user, recordData.status, recordData.workflowState))
    ) {
      return null;
    }

    const record: RecordData = {
      id: recordData.id,
      title: recordData.title || '',
      type: recordData.type || '',
      status: recordData.status || 'draft',
      workflowState: recordData.workflowState,
      content: recordData.markdownBody || recordData.content || '',
      metadata: recordData.metadata || {},
      geography: recordData.geography,
      attachedFiles: recordData.attachedFiles as RecordData['attachedFiles'],
      linkedRecords: recordData.linkedRecords as RecordData['linkedRecords'],
      linkedGeographyFiles:
        recordData.linkedGeographyFiles as RecordData['linkedGeographyFiles'],
      author: recordData.author || recordData.created_by || 'unknown',
      authors: recordData.authors,
      created_at:
        normalizeDateString(recordData.created_at) || new Date().toISOString(),
      updated_at:
        normalizeDateString(
          recordData.updated_at || recordData.last_draft_saved_at
        ) || new Date().toISOString(),
      source: recordData.source,
      commit_ref: recordData.commit_ref,
      commit_signature: recordData.commit_signature,
    };

    const fullMarkdown = RecordParser.serializeToMarkdown(record);
    const frontmatterMatch = fullMarkdown.match(/^---\n([\s\S]*?)\n---/);
    if (frontmatterMatch && frontmatterMatch[1]) {
      return frontmatterMatch[1].trim();
    }

    const frontmatter = RecordParser.buildFrontmatter(record);
    const yaml = await import('js-yaml');
    return yaml.dump(frontmatter, { indent: 2, lineWidth: 0 });
  }

  /**
   * Get a draft or published record. Checks drafts first when the user
   * can edit; falls back to the published record path.
   */
  async getDraftOrRecord(
    id: string,
    user: AuthUser | undefined
  ): Promise<DraftOrRecord | null> {
    // Anonymous callers can't access drafts; skip the userCan check and
    // fall through to the published-record path.
    const canEdit = user
      ? await userCan(user, 'records:edit', { action: 'edit' })
      : false;

    if (canEdit) {
      const draft = await this.deps.db.getDraft(id);
      if (draft) {
        const publishedVersion = await this.publishedVersionOf(id);
        const dbWorkflowState = draft.workflow_state;

        if (dbWorkflowState === undefined && !('workflow_state' in draft)) {
          this.deps.logger.warn(
            'workflow_state missing from draft, attempting column migration',
            { id: draft.id }
          );
          try {
            const adapter = this.deps.civicPress
              .getDatabaseService()
              .getAdapter();
            const tableInfo = await adapter.query<TableInfoRow>(
              'PRAGMA table_info(record_drafts)'
            );
            const hasColumn = tableInfo.some(
              (col) => col.name === 'workflow_state'
            );
            if (!hasColumn) {
              await adapter.execute(
                "ALTER TABLE record_drafts ADD COLUMN workflow_state TEXT DEFAULT 'draft'"
              );
              this.deps.logger.info(
                'Added workflow_state column to record_drafts in getDraftOrRecord',
                { id: draft.id }
              );
            }
            const refreshedDraft = await this.deps.db.getDraft(draft.id);
            if (refreshedDraft && 'workflow_state' in refreshedDraft) {
              const refreshedValue = refreshedDraft.workflow_state || 'draft';
              return {
                id: refreshedDraft.id,
                title: refreshedDraft.title,
                type: refreshedDraft.type,
                status: refreshedDraft.status,
                workflowState: refreshedValue,
                markdownBody: refreshedDraft.markdown_body,
                metadata: parseJsonObject(refreshedDraft.metadata),
                geography: parseGeography(refreshedDraft.geography),
                attachedFiles: parseJsonArray(refreshedDraft.attached_files),
                linkedRecords: parseJsonArray(refreshedDraft.linked_records),
                linkedGeographyFiles: parseJsonArray(
                  refreshedDraft.linked_geography_files
                ),
                author: refreshedDraft.author,
                created_by: refreshedDraft.created_by,
                created_at: normalizeDateString(refreshedDraft.created_at),
                updated_at: normalizeDateString(refreshedDraft.updated_at),
                last_draft_saved_at: normalizeDateString(
                  refreshedDraft.last_draft_saved_at
                ),
                isDraft: true,
                draftVersion: refreshedDraft.version,
                publishedVersion,
              };
            }
          } catch (error) {
            this.deps.logger.error(
              'Failed to add workflow_state column in getDraftOrRecord',
              { id: draft.id, error }
            );
          }
        }

        return {
          id: draft.id,
          title: draft.title,
          type: draft.type,
          status: draft.status,
          workflowState:
            dbWorkflowState !== undefined &&
            dbWorkflowState !== null &&
            dbWorkflowState !== ''
              ? dbWorkflowState
              : 'draft',
          markdownBody: draft.markdown_body,
          metadata: parseJsonObject(draft.metadata),
          geography: parseGeography(draft.geography),
          attachedFiles: parseJsonArray(draft.attached_files),
          linkedRecords: parseJsonArray(draft.linked_records),
          linkedGeographyFiles: parseJsonArray(draft.linked_geography_files),
          author: draft.author,
          created_by: draft.created_by,
          created_at: normalizeDateString(draft.created_at),
          updated_at: normalizeDateString(draft.updated_at),
          last_draft_saved_at: normalizeDateString(draft.last_draft_saved_at),
          isDraft: true,
          draftVersion: draft.version,
          publishedVersion,
        };
      }
    }

    const record = (await this.deps.getRecord(id)) as
      | (DraftOrRecord & { workflowState?: string; content?: string })
      | null;
    if (record) {
      return {
        ...record,
        workflowState: record.workflowState || 'draft',
        isDraft: false,
        markdownBody: record.content,
      };
    }

    return null;
  }

  /** The record row behind a draft (status, last change), if any. */
  private async publishedVersionOf(
    id: string
  ): Promise<DraftOrRecord['publishedVersion']> {
    try {
      const row = await this.deps.db.getRecord(id);
      if (!row) return null;
      return {
        status: String(row.status ?? ''),
        updatedAt: normalizeDateString(row.updated_at) ?? null,
      };
    } catch {
      return null;
    }
  }

  /**
   * Publish a draft via the saga path. Creates the record file and moves
   * the draft into the records table.
   */
  async publishDraft(
    id: string,
    user: AuthUser,
    targetStatus?: string
  ): Promise<{
    id: string;
    title: string;
    type: string;
    status: string;
    workflowState?: string | null;
    content?: string;
    metadata: Record<string, unknown>;
    authors?: RecordData['authors'];
    source?: RecordData['source'];
    geography?: Geography;
    attachedFiles: RecordData['attachedFiles'];
    linkedRecords: RecordData['linkedRecords'];
    linkedGeographyFiles: RecordData['linkedGeographyFiles'];
    path?: string;
    created_at: string | null | undefined;
    updated_at: string | null | undefined;
    author?: string;
    commit_ref?: string;
    commit_signature?: string;
  }> {
    const draft = await this.deps.db.getDraft(id);
    if (!draft) {
      // Nothing to publish is the caller's mistake (the record may exist with
      // no draft), not a server fault: a plain Error surfaced as a 500.
      throw new HttpError(404, 'Draft not found', 'DRAFT_NOT_FOUND', {
        details: { id },
      });
    }

    const hasPermission = await userCan(user, 'records:edit', {
      recordType: draft.type,
      action: 'edit',
    });

    if (!hasPermission) {
      throw new Error(
        `Permission denied: Cannot publish records of type '${draft.type}'`
      );
    }

    // A draft marked "Internal only" is not published (the publish saga
    // refuses it too; answered here so the caller gets a 409, not a 500).
    if (draft.workflow_state === 'internal_only') {
      throw new HttpError(
        409,
        'This draft is marked internal only: change its editorial state before publishing',
        'DRAFT_INTERNAL_ONLY',
        { details: { id } }
      );
    }

    // FA-API-008: publishing sets the record's LEGAL status. `records:edit` is
    // authority to publish, not to place the record at an arbitrary GATED
    // status (a transition target, or any public status) — otherwise a clerk
    // could draft-then-publish straight to 'approved'/'published'/'archived',
    // skipping the review chain. The final status must be a valid transition
    // for this role.
    // Re-audit: validate the EFFECTIVE final status — the explicit targetStatus
    // OR, when the publish body omits it, the draft's own status. The draft
    // status is already guarded at create/update, but re-checking here means an
    // empty-body publish can never land a gated status the role couldn't
    // reach (the exact draft-then-publish bypass the re-audit found).
    //
    // From-status: the published record's status, or the initial status for a
    // first publish. For a first publish with an EXPLICIT target, a valid
    // transition from the draft's own status is accepted too, because that is
    // the status GET /:id/transitions lists from — so a config with
    // approved -> published but no draft -> published publishes an approved
    // draft, as the dialog offered. Not when the draft already sits at the
    // target: the guard passes "no change" unchecked, and that would let a
    // draft written before this rule publish at its own unvetted status.
    const effectiveStatus =
      typeof targetStatus === 'string' ? targetStatus : draft.status;
    if (typeof effectiveStatus === 'string') {
      const statuses = await this.deps.workflowManager.getAvailableStatuses(
        draft.type
      );
      // A workflows.yml without a usable `statuses` list has no initial
      // status: judge from 'draft' (as updateDraft does) rather than skip the
      // check, which let any role create or publish at a public status.
      const initialStatus = statuses[0] || 'draft';
      const published = (await this.deps.getRecord(id).catch(() => null)) as {
        status?: string;
      } | null;
      const fromStatus = published?.status || initialStatus;
      if (fromStatus) {
        const check = (from: string) =>
          assertStatusWritableByRole(this.deps.workflowManager, {
            fromStatus: from,
            toStatus: effectiveStatus,
            type: draft.type,
            userRole: user.role,
          });
        const draftFrom =
          !published &&
          typeof targetStatus === 'string' &&
          typeof draft.status === 'string' &&
          draft.status !== targetStatus &&
          draft.status !== fromStatus
            ? draft.status
            : null;
        try {
          await check(fromStatus);
        } catch (error) {
          if (!draftFrom) throw error;
          // Re-throw the first refusal (its reason names the first-publish
          // rule) unless the draft's own status gets there.
          await check(draftFrom).catch(() => {
            throw error;
          });
        }
      }
    }

    const record = await this.deps.recordManager.publishDraft(
      id,
      user,
      targetStatus,
      undefined,
      this.deps.civicPress.getIndexingService(),
      `publish-${id}-${Date.now()}`
    );

    return {
      id: record.id,
      title: record.title,
      type: record.type,
      status: record.status,
      workflowState: record.workflowState || null,
      content: record.content,
      metadata: record.metadata || {},
      authors: record.authors,
      source: record.source,
      geography: record.geography,
      attachedFiles: record.attachedFiles || [],
      linkedRecords: record.linkedRecords || [],
      linkedGeographyFiles: record.linkedGeographyFiles || [],
      path: record.path,
      created_at: normalizeDateString(record.created_at),
      updated_at: normalizeDateString(record.updated_at),
      author: record.author,
      commit_ref: record.commit_ref,
      commit_signature: record.commit_signature,
    };
  }
}
