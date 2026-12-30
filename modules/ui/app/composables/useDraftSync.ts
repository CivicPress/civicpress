import { ref } from 'vue';
import { prependTitleToMarkdown } from '~/composables/recordMarkdown';

/**
 * Which saved version of a draft the editor's copy is based on (bug 1,
 * 2026-12-28: a stale tab silently overwrote a newer saved draft).
 *
 * PUT /api/v1/records/:id/draft accepts `baseVersion` + `editSession`; a save
 * based on an outdated version is refused with 409 DRAFT_CONFLICT and
 * `details.currentVersion`. This composable holds the version learnt from the
 * load and from every save answer, the conflict while it is unresolved, and
 * whether the form still equals what was last loaded or saved. It makes no
 * API calls itself.
 */

/**
 * Loose form shape: RecordForm's `reactive({...})`, mutated from many places.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DraftForm = any;

/** The PUT /draft body built from the editor form (both save paths). */
export function buildDraftBody(form: DraftForm): Record<string, unknown> {
  return {
    title: form.title,
    type: form.type,
    status: form.status, // Legal status (stored in YAML + DB)
    workflowState: form.workflowState, // Internal editorial status (DB-only, never in YAML)
    markdownBody: prependTitleToMarkdown(form.title, form.markdownBody),
    metadata: {
      ...form.metadata,
      tags: form.tags,
      description: form.description,
    },
    geography: form.geography,
    attachedFiles: form.attachedFiles,
    linkedRecords: form.linkedRecords,
    linkedGeographyFiles: form.linkedGeographyFiles,
  };
}

interface ThrownApiError {
  errorCode?: string;
  data?: {
    error?: { code?: string; details?: { currentVersion?: unknown } };
  };
}

/** True when $civicApi threw the 409 DRAFT_CONFLICT of PUT /draft. */
export function isDraftConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as ThrownApiError;
  return (
    e.errorCode === 'DRAFT_CONFLICT' || e.data?.error?.code === 'DRAFT_CONFLICT'
  );
}

