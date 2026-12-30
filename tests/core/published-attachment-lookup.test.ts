import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseService } from '../../core/src/database/database-service.js';
import { CivicPress } from '../../core/src/civic-core.js';
import {
  createTestDirectory,
  createRolesConfig,
  cleanupTestDirectory,
} from '../fixtures/test-setup';

/**
 * `fileRecordVisibility` is the lookup behind the storage read gate: it says
 * whether a file belongs to a PUBLIC record ('public'), only to records that
 * are not public yet ('unpublished'), or to no record at all ('none'). It is
 * the one thing that can turn a denied file read into a served one — and,
 * since S4 (2026-12-28), the thing that closes a public-folder file while its
 * record is a draft — so its edges are pinned here rather than only through
 * the API.
 */
describe('RecordStore.fileRecordVisibility', () => {
  let testConfig: any;
  let civicPress: CivicPress;
  let db: DatabaseService;
  let counter = 0;

  const PUBLIC = ['published', 'archived', 'expired'];

  const uuid = (n: number) =>
    `0000${n}000-0000-4000-8000-00000000000${n}`.slice(-36);

  const seed = async (opts: {
    status: string;
    attachedFileId?: string;
    content?: string;
    metadata?: unknown;
  }) => {
    counter++;
    await db.createRecord({
      id: `rec-${counter}`,
      title: `Record ${counter}`,
      type: 'session',
      status: opts.status,
      content: opts.content ?? 'body',
      metadata:
        opts.metadata === undefined
          ? undefined
          : typeof opts.metadata === 'string'
            ? opts.metadata
            : JSON.stringify(opts.metadata),
      attached_files: opts.attachedFileId
        ? JSON.stringify([{ id: opts.attachedFileId }])
        : undefined,
      author: 'tester',
    });
  };

  const seedDraft = async (opts: {
    status?: string;
    attachedFileId?: string;
    body?: string;
    metadata?: unknown;
  }) => {
    counter++;
    await db.createDraft({
      id: `draft-${counter}`,
      title: `Draft ${counter}`,
      type: 'bylaw',
      status: opts.status ?? 'draft',
      markdown_body: opts.body ?? 'body',
      metadata:
        opts.metadata === undefined ? null : JSON.stringify(opts.metadata),
      attached_files: opts.attachedFileId
        ? JSON.stringify([{ id: opts.attachedFileId }])
        : null,
      author: 'tester',
      created_by: 'tester',
    });
  };

  const vis = (id: string, statuses = PUBLIC) =>
    db.fileRecordVisibility(id, statuses);

  beforeEach(async () => {
    counter = 0;
    testConfig = createTestDirectory('published-attachment-lookup');
    createRolesConfig(testConfig);
    civicPress = new CivicPress({ dataDir: testConfig.dataDir });
    await civicPress.initialize();
    db = civicPress.getDatabaseService();
  });

  afterEach(async () => {
    await cleanupTestDirectory(testConfig);
  });

  it('is public for a file in a published record’s attached_files', async () => {
    const id = uuid(1);
    await seed({ status: 'published', attachedFileId: id });
    expect(await vis(id)).toBe('public');
  });

  it('is public for a bare UUID embedded in published content', async () => {
    const id = uuid(2);
    await seed({ status: 'published', content: `text ![x](${id}) more` });
    expect(await vis(id)).toBe('public');
  });

  it('is unpublished while the only referencing record is a draft', async () => {
    const id = uuid(3);
    await seed({ status: 'draft', attachedFileId: id });
    expect(await vis(id)).toBe('unpublished');
  });

  it('is none for a file no record references', async () => {
    await seed({ status: 'published', attachedFileId: uuid(4) });
    expect(await vis(uuid(5))).toBe('none');
  });

  it('uses the status LIST it is given: archived and expired are public, a custom status is not', async () => {
    const archived = uuid(1);
    const expired = uuid(2);
    const custom = uuid(3);
    await seed({ status: 'archived', attachedFileId: archived });
    await seed({ status: 'expired', attachedFileId: expired });
    await seed({ status: 'in_camera', attachedFileId: custom });
    expect(await vis(archived)).toBe('public');
    expect(await vis(expired)).toBe('public');
    expect(await vis(custom)).toBe('unpublished');
    // A narrower list is honoured, and an empty list makes nothing public.
    expect(await vis(archived, ['published'])).toBe('unpublished');
    expect(await vis(archived, [])).toBe('unpublished');
  });

  it('public wins when a public record and a draft both reference the file', async () => {
    const id = uuid(6);
    await seed({ status: 'draft', attachedFileId: id });
    await seed({ status: 'published', attachedFileId: id });
    expect(await vis(id)).toBe('public');
  });

  describe('record_drafts (editor drafts exist only there until publish)', () => {
    it('counts attached_files, the markdown body and media.* as unpublished', async () => {
      await seedDraft({ attachedFileId: uuid(1) });
      await seedDraft({ body: `![img](${uuid(2)})` });
      await seedDraft({
        metadata: { media: { minutes: `/api/v1/storage/files/${uuid(3)}` } },
      });
      expect(await vis(uuid(1))).toBe('unpublished');
      expect(await vis(uuid(2))).toBe('unpublished');
      expect(await vis(uuid(3))).toBe('unpublished');
    });

    it('never takes "public" from a draft row’s own (client-supplied) status', async () => {
      await seedDraft({ status: 'published', attachedFileId: uuid(4) });
      expect(await vis(uuid(4))).toBe('unpublished');
    });
  });

  describe('media.* file pointers (the session schema’s "Path or URL" fields)', () => {
    it.each(['transcript', 'recording', 'minutes', 'agenda'])(
      'matches media.%s exactly',
      async (key) => {
        const id = uuid(7);
        await seed({
          status: 'published',
          metadata: { media: { [key]: `/api/v1/storage/files/${id}` } },
        });
        expect(await vis(id)).toBe('public');
      }
    );

    it.each([
      [
        'an absolute URL',
        (id: string) => `https://city.example/api/v1/storage/files/${id}`,
      ],
      [
        'a query string',
        (id: string) => `/api/v1/storage/files/${id}?download=1`,
      ],
      ['a fragment', (id: string) => `/api/v1/storage/files/${id}#t=10`],
      ['a bare UUID', (id: string) => id],
    ])('accepts %s', async (_label, ref) => {
      const id = uuid(8);
      await seed({
        status: 'draft',
        metadata: { media: { transcript: ref(id) } },
      });
      expect(await vis(id)).toBe('unpublished');
    });

    it('does not match a different id that merely starts with this one', async () => {
      const id = uuid(9);
      await seed({
        status: 'published',
        metadata: { media: { transcript: `/api/v1/storage/files/${id}0` } },
      });
      expect(await vis(id)).toBe('none');
    });

    it('ignores capture.* (av_file is the unredacted original; public_file duplicates attached_files)', async () => {
      const raw = uuid(1);
      const pub = uuid(2);
      await seed({
        status: 'published',
        metadata: { capture: { av_file: raw, public_file: pub } },
      });
      expect(await vis(raw)).toBe('none');
      expect(await vis(pub)).toBe('none');
    });

    it('ignores the id anywhere else in metadata', async () => {
      const id = uuid(3);
      await seed({
        status: 'published',
        metadata: { notes: `see /api/v1/storage/files/${id}` },
      });
      expect(await vis(id)).toBe('none');
    });
  });

  it('survives a row whose metadata is not valid JSON', async () => {
    await seed({ status: 'published', metadata: '{not json' });
    await seedDraft({});
    await db
      .getAdapter()
      .execute("UPDATE record_drafts SET metadata = '{also bad' WHERE id = ?", [
        `draft-${counter}`,
      ]);
    const id = uuid(4);
    await seed({
      status: 'draft',
      metadata: { media: { transcript: `/api/v1/storage/files/${id}` } },
    });
    expect(await vis(id)).toBe('unpublished');
    expect(await vis(uuid(5))).toBe('none');
  });

  // The id is interpolated into a LIKE pattern, so a non-UUID must be refused
  // rather than matched: '%' or an empty string would otherwise match every
  // row and open (or close) every file at once.
  it.each(['', '%', '_', '%-%-%-%-%', 'not-a-uuid'])(
    'answers none for the non-UUID id %j instead of pattern-matching it',
    async (bogus) => {
      await seed({ status: 'published', attachedFileId: uuid(6) });
      await seed({ status: 'draft', attachedFileId: uuid(7) });
      expect(await vis(bogus)).toBe('none');
    }
  );
});
