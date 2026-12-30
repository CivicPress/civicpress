import { describe, it, expect } from 'vitest';
import { reactive } from 'vue';
import {
  useDraftSync,
  isDraftConflict,
  draftConflictVersion,
} from '~/composables/useDraftSync';

// Bug 1 (2026-12-28): a stale tab silently overwrote a newer saved draft.
// useDraftSync is the editor's per-mount record of which draft version its
// copy is based on, and of an unresolved conflict.

function makeForm() {
  return reactive({
    id: 'rec-1',
    title: 'Title',
    type: 'bylaw',
    status: 'draft',
    workflowState: 'draft',
    markdownBody: 'Body',
    tags: [] as string[],
    description: '',
    geography: undefined,
    attachedFiles: [] as unknown[],
    linkedRecords: [] as unknown[],
    linkedGeographyFiles: [] as unknown[],
    metadata: { tags: [] as string[], description: '' },
  });
}

const conflictError = (currentVersion: number | null) => ({
  status: 409,
  errorCode: 'DRAFT_CONFLICT',
  data: {
    success: false,
    error: { code: 'DRAFT_CONFLICT', details: { currentVersion } },
  },
});

describe('isDraftConflict / draftConflictVersion', () => {
  it('recognises the plain object $civicApi throws for DRAFT_CONFLICT', () => {
    expect(isDraftConflict(conflictError(9))).toBe(true);
    expect(draftConflictVersion(conflictError(9))).toBe(9);
    expect(draftConflictVersion(conflictError(null))).toBeNull();
    // Fallback to the body's code when errorCode is missing.
    expect(
      isDraftConflict({
        status: 409,
        data: { error: { code: 'DRAFT_CONFLICT' } },
      })
    ).toBe(true);
  });

  it('ignores other errors', () => {
    expect(isDraftConflict({ status: 409, errorCode: 'RECORD_LOCKED' })).toBe(
      false
    );
    expect(isDraftConflict(new Error('network'))).toBe(false);
    expect(isDraftConflict(undefined)).toBe(false);
  });
});

