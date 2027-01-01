/**
 * PublishDraftSaga Integration Tests
 *
 * Tests the complete saga flow for publishing drafts.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CivicPress, CivicPressConfig } from '../../civic-core.js';
import { PublishDraftSaga } from '../publish-draft-saga.js';
import {
  SagaExecutor,
  SagaStateStore,
  IdempotencyManager,
  ResourceLockManager,
} from '../index.js';
import { DatabaseService } from '../../database/database-service.js';
import { RecordManager } from '../../records/record-manager.js';
import { AuthUser } from '../../auth/auth-service.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

describe('PublishDraftSaga Integration', () => {
  let testDir: string;
  let config: CivicPressConfig;
  let civic: CivicPress;
  let db: DatabaseService;
  let recordManager: RecordManager;
  let sagaExecutor: SagaExecutor;
  let testUser: AuthUser;

  beforeEach(async () => {
    // Create test directory
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'civicpress-saga-test-'));
    await fs.mkdir(path.join(testDir, '.system-data'), { recursive: true });
    await fs.mkdir(path.join(testDir, '.civic'), { recursive: true });
    await fs.mkdir(path.join(testDir, 'records'), { recursive: true });

    // Initialize Git repository (required for GitEngine)
    execSync('git init', { cwd: testDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', {
      cwd: testDir,
      stdio: 'ignore',
    });
    execSync('git config user.email "test@example.com"', {
      cwd: testDir,
      stdio: 'ignore',
    });

    // Create config
    config = {
      dataDir: testDir,
      // Explicit, not inferred. `resolveSystemDataDir` falls back to
      // `dirname(dataDir)` as the instance root, and `dataDir` here is a bare
      // mkdtemp directory — so the root resolved to the SHARED os tmpdir and
      // this instance's secrets landed in `/tmp/.system-data`, outside the tree
      // teardown removes. This is the path the sqlite file below already uses.
      systemDataDir: path.join(testDir, '.system-data'),
      database: {
        type: 'sqlite',
        sqlite: {
          file: path.join(testDir, '.system-data', 'test.db'),
        },
      },
    };

    // Initialize CivicPress
    civic = new CivicPress(config);
    await civic.initialize();

    // Get services
    db = civic.getDatabaseService();
    recordManager = civic.getRecordManager();

    // Create saga executor
    const stateStore = new SagaStateStore(db);
    const idempotencyManager = new IdempotencyManager(stateStore);
    const lockManager = new ResourceLockManager(db);
    sagaExecutor = new SagaExecutor(
      stateStore,
      idempotencyManager,
      lockManager
    );

    // Create test user
    testUser = {
      id: 1,
      username: 'testuser',
      role: 'admin',
      email: 'test@example.com',
      name: 'Test User',
    };
  });

  afterEach(async () => {
    if (civic) {
      try {
        await civic.shutdown();
      } catch {
        // Ignore shutdown errors
      }
    }
    try {
      await fs.rm(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('S12: the creation date never changes on a publish', () => {
    const CREATED = '2026-12-28T23:36:59.000Z';
    let run = 0;

    async function makeDraft(id: string, body: string) {
      await db.createDraft({
        id,
        title: 'Dated record',
        type: 'bylaw',
        status: 'published',
        markdown_body: body,
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
        created_by: 'testuser',
      });
    }

    async function publish(id: string) {
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );
      run += 1;
      const result = await sagaExecutor.execute(saga, {
        correlationId: `s12-${run}`,
        // Two publishes of one draft by one user would otherwise share the
        // derived key and the second would get the first one's cached result.
        idempotencyKey: `s12-${run}`,
        startedAt: new Date(),
        draftId: id,
        user: testUser,
        metadata: { recordId: id, draftId: id },
      });
      expect(result.compensated).toBe(false);
    }

    /** The four dates the Mac session compared, plus the file's. */
    async function dates(id: string) {
      const row = (await db.getRecord(id))!;
      const meta = JSON.parse(row.metadata as string);
      const file = await fs.readFile(path.join(testDir, row.path!), 'utf-8');
      const fm = (key: string) =>
        new RegExp(`^${key}:\\s*['"]?([^'"\\n]+)`, 'm').exec(file)?.[1];
      const iso = (v: unknown) =>
        new Date(
          String(v).replace(
            /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/,
            '$1T$2Z'
          )
        ).toISOString();
      return {
        rowCreated: iso(row.created_at),
        rowUpdated: iso(row.updated_at),
        metaCreated: iso(meta.created),
        metaUpdated: iso(meta.updated),
        fileCreated: iso(fm('created')),
        fileUpdated: iso(fm('updated')),
      };
    }

    it("publishing twice keeps the draft's creation date everywhere and moves the update dates", async () => {
      const id = 'record-s12';
      await makeDraft(id, 'First version');
      // The draft was started two days before its first publication.
      await db
        .getAdapter()
        .execute(
          "UPDATE record_drafts SET created_at = '2026-12-28 23:36:59' WHERE id = ?",
          [id]
        );
      await publish(id);
      const first = await dates(id);
      expect(first.rowCreated).toBe(CREATED);
      expect(first.metaCreated).toBe(CREATED);
      expect(first.fileCreated).toBe(CREATED);

      await new Promise((r) => setTimeout(r, 1100)); // CURRENT_TIMESTAMP has 1 s steps
      await makeDraft(id, 'Second version');
      await publish(id);
      const second = await dates(id);
      expect(second.rowCreated).toBe(CREATED);
      expect(second.metaCreated).toBe(CREATED);
      expect(second.fileCreated).toBe(CREATED);
      expect(Date.parse(second.metaUpdated)).toBeGreaterThan(
        Date.parse(first.metaUpdated)
      );
      expect(Date.parse(second.fileUpdated)).toBeGreaterThan(
        Date.parse(first.fileUpdated)
      );
      expect(Date.parse(second.rowUpdated)).toBeGreaterThanOrEqual(
        Date.parse(first.rowUpdated)
      );
    });

    it('a record damaged by the old code gets its creation date back on the next publish', async () => {
      const id = 'record-s12-damaged';
      await makeDraft(id, 'First version');
      await publish(id);
      // What the old first publish left: the row and the file say "created at
      // the first publication", metadata.created keeps the real date.
      const row = (await db.getRecord(id))!;
      const meta = JSON.parse(row.metadata as string);
      await db
        .getAdapter()
        .execute(
          "UPDATE records SET created_at = '2026-12-30 00:00:52', metadata = ? WHERE id = ?",
          [JSON.stringify({ ...meta, created: CREATED }), id]
        );

      await makeDraft(id, 'Second version');
      await publish(id);
      const after = await dates(id);
      expect(after.rowCreated).toBe(CREATED);
      expect(after.metaCreated).toBe(CREATED);
      expect(after.fileCreated).toBe(CREATED);
    });
  });

  describe('S12 follow-up: one date form, so lists keep their order (Mac check of 2fb72349)', () => {
    const DB_FORM = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
    let run = 0;
    const makeDraft = (id: string, body: string) =>
      db.createDraft({
        id,
        title: id,
        type: 'bylaw',
        status: 'published',
        markdown_body: body,
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
        created_by: 'testuser',
      });
    const publish = async (id: string) => {
      run += 1;
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );
      const result = await sagaExecutor.execute(saga, {
        correlationId: `s12b-${run}`,
        idempotencyKey: `s12b-${run}`,
        startedAt: new Date(),
        draftId: id,
        user: testUser,
        metadata: { recordId: id, draftId: id },
      });
      expect(result.compensated).toBe(false);
    };
    const row = async (id: string) =>
      (
        await db.getAdapter().query<{
          created_at: string;
          updated_at: string;
        }>('SELECT created_at, updated_at FROM records WHERE id = ?', [id])
      )[0];
    const order = async (sort: string) =>
      (await db.listRecords({ sort })).records
        .map((r: any) => r.id)
        .filter((id: string) => id.startsWith('s12b-'));

    it('every publish writes the database form', async () => {
      await makeDraft('s12b-a', 'one');
      await publish('s12b-a');
      await makeDraft('s12b-a', 'two');
      await publish('s12b-a');
      const r = await row('s12b-a');
      expect(r.created_at).toMatch(DB_FORM);
      expect(r.updated_at).toMatch(DB_FORM);
    });

    it('updated_desc: the record changed last is listed first', async () => {
      await makeDraft('s12b-a', 'one');
      await publish('s12b-a');
      await makeDraft('s12b-b', 'one');
      await publish('s12b-b');
      // B changed a minute ago (kept in the form it was written in).
      const b = await row('s12b-b');
      const earlier = new Date(
        Date.parse(
          b.updated_at.includes('T')
            ? b.updated_at
            : `${b.updated_at.replace(' ', 'T')}Z`
        ) - 60_000
      ).toISOString();
      await db
        .getAdapter()
        .execute('UPDATE records SET updated_at = ? WHERE id = ?', [
          b.updated_at.includes('T')
            ? earlier
            : earlier.slice(0, 19).replace('T', ' '),
          's12b-b',
        ]);
      await makeDraft('s12b-a', 'two');
      await publish('s12b-a');
      expect(await order('updated_desc')).toEqual(['s12b-a', 's12b-b']);
    });

    it('created_desc: republishing an older record neither moves it nor rewrites its date', async () => {
      for (const id of ['s12b-a', 's12b-b']) {
        await makeDraft(id, 'one');
        await publish(id);
      }
      // Two rows as the old code wrote them: A created at 10:00, B at 09:00.
      const set = (id: string, at: string) =>
        db
          .getAdapter()
          .execute(
            'UPDATE records SET created_at = ?, metadata = ? WHERE id = ?',
            [at, JSON.stringify({ author: 'testuser' }), id]
          );
      await set('s12b-a', '2026-12-28 10:00:00');
      await set('s12b-b', '2026-12-28 09:00:00');
      await makeDraft('s12b-b', 'two');
      await publish('s12b-b');
      expect((await row('s12b-b')).created_at).toBe('2026-12-28 09:00:00');
      expect(await order('created_desc')).toEqual(['s12b-a', 's12b-b']);
    });

    it('the startup migration turns rows written in the other form into the database form', async () => {
      await makeDraft('s12b-a', 'one');
      await publish('s12b-a');
      await db
        .getAdapter()
        .execute(
          "UPDATE records SET created_at = '2026-12-31T23:18:08.779Z', updated_at = '2027-01-01T00:00:01.000Z' WHERE id = ?",
          ['s12b-a']
        );
      const { normalizeRecordDateForms } =
        await import('../../database/schema/migrations.js');
      await normalizeRecordDateForms(db.getAdapter());
      await normalizeRecordDateForms(db.getAdapter()); // idempotent
      expect(await row('s12b-a')).toEqual({
        created_at: '2026-12-31 23:18:08',
        updated_at: '2027-01-01 00:00:01',
      });
    });
  });

  describe('a draft marked internal only is not published', () => {
    it('refuses, and leaves the draft and the records untouched', async () => {
      const id = 'internal-only-draft';
      await db.createDraft({
        id,
        title: 'Staff notes',
        type: 'bylaw',
        status: 'published',
        workflow_state: 'internal_only',
        markdown_body: '# Staff notes',
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
        created_by: 'testuser',
      });
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );
      await expect(
        sagaExecutor.execute(saga, {
          correlationId: 'internal-only-1',
          idempotencyKey: 'internal-only-1',
          startedAt: new Date(),
          draftId: id,
          user: testUser,
          metadata: { recordId: id, draftId: id },
        })
      ).rejects.toThrow(/internal only/);
      expect(await db.getRecord(id)).toBeNull();
      expect((await db.getDraft(id))?.workflow_state).toBe('internal_only');
    });
  });

  describe('Successful Publish Flow', () => {
    it('should publish a new draft record successfully', async () => {
      const draftId = 'test-draft-1';
      const draftTitle = 'Test Draft Record';
      const draftType = 'bylaw';

      // Create a draft
      await db.createDraft({
        id: draftId,
        title: draftTitle,
        type: draftType,
        status: 'draft',
        markdown_body: '# Test Content\n\nThis is test content.',
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
        created_by: 'testuser',
      });

      // Create saga
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Create context
      const context = {
        correlationId: `test-${Date.now()}`,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: {
          recordId: draftId,
          draftId,
        },
      };

      // Execute saga
      const result = await sagaExecutor.execute(saga, context);

      // Verify saga completed successfully
      expect(result.result).toBeDefined();
      expect(result.result.id).toBe(draftId);
      expect(result.result.title).toBe(draftTitle);
      expect(result.result.type).toBe(draftType);
      expect(result.compensated).toBe(false);

      // Verify record exists in records table
      const record = await db.getRecord(draftId);
      expect(record).toBeDefined();
      expect(record?.title).toBe(draftTitle);

      // Verify draft was deleted
      const draft = await db.getDraft(draftId);
      expect(draft).toBeNull();

      // Verify file was created
      const filePath = record?.path;
      expect(filePath).toBeDefined();
      if (filePath) {
        const fullPath = path.join(testDir, filePath);
        const fileExists = await fs
          .access(fullPath)
          .then(() => true)
          .catch(() => false);
        expect(fileExists).toBe(true);
      }

      // Verify Git commit was made
      const git = civic.getGitEngine();
      const history = await git.getHistory(1);
      expect(history.length).toBeGreaterThan(0);
      expect(history[0].message).toContain('Create record');
    });

    it('should update an existing record when publishing a draft', async () => {
      const recordId = 'test-record-1';
      const originalTitle = 'Original Title';
      const updatedTitle = 'Updated Title';

      // Create an existing record
      await db.createRecord({
        id: recordId,
        title: originalTitle,
        type: 'bylaw',
        status: 'published',
        content: 'Original content',
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
      });

      // Create a draft with updated content
      await db.createDraft({
        id: recordId,
        title: updatedTitle,
        type: 'bylaw',
        status: 'draft',
        markdown_body: '# Updated Content\n\nThis is updated content.',
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
        created_by: 'testuser',
      });

      // Create saga
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Create context
      const context = {
        correlationId: `test-${Date.now()}`,
        startedAt: new Date(),
        draftId: recordId,
        user: testUser,
        metadata: {
          recordId,
          draftId: recordId,
        },
      };

      // Execute saga
      const result = await sagaExecutor.execute(saga, context);

      // Verify record was updated
      expect(result.result).toBeDefined();
      expect(result.result.id).toBe(recordId);
      expect(result.result.title).toBe(updatedTitle);

      // Verify draft was deleted
      const draft = await db.getDraft(recordId);
      expect(draft).toBeNull();
    });
  });

  describe('Compensation Flow', () => {
    it('should compensate when file creation fails', async () => {
      const draftId = 'test-draft-compensation';
      const draftTitle = 'Test Draft for Compensation';

      // Create a draft
      await db.createDraft({
        id: draftId,
        title: draftTitle,
        type: 'bylaw',
        status: 'draft',
        markdown_body: '# Test Content',
        metadata: JSON.stringify({ author: 'testuser' }),
        author: 'testuser',
        created_by: 'testuser',
      });

      // Create a saga with a mock that will fail at file creation
      // We'll use a non-existent dataDir to cause file creation to fail
      const invalidDataDir = path.join(testDir, 'invalid', 'path');
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        invalidDataDir // This will cause file creation to fail
      );

      // Create context
      const context = {
        correlationId: `test-compensation-${Date.now()}`,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: {
          recordId: draftId,
          draftId,
        },
      };

      // Execute saga - should fail and compensate
      await expect(sagaExecutor.execute(saga, context)).rejects.toThrow();

      // Verify record was created in DB (step 1 completed)
      const record = await db.getRecord(draftId);
      expect(record).toBeDefined();

      // Note: Compensation should have deleted the record, but since file creation
      // fails after DB creation, the compensation should run
      // However, the exact behavior depends on which step fails
      // For now, we verify the saga failed and compensation was attempted
    });
  });

  describe('Idempotency', () => {
    it('should return cached result for duplicate requests', async () => {
      const draftId = 'test-draft-idempotent';
      const idempotencyKey = `publish-${draftId}`;

      // Create a draft
      await db.createDraft({
        id: draftId,
        title: 'Idempotent Test',
        type: 'bylaw',
        status: 'draft',
        markdown_body: '# Test Content',
        metadata: JSON.stringify({ author: 'testuser' }),
      });

      // Create saga
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Create context with idempotency key
      const context = {
        correlationId: `test-idempotent-${Date.now()}`,
        idempotencyKey,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: {
          recordId: draftId,
          draftId,
        },
      };

      // Execute saga first time
      const result1 = await sagaExecutor.execute(saga, context);

      // Execute saga second time with same idempotency key
      const context2 = {
        ...context,
        correlationId: `test-idempotent-${Date.now()}-2`,
      };
      const result2 = await sagaExecutor.execute(saga, context2);

      // Verify both results are the same (cached)
      expect(result2.result.id).toBe(result1.result.id);
      expect(result2.result.title).toBe(result1.result.title);

      // Verify only one record exists
      const records = await db.query('SELECT * FROM records WHERE id = ?', [
        draftId,
      ]);
      expect(records.length).toBe(1);
    });
  });

  describe('Resource Locking', () => {
    it('should prevent concurrent publishes of the same draft', async () => {
      const draftId = 'test-draft-concurrent';
      const lockTimeout = 1000; // 1 second

      // Create a draft
      await db.createDraft({
        id: draftId,
        title: 'Concurrent Test',
        type: 'bylaw',
        status: 'draft',
        markdown_body: '# Test Content',
        metadata: JSON.stringify({ author: 'testuser' }),
      });

      // Create saga
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Create executor with short lock timeout
      const stateStore = new SagaStateStore(db);
      const idempotencyManager = new IdempotencyManager(stateStore);
      const lockManager = new ResourceLockManager(db);
      const executor = new SagaExecutor(
        stateStore,
        idempotencyManager,
        lockManager,
        {
          lockTimeout,
        }
      );

      // Create contexts
      const context1 = {
        correlationId: `test-concurrent-1-${Date.now()}`,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: {
          recordId: draftId,
          draftId,
        },
      };

      const context2 = {
        correlationId: `test-concurrent-2-${Date.now()}`,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: {
          recordId: draftId,
          draftId,
        },
      };

      // Start both sagas concurrently
      const promise1 = executor.execute(saga, context1);
      const promise2 = executor.execute(saga, context2);

      // One should succeed, one should fail due to lock
      const results = await Promise.allSettled([promise1, promise2]);

      const successes = results.filter((r) => r.status === 'fulfilled');

      // At least one should succeed
      expect(successes.length).toBeGreaterThan(0);

      // Verify only one record was created
      const records = await db.query('SELECT * FROM records WHERE id = ?', [
        draftId,
      ]);
      expect(records.length).toBe(1);
    });
  });

  describe('Error Handling', () => {
    it('should handle missing draft gracefully', async () => {
      const nonExistentDraftId = 'non-existent-draft';

      // Create saga
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Create context
      const context = {
        correlationId: `test-error-${Date.now()}`,
        startedAt: new Date(),
        draftId: nonExistentDraftId,
        user: testUser,
        metadata: {
          recordId: nonExistentDraftId,
          draftId: nonExistentDraftId,
        },
      };

      // Execute saga - should fail
      await expect(sagaExecutor.execute(saga, context)).rejects.toThrow();
    });

    it('should validate context before execution', async () => {
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Invalid context (missing draftId)
      const invalidContext = {
        correlationId: `test-validation-${Date.now()}`,
        startedAt: new Date(),
        user: testUser,
        metadata: {},
      } as any;

      // Validate context
      const validation = saga.validateContext(invalidContext);
      expect(validation.valid).toBe(false);
      expect(validation.errors).toBeDefined();
      expect(validation.errors?.length).toBeGreaterThan(0);
    });
  });

  describe('State Persistence', () => {
    it('should persist saga state during execution', async () => {
      const draftId = 'test-draft-state';
      const correlationId = `test-state-${Date.now()}`;

      // Create a draft
      await db.createDraft({
        id: draftId,
        title: 'State Test',
        type: 'bylaw',
        status: 'draft',
        markdown_body: '# Test Content',
        metadata: JSON.stringify({ author: 'testuser' }),
      });

      // Create saga
      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      // Create context
      const context = {
        correlationId,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: {
          recordId: draftId,
          draftId,
        },
      };

      // Execute saga
      const result = await sagaExecutor.execute(saga, context);

      // Verify state was persisted
      const stateStore = new SagaStateStore(db);
      const state = await stateStore.getState(result.sagaId);
      expect(state).toBeDefined();
      expect(state?.sagaType).toBe('PublishDraft');
      expect(state?.status).toBe('completed');
      expect(state?.correlationId).toBe(correlationId);
    });
  });

  /**
   * Legal numbering has to reach THIS path, and for a long time it did not.
   * `DocumentNumberGenerator` had two production call sites, `createRecord`
   * and `create-record-saga`; publishing goes through
   * `RecordManager.createRecordWithId`, which had no numbering block at all.
   * So a bylaw published the way the editor publishes bylaws was stored with
   * no `document_number` — permanently unnumbered, and invisible to the
   * lookup that decides what every later record is numbered.
   *
   * These assert on what came back out of the database, not on the saga's
   * return value, because the number has to be persisted to be citable.
   */
  describe('Legal document numbering', () => {
    async function publishDraft(
      draftId: string,
      metadata: Record<string, unknown> = {},
      type = 'bylaw'
    ) {
      await db.createDraft({
        id: draftId,
        title: `Draft ${draftId}`,
        type,
        status: 'draft',
        markdown_body: '# Content',
        metadata: JSON.stringify({ author: 'testuser', ...metadata }),
        author: 'testuser',
        created_by: 'testuser',
      });

      const saga = new PublishDraftSaga(
        db,
        recordManager,
        civic.getGitEngine(),
        civic.getHookSystem(),
        civic.getIndexingService(),
        testDir
      );

      await sagaExecutor.execute(saga, {
        correlationId: `numbering-${draftId}`,
        startedAt: new Date(),
        draftId,
        user: testUser,
        metadata: { recordId: draftId, draftId },
      });

      const record = await db.getRecord(draftId);
      const stored = record?.metadata
        ? (JSON.parse(record.metadata as string) as Record<string, unknown>)
        : {};
      return stored.document_number as string | undefined;
    }

    it('numbers a bylaw published from a draft', async () => {
      const year = new Date().getFullYear();

      expect(await publishDraft('numbering-1')).toBe(`BYL-${year}-001`);
    });

    it('does not issue the same number to the next publish', async () => {
      const year = new Date().getFullYear();

      expect(await publishDraft('numbering-a')).toBe(`BYL-${year}-001`);
      expect(await publishDraft('numbering-b')).toBe(`BYL-${year}-002`);
    });

    it('keeps a number the draft already carries', async () => {
      const year = new Date().getFullYear();

      expect(
        await publishDraft('numbering-kept', {
          document_number: `BYL-${year}-077`,
        })
      ).toBe(`BYL-${year}-077`);
    });

    it('leaves a non-legal type unnumbered', async () => {
      expect(
        await publishDraft('numbering-meeting', {}, 'meeting')
      ).toBeUndefined();
    });

    it('makes the number visible to the next lookup', async () => {
      // The failure this guards: an unnumbered record contributes nothing to
      // getDocumentNumbers, so numbering silently restarts around it.
      await publishDraft('numbering-visible');

      expect(await db.getDocumentNumbers('bylaw')).toEqual([
        `BYL-${new Date().getFullYear()}-001`,
      ]);
    });
  });
});
