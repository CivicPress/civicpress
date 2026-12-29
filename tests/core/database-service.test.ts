import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseService } from '../../core/src/database/database-service.js';
import { CivicPress } from '../../core/src/civic-core.js';
import {
  createTestDirectory,
  createRolesConfig,
  cleanupTestDirectory,
} from '../fixtures/test-setup';

describe('DatabaseService - workflowState Support', () => {
  let testConfig: any;
  let civicPress: CivicPress;
  let dbService: DatabaseService;
  let testIdCounter = 0;

  // Helper to generate unique test IDs
  const getTestId = (prefix: string) => {
    testIdCounter++;
    return `${prefix}-${Date.now()}-${testIdCounter}`;
  };

  beforeEach(async () => {
    testIdCounter = 0; // Reset counter for each test suite
    // Use shared fixture for test directory and config
    testConfig = createTestDirectory('database-service-test');
    createRolesConfig(testConfig);

    // Initialize CivicPress with proper config
    civicPress = new CivicPress({
      dataDir: testConfig.dataDir,
    });
    await civicPress.initialize();
    dbService = civicPress.getDatabaseService();
  });

  afterEach(async () => {
    // Cleanup
    await cleanupTestDirectory(testConfig);
  });

  describe('Record Operations with workflowState', () => {
    it('should create record with workflow_state field', async () => {
      const recordId = getTestId('test-record');
      const recordData = {
        id: recordId,
        title: 'Test Record',
        type: 'policy',
        status: 'published',
        workflow_state: 'ready_for_publication',
        content: '# Test Record\n\nContent here.',
        author: 'testuser',
      };

      await dbService.createRecord(recordData);

      const record = await dbService.getRecord(recordId);
      expect(record).toBeTruthy();
      expect(record.id).toBe(recordId);
      expect(record.status).toBe('published');
      expect(record.workflow_state).toBe('ready_for_publication');
    });

    it('should default workflow_state to "draft" when not provided', async () => {
      const recordId = getTestId('test-record');
      const recordData = {
        id: recordId,
        title: 'Test Record 2',
        type: 'policy',
        status: 'draft',
        content: '# Test Record\n\nContent here.',
        author: 'testuser',
      };

      await dbService.createRecord(recordData);

      const record = await dbService.getRecord(recordId);
      expect(record).toBeTruthy();
      expect(record.status).toBe('draft');
      expect(record.workflow_state).toBe('draft'); // Should default to 'draft'
    });

    it('should update workflow_state independently of status', async () => {
      const recordId = getTestId('test-record');
      // Create record
      await dbService.createRecord({
        id: recordId,
        title: 'Test Record 3',
        type: 'policy',
        status: 'draft',
        workflow_state: 'draft',
        content: '# Test Record\n\nContent here.',
        author: 'testuser',
      });

      // Update only workflow_state
      await dbService.updateRecord(recordId, {
        workflow_state: 'under_review',
      });

      const record = await dbService.getRecord(recordId);
      expect(record.status).toBe('draft'); // Status unchanged
      expect(record.workflow_state).toBe('under_review'); // workflowState updated
    });

    it('should update status independently of workflow_state', async () => {
      const recordId = getTestId('test-record');
      // Create record
      await dbService.createRecord({
        id: recordId,
        title: 'Test Record 4',
        type: 'policy',
        status: 'draft',
        workflow_state: 'under_review',
        content: '# Test Record\n\nContent here.',
        author: 'testuser',
      });

      // Update only status
      await dbService.updateRecord(recordId, {
        status: 'published',
      });

      const record = await dbService.getRecord(recordId);
      expect(record.status).toBe('published'); // Status updated
      expect(record.workflow_state).toBe('under_review'); // workflowState unchanged
    });

    it('should retrieve record with workflow_state', async () => {
      const recordId = getTestId('test-record');
      await dbService.createRecord({
        id: recordId,
        title: 'Test Record 5',
        type: 'policy',
        status: 'published',
        workflow_state: 'ready_for_publication',
        content: '# Test Record\n\nContent here.',
        author: 'testuser',
      });

      const record = await dbService.getRecord(recordId);
      expect(record).toBeTruthy();
      expect(record.workflow_state).toBe('ready_for_publication');
    });
  });

  describe('Draft Operations with workflowState', () => {
    it('should create draft with workflow_state', async () => {
      const draftId = getTestId('test-draft');
      const draftData = {
        id: draftId,
        title: 'Test Draft',
        type: 'policy',
        status: 'draft',
        workflow_state: 'under_review',
        markdown_body: '# Test Draft\n\nContent here.',
        author: 'testuser',
        created_by: 'testuser',
      };

      await dbService.createDraft(draftData);

      const draft = await dbService.getDraft(draftId);
      expect(draft).toBeTruthy();
      expect(draft.id).toBe(draftId);
      expect(draft.status).toBe('draft');
      expect(draft.workflow_state).toBe('under_review');
    });

    it('should default draft workflow_state to "draft" when not provided', async () => {
      const draftId = getTestId('test-draft');
      const draftData = {
        id: draftId,
        title: 'Test Draft 2',
        type: 'policy',
        status: 'draft',
        markdown_body: '# Test Draft\n\nContent here.',
        author: 'testuser',
        created_by: 'testuser',
      };

      await dbService.createDraft(draftData);

      const draft = await dbService.getDraft(draftId);
      expect(draft).toBeTruthy();
      expect(draft.workflow_state).toBe('draft'); // Should default to 'draft'
    });

    it('should update draft workflow_state', async () => {
      const draftId = getTestId('test-draft');
      // Create draft
      await dbService.createDraft({
        id: draftId,
        title: 'Test Draft 3',
        type: 'policy',
        status: 'draft',
        workflow_state: 'draft',
        markdown_body: '# Test Draft\n\nContent here.',
        author: 'testuser',
        created_by: 'testuser',
      });

      // Update workflow_state
      await dbService.updateDraft(draftId, {
        workflow_state: 'ready_for_publication',
      });

      const draft = await dbService.getDraft(draftId);
      expect(draft.workflow_state).toBe('ready_for_publication');
    });
  });

  describe('Record lock acquisition (TOCTOU)', () => {
    const inFive = () => new Date(Date.now() + 5 * 60 * 1000);

    it('grants the lock to exactly one of many concurrent acquirers', async () => {
      const recordId = getTestId('lock-record');
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          dbService.acquireLock(recordId, `holder-${i}`, inFive())
        )
      );
      // The check-then-insert version let several callers all win here.
      expect(results.filter((r) => r === true)).toHaveLength(1);
    });

    it('refuses a second acquirer while the lock is held', async () => {
      const recordId = getTestId('lock-record');
      expect(await dbService.acquireLock(recordId, 'a', inFive())).toBe(true);
      expect(await dbService.acquireLock(recordId, 'b', inFive())).toBe(false);
    });

    it('allows re-acquiring an already-expired lock', async () => {
      const recordId = getTestId('lock-record');
      expect(
        await dbService.acquireLock(recordId, 'a', new Date(Date.now() - 1000))
      ).toBe(true);
      expect(await dbService.acquireLock(recordId, 'b', inFive())).toBe(true);
    });

    it('getLock reports no lock once it has expired, and keeps a live one', async () => {
      const expired = getTestId('lock-record');
      expect(
        await dbService.acquireLock(expired, 'a', new Date(Date.now() - 1000))
      ).toBe(true);
      // The cleanup compared the ISO expiry with CURRENT_TIMESTAMP, so an
      // expired lock still read as held until the UTC date changed.
      expect(await dbService.getLock(expired)).toBeNull();

      const live = getTestId('lock-record');
      expect(await dbService.acquireLock(live, 'a', inFive())).toBe(true);
      expect((await dbService.getLock(live))?.locked_by).toBe('a');
    });
  });
});