describe('useDraftSync', () => {
  it('noteLoaded takes the version of a draft, 0 for a published record, unknown otherwise', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    expect(s.version.value).toBe(5);
    s.noteLoaded({ isDraft: false });
    expect(s.version.value).toBe(0);
    s.noteLoaded({ isDraft: true });
    expect(s.version.value).toBeNull();
  });

  it('sends baseVersion + editSession only when versioned and the version is known', () => {
    const form = makeForm();
    let versioned = true;
    const s = useDraftSync(form, { versioned: () => versioned });

    // Unknown version: no fields.
    let save = s.beginSave({ explicit: true })!;
    expect(save.body).not.toHaveProperty('baseVersion');
    expect(save.body).not.toHaveProperty('editSession');

    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    save = s.beginSave({ explicit: true })!;
    expect(save.body.baseVersion).toBe(5);
    expect(save.body.editSession).toBe(s.editSession);
    expect(save.body.markdownBody).toBe('# Title\n\nBody');

    versioned = false; // collaborative surface
    save = s.beginSave({ explicit: true })!;
    expect(save.body).not.toHaveProperty('baseVersion');
    expect(save.body).not.toHaveProperty('editSession');
  });

  it('editSession is 32 hex characters and differs per editor', () => {
    const a = useDraftSync(makeForm(), { versioned: () => true });
    const b = useDraftSync(makeForm(), { versioned: () => true });
    expect(a.editSession).toMatch(/^[0-9a-f]{32}$/);
    expect(b.editSession).toMatch(/^[0-9a-f]{32}$/);
    expect(a.editSession).not.toBe(b.editSession);
  });

  it('an autosave of an unchanged form (after load or after a save) sends nothing; explicit always sends', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    expect(s.beginSave()).toBeNull();
    expect(s.beginSave({ explicit: true })).not.toBeNull();

    form.markdownBody = 'Changed';
    const save = s.beginSave()!;
    expect(save).not.toBeNull();
    save.done({ draftVersion: 6 });
    expect(s.beginSave()).toBeNull();
    expect(s.isClean()).toBe(true);
    form.tags = ['new'];
    expect(s.isClean()).toBe(false);
  });

  it('done raises the version, never lowers it', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    form.markdownBody = 'a';
    const first = s.beginSave()!;
    form.markdownBody = 'b';
    const second = s.beginSave()!;
    second.done({ draftVersion: 7 });
    first.done({ draftVersion: 6 });
    expect(s.version.value).toBe(7);
  });

  it('a conflict pauses autosave until resolved; an explicit save still goes', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    form.markdownBody = 'mine';
    const save = s.beginSave()!;
    expect(save.conflicted(conflictError(9))).toBe(true);
    expect(s.conflict.value).toEqual({ currentVersion: 9 });
    form.markdownBody = 'mine, more';
    expect(s.beginSave()).toBeNull();
    expect(s.beginSave({ explicit: true })).not.toBeNull();
  });

  it('conflicted() returns false for other errors and sets no conflict', () => {
    const s = useDraftSync(makeForm(), { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    const save = s.beginSave({ explicit: true })!;
    expect(save.conflicted(new Error('offline'))).toBe(false);
    expect(s.conflict.value).toBeNull();
  });

  it('while closing (publish / delete in flight) autosave is off and a conflict answer raises no notice', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    form.markdownBody = 'x';
    const save = s.beginSave()!;
    s.closing.value = true;
    expect(save.conflicted(conflictError(null))).toBe(true);
    expect(s.conflict.value).toBeNull();
    form.markdownBody = 'y';
    expect(s.beginSave()).toBeNull();
  });

  it('rebaseOnCurrent bases the next save on currentVersion, or 0 when the draft is gone', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    s.beginSave({ explicit: true })!.conflicted(conflictError(9));
    s.rebaseOnCurrent();
    let save = s.beginSave({ explicit: true })!;
    expect(save.body.baseVersion).toBe(9);
    save.done({ draftVersion: 10 });
    expect(s.conflict.value).toBeNull();
    expect(s.version.value).toBe(10);

    s.beginSave({ explicit: true })!.conflicted(conflictError(null));
    s.rebaseOnCurrent();
    save = s.beginSave({ explicit: true })!;
    expect(save.body.baseVersion).toBe(0);
  });

  it('a 200 of an older save arriving after a 409 leaves the notice up', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    form.markdownBody = 'one';
    const older = s.beginSave()!;
    form.markdownBody = 'two';
    const newer = s.beginSave({ explicit: true })!;
    newer.conflicted(conflictError(8));
    older.done({ draftVersion: 6 });
    expect(s.conflict.value).toEqual({ currentVersion: 8 });
    // ...and the refused text is not recorded as saved.
    expect(s.isClean()).toBe(false);
  });

  it('a 409 arriving after "load the newer version" raises no notice', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    form.markdownBody = 'one';
    const a = s.beginSave()!;
    form.markdownBody = 'two';
    const b = s.beginSave({ explicit: true })!;
    a.conflicted(conflictError(8));
    s.noteLoaded({ isDraft: true, draftVersion: 8 });
    expect(b.conflicted(conflictError(8))).toBe(true);
    expect(s.conflict.value).toBeNull();
  });

  it('a 200 arriving after a load leaves the loaded copy marked as in sync', () => {
    const form = makeForm();
    const s = useDraftSync(form, { versioned: () => true });
    s.noteLoaded({ isDraft: true, draftVersion: 5 });
    form.markdownBody = 'before load';
    const save = s.beginSave()!;
    form.markdownBody = 'loaded text';
    s.noteLoaded({ isDraft: true, draftVersion: 9 });
    save.done({ draftVersion: 6 });
    expect(s.isClean()).toBe(true);
    expect(s.beginSave()).toBeNull();
    expect(s.version.value).toBe(9);
  });
});

describe('useDraftSync: S8, a copy of the published record', () => {
  const published = { isDraft: false, updated_at: '2026-12-30T10:00:00Z' };

  it('a first save (base 0) carries the published record it was loaded from', () => {
    const form = makeForm();
    const sync = useDraftSync(form, { versioned: () => true });
    sync.noteLoaded(published);
    form.markdownBody = 'edited';
    const save = sync.beginSave()!;
    expect(save.body.baseVersion).toBe(0);
    expect(save.body.basePublishedAt).toBe('2026-12-30T10:00:00Z');
  });

  it('once the draft exists, saves are judged by its version only', () => {
    const form = makeForm();
    const sync = useDraftSync(form, { versioned: () => true });
    sync.noteLoaded(published);
    form.markdownBody = 'edited';
    sync.beginSave()!.done({ draftVersion: 1 });
    form.markdownBody = 'edited again';
    const next = sync.beginSave()!;
    expect(next.body.baseVersion).toBe(1);
    expect(next.body).not.toHaveProperty('basePublishedAt');
  });

  it('a loaded draft, or an unversioned editor, sends no basePublishedAt', () => {
    const form = makeForm();
    const sync = useDraftSync(form, { versioned: () => true });
    sync.noteLoaded({ isDraft: true, draftVersion: 3, updated_at: 'x' });
    form.markdownBody = 'edited';
    expect(sync.beginSave()!.body).not.toHaveProperty('basePublishedAt');

    const collab = useDraftSync(makeForm(), { versioned: () => false });
    collab.noteLoaded(published);
    expect(collab.beginSave({ explicit: true })!.body).not.toHaveProperty(
      'basePublishedAt'
    );
  });
});
