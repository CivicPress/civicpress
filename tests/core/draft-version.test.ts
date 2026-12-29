import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseService } from '../../core/src/database/database-service';
import type { DatabaseConfig } from '../../core/src/database/database-adapter';
import { ConflictError } from '../../core/src/errors/index';
import { DraftConflictError } from '../../core/src/errors/domain-errors';
import { PublishDraftSaga } from '../../core/src/saga/publish-draft-saga';

/**
 * Bug 1 (2026-12-28): a tab holding an outdated copy of a draft silently
 * overwrote what another tab had saved, because every save was
 * `UPDATE record_drafts SET ... WHERE id = ?` — last writer wins.
 *
 * The row now carries a `version` that every write increments, and the id of
 * the editor session that wrote it last. A save that says which version it was
 * based on is a compare-and-set, decided inside the UPDATE itself.
 */
describe('record_drafts.version — optimistic concurrency on draft saves', () => {
  let tempDir: string;
  let db: DatabaseService;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'civicpress-draft-version-')
    );
    const config: DatabaseConfig = {
      type: 'sqlite',
      sqlite: { file: path.join(tempDir, 'test.db') },
    };
    db = new DatabaseService(config);
    await db.initialize();
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const seed = async (id: string) => {
    await db.createDraft({
      id,
      title: 'Shared draft',
      type: 'policy',
      markdown_body: 'first line',
      author: 'clerk',
      created_by: 'clerk',
    });
    const row = await db.getDraft(id);
    expect(row).not.toBeNull();
    return row!;
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  describe('schema', () => {
    it('declares version (INTEGER NOT NULL DEFAULT 1) and last_edit_session on a new database', async () => {
      const columns = await db.query<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>('PRAGMA table_info(record_drafts)');

      expect(columns.find((c) => c.name === 'version')).toMatchObject({
        type: 'INTEGER',
        notnull: 1,
        dflt_value: '1',
      });
      expect(columns.find((c) => c.name === 'last_edit_session')).toMatchObject(
        { type: 'TEXT', notnull: 0 }
      );
    });
  });

  describe('createDraft', () => {
    it('starts a new row at a positive integer version, with no editor session', async () => {
      const row = await seed('create-1');
      expect(Number.isSafeInteger(row.version)).toBe(true);
      expect(row.version).toBeGreaterThan(1);
      expect(row.last_edit_session).toBeNull();
    });

    it('a draft deleted and re-created under the same id starts above every version the old row reached', async () => {
      // An old tab may still hold any number the previous row reached; the new
      // row must never hand that number out again.
      const old = await seed('recreated');
      let reached = old.version!;
      for (let i = 0; i < 5; i++) {
        reached = (await db.saveDraft('recreated', {
          markdown_body: `save ${i}`,
        }))!;
      }
      await db.deleteDraft('recreated');
      await sleep(2);

      const fresh = await seed('recreated');
      expect(fresh.version).toBeGreaterThan(reached);
    });

    it('stores an explicit version and session exactly (what the publish rollback restores)', async () => {
      await db.createDraft({
        id: 'explicit',
        title: 'Restored',
        type: 'policy',
        author: 'clerk',
        created_by: 'clerk',
        version: 1798504337092005,
        last_edit_session: 'tab-A',
      });
      expect(await db.getDraft('explicit')).toMatchObject({
        version: 1798504337092005,
        last_edit_session: 'tab-A',
      });
    });
  });

  describe('saveDraft with a base version (compare-and-set)', () => {
    it('writes a save based on the current version and returns version + 1', async () => {
      const { version: v } = await seed('current');

      const next = await db.saveDraft(
        'current',
        { markdown_body: 'first line\nmine' },
        { expectedVersion: v, editSession: 'tab-A' }
      );

      expect(next).toBe(v! + 1);
      expect(await db.getDraft('current')).toMatchObject({
        markdown_body: 'first line\nmine',
        version: v! + 1,
        last_edit_session: 'tab-A',
      });
    });

    it('refuses a save based on an outdated version from another session, and writes nothing', async () => {
      const { version: v } = await seed('stale');
      await db.saveDraft(
        'stale',
        { markdown_body: 'first line\nline from B' },
        { expectedVersion: v, editSession: 'tab-B' }
      );

      await expect(
        db.saveDraft(
          'stale',
          { markdown_body: 'first line\nline from A' },
          { expectedVersion: v, editSession: 'tab-A' }
        )
      ).rejects.toMatchObject({
        code: 'DRAFT_CONFLICT',
        statusCode: 409,
        currentVersion: v! + 1,
      });

      expect(await db.getDraft('stale')).toMatchObject({
        markdown_body: 'first line\nline from B',
        version: v! + 1,
        last_edit_session: 'tab-B',
      });
    });

    it('accepts an outdated base from the session that wrote last (its reply was lost, it retries)', async () => {
      const { version: v } = await seed('retry');
      expect(
        await db.saveDraft(
          'retry',
          { markdown_body: 'attempt 1' },
          { expectedVersion: v, editSession: 'tab-A' }
        )
      ).toBe(v! + 1);

      // The editor never saw the answer, so it still believes it is on v.
      expect(
        await db.saveDraft(
          'retry',
          { markdown_body: 'attempt 2, typed meanwhile' },
          { expectedVersion: v, editSession: 'tab-A' }
        )
      ).toBe(v! + 2);
      expect((await db.getDraft('retry'))?.markdown_body).toBe(
        'attempt 2, typed meanwhile'
      );
    });

    it('refuses that retry once another session has written in between', async () => {
      const { version: v } = await seed('retry-after-foreign');
      await db.saveDraft(
        'retry-after-foreign',
        { markdown_body: 'from A' },
        { expectedVersion: v, editSession: 'tab-A' }
      );
      await db.saveDraft(
        'retry-after-foreign',
        { markdown_body: 'from B' },
        { expectedVersion: v! + 1, editSession: 'tab-B' }
      );

      await expect(
        db.saveDraft(
          'retry-after-foreign',
          { markdown_body: 'A retries' },
          { expectedVersion: v, editSession: 'tab-A' }
        )
      ).rejects.toMatchObject({
        code: 'DRAFT_CONFLICT',
        currentVersion: v! + 2,
      });
      expect((await db.getDraft('retry-after-foreign'))?.markdown_body).toBe(
        'from B'
      );
    });

    it('refuses a guarded save of a draft that no longer exists (currentVersion null) and does not re-create it', async () => {
      const { version: v } = await seed('gone');
      await db.deleteDraft('gone');

      await expect(
        db.saveDraft(
          'gone',
          { markdown_body: 'late autosave' },
          { expectedVersion: v, editSession: 'tab-A' }
        )
      ).rejects.toMatchObject({ code: 'DRAFT_CONFLICT', currentVersion: null });
      expect(await db.getDraft('gone')).toBeNull();
    });

    it('without a session, accepts a base version once and refuses the same base again', async () => {
      const { version: v } = await seed('no-session');
      expect(
        await db.saveDraft(
          'no-session',
          { markdown_body: 'one' },
          { expectedVersion: v }
        )
      ).toBe(v! + 1);
      await expect(
        db.saveDraft(
          'no-session',
          { markdown_body: 'two' },
          { expectedVersion: v }
        )
      ).rejects.toMatchObject({
        code: 'DRAFT_CONFLICT',
        currentVersion: v! + 1,
      });
    });

    it('lets exactly one of many concurrent saves on the same base win', async () => {
      const { version: v } = await seed('race');

      const results = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) =>
          db.saveDraft(
            'race',
            { markdown_body: `racer-${i}` },
            { expectedVersion: v, editSession: `racer-${i}` }
          )
        )
      );

      const won = results.filter(
        (r): r is PromiseFulfilledResult<number | null> =>
          r.status === 'fulfilled'
      );
      const lost = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected'
      );
      expect(won.map((r) => r.value)).toEqual([v! + 1]);
      expect(lost).toHaveLength(11);
      for (const r of lost) {
        expect(r.reason).toMatchObject({
          code: 'DRAFT_CONFLICT',
          statusCode: 409,
          currentVersion: v! + 1,
        });
      }

      const row = await db.getDraft('race');
      const winner = results.findIndex((r) => r.status === 'fulfilled');
      expect(row).toMatchObject({
        version: v! + 1,
        markdown_body: `racer-${winner}`,
        last_edit_session: `racer-${winner}`,
      });
    });
  });

  describe('updateDraft — unconditional, as every existing caller uses it', () => {
    it('still writes without a version, but bumps it by one and clears the session', async () => {
      const { version: v } = await seed('unconditional');
      await db.saveDraft(
        'unconditional',
        { markdown_body: 'from tab A' },
        { expectedVersion: v, editSession: 'tab-A' }
      );

      // e.g. the collaborative snapshot writer, the CLI, any script
      await expect(
        db.updateDraft('unconditional', { markdown_body: 'snapshot' })
      ).resolves.toBeUndefined();
      expect(await db.getDraft('unconditional')).toMatchObject({
        markdown_body: 'snapshot',
        version: v! + 2,
        last_edit_session: null,
      });

      // ...so the editor that wrote before it no longer passes as "last writer"
      await expect(
        db.saveDraft(
          'unconditional',
          { markdown_body: 'tab A again' },
          { expectedVersion: v! + 1, editSession: 'tab-A' }
        )
      ).rejects.toMatchObject({
        code: 'DRAFT_CONFLICT',
        currentVersion: v! + 2,
      });
    });

    it('is still a silent no-op on a missing row', async () => {
      await expect(
        db.updateDraft('never-existed', { markdown_body: 'x' })
      ).resolves.toBeUndefined();
      expect(await db.getDraft('never-existed')).toBeNull();
    });
  });

  describe('DraftConflictError', () => {
    it('is a 409 ConflictError with code DRAFT_CONFLICT and the current version in its details', () => {
      const newer = new DraftConflictError('d1', 42);
      expect(newer).toBeInstanceOf(ConflictError);
      expect(newer.statusCode).toBe(409);
      expect(newer.code).toBe('DRAFT_CONFLICT');
      expect(newer.currentVersion).toBe(42);
      expect(newer.message).toBe("Draft 'd1' has a newer saved version");
      expect(newer.getOutputDetails().details).toEqual({ currentVersion: 42 });

      const gone = new DraftConflictError('d1', null);
      expect(gone.message).toBe("Draft 'd1' no longer exists");
      expect(gone.getOutputDetails().details).toEqual({ currentVersion: null });
    });
  });

  describe('publish rollback (DeleteDraftStep.compensate)', () => {
    it('restores the draft with the version and session it had, so the open editor is not put into conflict', async () => {
      const { version: v } = await seed('publish-fails');
      await db.saveDraft(
        'publish-fails',
        { markdown_body: 'saved by tab A' },
        { expectedVersion: v, editSession: 'tab-A' }
      );

      // Only the DeleteDraft step is exercised; it touches nothing but `db`.
      const saga = new PublishDraftSaga(
        db,
        null as never,
        null as never,
        null as never,
        null,
        tempDir
      );
      const step = saga.steps.find((s) => s.name === 'DeleteDraft')!;
      const context = {
        correlationId: 'publish-fails-test',
        startedAt: new Date(),
        draftId: 'publish-fails',
        user: { id: 1, username: 'clerk', role: 'clerk' },
      };

      await step.execute(context);
      expect(await db.getDraft('publish-fails')).toBeNull();
      await step.compensate!(context, undefined);

      expect(await db.getDraft('publish-fails')).toMatchObject({
        markdown_body: 'saved by tab A',
        version: v! + 1,
        last_edit_session: 'tab-A',
      });
      // The editor's next save, based on what it last saw, still goes through.
      await expect(
        db.saveDraft(
          'publish-fails',
          { markdown_body: 'next autosave' },
          { expectedVersion: v! + 1, editSession: 'tab-A' }
        )
      ).resolves.toBe(v! + 2);
    });
  });
});