/** The draft's version at the time of the refusal; null = it no longer exists. */
export function draftConflictVersion(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const v = (err as ThrownApiError).data?.error?.details?.currentVersion;
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

/**
 * The server's reason when $civicApi threw a 403 INVALID_STATUS_TRANSITION
 * (the role may not move the record to the status it sent), else null.
 */
export function statusTransitionRefusal(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as ThrownApiError & {
    message?: string;
    data?: { error?: { message?: string } };
  };
  const code = e.errorCode ?? e.data?.error?.code;
  if (code !== 'INVALID_STATUS_TRANSITION') return null;
  return e.data?.error?.message || e.message || 'Status change not allowed';
}

// crypto.randomUUID is undefined on plain-http origins (a LAN address);
// getRandomValues is available everywhere.
function newEditSession(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const asVersion = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) ? v : null;

export interface DraftSave {
  /** The body to PUT, with baseVersion + editSession when versioned. */
  body: Record<string, unknown>;
  /** Call with the 200 answer's `data`. */
  done: (data: unknown) => void;
  /** Call with the thrown error; true when it was a DRAFT_CONFLICT. */
  conflicted: (err: unknown) => boolean;
}

export function useDraftSync(
  form: DraftForm,
  options: {
    /** False while the collaborative surface is active: send no version. */
    versioned: () => boolean;
  }
) {
  /** null = unknown: send no base version (unconditional save, as before). */
  const version = ref<number | null>(null);
  /**
   * S8: `updated_at` of the published record this copy was loaded from, when
   * there was no draft. Sent with a save on base 0, so the server can refuse
   * to start a draft from a copy someone has since edited and published.
   */
  let basePublishedAt: string | null = null;
  const conflict = ref<{ currentVersion: number | null } | null>(null);
  /** A publish or delete-draft of this editor is in flight or succeeded. */
  const closing = ref(false);
  const editSession = newEditSession();

  let syncedBody: string | null = null;
  let saves = 0;
  let loads = 0;
  let conflictRaisedAt = 0;

  const currentJson = () => JSON.stringify(buildDraftBody(form));

  /** The form was just filled from a server answer (load or reload). */
  const noteLoaded = (data: {
    isDraft?: boolean;
    draftVersion?: unknown;
    updated_at?: unknown;
  }) => {
    loads++;
    version.value = data?.isDraft ? asVersion(data.draftVersion) : 0;
    basePublishedAt =
      !data?.isDraft && typeof data?.updated_at === 'string'
        ? data.updated_at
        : null;
    conflict.value = null;
    syncedBody = currentJson();
  };

  /** The form equals what the server holds (no version information). */
  const markSynced = () => {
    syncedBody = currentJson();
  };

  const isClean = () => syncedBody !== null && syncedBody === currentJson();

  /**
   * Start a save. Returns null when an autosave must not be sent: a conflict
   * is unresolved, this editor is publishing or deleting the draft, or the
   * form is unchanged since the last load or save (so that "Load the newer
   * version" and the refresh after Save, which change the form
   * programmatically, do not send a save that would bump the version and put
   * another tab in conflict). An explicit save is always returned.
   */
  const beginSave = ({ explicit = false } = {}): DraftSave | null => {
    const json = currentJson();
    if (!explicit) {
      if (conflict.value || closing.value) return null;
      if (options.versioned() && json === syncedBody) return null;
    }
    const seq = ++saves;
    const loadsAtStart = loads;
    syncedBody = null;

    const body: Record<string, unknown> = JSON.parse(json);
    if (options.versioned() && version.value !== null) {
      body.baseVersion = version.value;
      body.editSession = editSession;
      if (version.value === 0 && basePublishedAt) {
        body.basePublishedAt = basePublishedAt;
      }
    }

    return {
      body,
      done: (data: unknown) => {
        const v = asVersion((data as { draftVersion?: unknown })?.draftVersion);
        if (v !== null) version.value = Math.max(version.value ?? 0, v);
        // A draft exists now: later saves are judged by its version.
        if (v !== null && v > 0) basePublishedAt = null;
        // An older save's answer must not clear a conflict raised after it.
        if (conflict.value && seq > conflictRaisedAt) conflict.value = null;
        if (seq === saves && loadsAtStart === loads) syncedBody = json;
      },
      conflicted: (err: unknown) => {
        if (!isDraftConflict(err)) return false;
        // Ignored after a reload (the person already chose) or while this
        // editor's own publish/delete removes the draft.
        if (loadsAtStart === loads && !closing.value) {
          conflict.value = { currentVersion: draftConflictVersion(err) };
          conflictRaisedAt = saves;
        }
        return true;
      },
    };
  };

  /**
   * S9: has the record changed on the server since this copy was loaded or
   * last saved? `data` is a fresh `?edit=true` answer. Unknown = changed.
   */
  const changedSince = (data: {
    isDraft?: boolean;
    draftVersion?: unknown;
    updated_at?: unknown;
  }): boolean => {
    if (data?.isDraft) return asVersion(data.draftVersion) !== version.value;
    // No draft on the server: unchanged only if this copy is a no-draft copy
    // of the same published version.
    if (version.value !== 0 || !basePublishedAt) return true;
    return (
      typeof data?.updated_at !== 'string' ||
      Date.parse(data.updated_at) !== Date.parse(basePublishedAt)
    );
  };

  /**
   * S9: show the conflict notice for a change found outside a save (the
   * person's text is kept until they choose).
   */
  const raiseConflict = (data: {
    isDraft?: boolean;
    draftVersion?: unknown;
  }) => {
    conflict.value = {
      currentVersion: data?.isDraft ? asVersion(data.draftVersion) : null,
    };
    conflictRaisedAt = saves;
  };

  /**
   * "Save mine anyway": base the next save on the version the server
   * reported. The person chose to overwrite, so the published copy their
   * text came from no longer matters (otherwise the S8 guard refuses the
   * save again and the choice loops).
   */
  const rebaseOnCurrent = () => {
    if (!conflict.value) return;
    version.value = conflict.value?.currentVersion ?? 0;
    basePublishedAt = null;
  };

  return {
    version,
    conflict,
    closing,
    editSession,
    noteLoaded,
    markSynced,
    isClean,
    changedSince,
    raiseConflict,
    beginSave,
    rebaseOnCurrent,
  };
}

export type DraftSync = ReturnType<typeof useDraftSync>;
