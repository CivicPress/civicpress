/**
 * Publishing a draft over an existing record must not drop what the SERVER
 * wrote onto the record after the editor's draft was taken.
 *
 * BroadcastBox writes `metadata.capture` (raw + public recording, redaction
 * latch), `transcript_status` and `media.transcript*`, and the redaction
 * worker appends the public 'Recording' attachment — all onto the RECORD row.
 * The editor's draft never carries them (it is taken before, or loads only
 * tags/description), and MoveToRecords replaced the record's metadata and
 * attached_files wholesale with the draft's: the clerk's publish silently
 * removed the video and the transcript.
 *
 * See core/src/records/server-owned-fields.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ResourceLockManager } from '../resource-lock.js';
import { CivicPress, CivicPressConfig } from '../../civic-core.js';
import { DatabaseService } from '../../database/database-service.js';
import { RecordManager } from '../../records/record-manager.js';
import { AuthUser } from '../../auth/auth-service.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import yaml from 'js-yaml';

const ID = 'session-server-owned';
const RAW = 'raw-uuid-1';
const PUBLIC = 'public-uuid-1';

const doc = (id: string) => ({
  id,
  path: `/api/v1/storage/files/${id}`,
  original_name: `${id}.pdf`,
  category: 'Document',
});

describe('PublishDraftSaga keeps server-owned record fields', () => {
  let testDir: string;
  let civic: CivicPress;
  let db: DatabaseService;
  let rm: RecordManager;
  const user: AuthUser = {
    id: 1,
    username: 'clerk',
    role: 'admin',
    email: 'clerk@example.com',
    name: 'Clerk',
  };

  beforeEach(async () => {
    testDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'civicpress-saga-server-owned-')
    );
    await fs.mkdir(path.join(testDir, '.system-data'), { recursive: true });
    await fs.mkdir(path.join(testDir, 'records'), { recursive: true });
    execSync('git init', { cwd: testDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', {
      cwd: testDir,
      stdio: 'ignore',
    });
    execSync('git config user.email "test@example.com"', {
      cwd: testDir,
      stdio: 'ignore',
    });
    const config: CivicPressConfig = {
      dataDir: testDir,
      systemDataDir: path.join(testDir, '.system-data'),
      database: {
        type: 'sqlite',
        sqlite: { file: path.join(testDir, '.system-data', 'test.db') },
      },
    };
    civic = new CivicPress(config);
    await civic.initialize();
    db = civic.getDatabaseService();
    rm = civic.getRecordManager();
    expect(path.resolve(testDir).startsWith(path.resolve(os.tmpdir()))).toBe(
      true
    );
  });

  afterEach(async () => {
    try {
      await civic?.shutdown();
    } catch {
      // ignore
    }
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  });

  /** The editor's draft row, as the editor saves it (no server keys). */
  const editorDraft = (body: string, attached: unknown[]) =>
    db.createDraft({
      id: ID,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: body,
      metadata: JSON.stringify({ tags: ['council'], description: 'Minutes' }),
      attached_files: JSON.stringify(attached),
      author: 'clerk',
      created_by: 'clerk',
    });

  /** A published session record with two normal attachments. */
  const publishedSession = async () => {
    await editorDraft('# Regular Council Meeting\n\nv1', [
      doc('agenda-1'),
      doc('minutes-1'),
    ]);
    await rm.publishDraft(ID, user, 'published');
  };

  /** What BroadcastBox writes onto the record after the draft was taken. */
  const serverWrites = async () => {
    // upload finalize (linkFileToSession)
    await rm.mergeCapture(
      ID,
      {
        device: 'bb-1',
        av_file: RAW,
        redaction_status: 'pending',
        public_file: null,
      },
      user
    );
    // redaction worker writeBack: latch + public 'Recording' attachment
    await rm.mergeCapture(
      ID,
      { redaction_status: 'complete', public_file: PUBLIC },
      user,
      {
        appendAttachedFile: {
          id: PUBLIC,
          path: `/api/v1/storage/files/${PUBLIC}`,
          original_name: `recording-${ID}-public.mp4`,
          description: 'Session recording (redacted public variant)',
          category: 'Recording',
        },
      }
    );
    // transcription gateway writeTranscript
    await rm.updateRecord(
      ID,
      {
        metadata: {
          transcript_status: 'automated',
          media: {
            transcript: 'records/session/x.transcript.vtt',
            transcript_data: { language: 'en', text: 'Hello.', segments: [] },
          },
        },
      },
      user
    );
  };

  const stored = async () => {
    const row = (await db.getRecord(ID)) as Record<string, any>;
    const metadata =
      typeof row.metadata === 'string'
        ? JSON.parse(row.metadata)
        : row.metadata;
    const attached = row.attached_files ? JSON.parse(row.attached_files) : [];
    const file = await fs.readFile(path.join(testDir, row.path), 'utf8');
    return {
      metadata,
      ids: attached.map((f: { id: string }) => f.id),
      content: row.content as string,
      file,
    };
  };

  it('a body-only edit published over the record keeps capture, transcript and the recording', async () => {
    await publishedSession();
    // Clerk opens the editor: the draft is taken BEFORE the recording lands.
    await serverWrites();
    const before = await stored();
    expect(before.metadata.capture?.public_file).toBe(PUBLIC);
    expect(before.metadata.transcript_status).toBe('automated');
    expect(before.ids).toEqual(['agenda-1', 'minutes-1', PUBLIC]);
    await editorDraft('# Regular Council Meeting\n\nv2 edited', [
      doc('agenda-1'),
      doc('minutes-1'),
    ]);
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.content).toContain('v2 edited');
    expect(s.metadata.capture).toMatchObject({
      av_file: RAW,
      public_file: PUBLIC,
      redaction_status: 'complete',
    });
    expect(s.metadata.transcript_status).toBe('automated');
    expect(s.metadata.media).toMatchObject({
      transcript: 'records/session/x.transcript.vtt',
      transcript_data: { text: 'Hello.' },
    });
    expect(s.metadata.tags).toEqual(['council']);
    expect(s.ids).toEqual(['agenda-1', 'minutes-1', PUBLIC]);
    // The record FILE (the source of truth on disk) carries them too.
    expect(s.file).toContain(`public_file: ${PUBLIC}`);
    expect(s.file).toContain('transcript_status: automated');
    expect(s.file).toContain(PUBLIC);
  });

  it('a draft that removes a normal attachment still removes it', async () => {
    await publishedSession();
    await serverWrites();
    await editorDraft('# Regular Council Meeting\n\nv2', [doc('agenda-1')]);
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.ids).toEqual(['agenda-1', PUBLIC]);
    expect(s.metadata.capture?.public_file).toBe(PUBLIC);
  });

  it('a draft holding an OLDER copy of a server-owned key does not roll it back', async () => {
    await publishedSession();
    // Draft taken while redaction was still pending (full metadata copy).
    await rm.mergeCapture(
      ID,
      {
        av_file: RAW,
        redaction_status: 'pending',
        public_file: null,
      },
      user
    );
    const pendingCapture = {
      av_file: RAW,
      redaction_status: 'pending',
      public_file: null,
    };
    await serverWrites();
    await db.createDraft({
      id: ID,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: '# Regular Council Meeting\n\nv3',
      metadata: JSON.stringify({ tags: ['council'], capture: pendingCapture }),
      attached_files: JSON.stringify([doc('agenda-1'), doc('minutes-1')]),
      author: 'clerk',
      created_by: 'clerk',
    });
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.metadata.capture).toMatchObject({
      public_file: PUBLIC,
      redaction_status: 'complete',
    });
    expect(s.ids).toContain(PUBLIC);
  });

  it('a draft can still set non-server media fields', async () => {
    await publishedSession();
    await serverWrites();
    await db.createDraft({
      id: ID,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: '# Regular Council Meeting\n\nv4',
      metadata: JSON.stringify({
        media: { livestream: 'https://example.org/live' },
      }),
      attached_files: JSON.stringify([doc('agenda-1')]),
      author: 'clerk',
      created_by: 'clerk',
    });
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.metadata.media).toMatchObject({
      livestream: 'https://example.org/live',
      transcript: 'records/session/x.transcript.vtt',
      transcript_data: { text: 'Hello.' },
    });
  });
  /** A draft row that CARRIES server-owned keys it has no business setting. */
  const injectedDraft = (id: string, body: string) =>
    db.createDraft({
      id,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: body,
      metadata: JSON.stringify({
        tags: ['council'],
        capture: {
          av_file: 'someone-elses-raw',
          redaction_status: 'pending',
          segments: [{ start: 0, end: 9999, public: true }],
        },
        transcript_status: 'automated',
        media: {
          livestream: 'https://example.org/live',
          transcript: '/api/v1/storage/files/forged-vtt',
          transcript_data: { language: 'en', text: 'Forged.', segments: [] },
        },
      }),
      attached_files: JSON.stringify([doc('agenda-1')]),
      author: 'clerk',
      created_by: 'clerk',
    });

  const expectNoInjectedKeys = (s: Awaited<ReturnType<typeof stored>>) => {
    expect(s.metadata.capture).toBeUndefined();
    expect(s.metadata.transcript_status).toBeUndefined();
    // Only the server keys under `media` are dropped; the rest follows the draft.
    expect(s.metadata.media).toEqual({
      livestream: 'https://example.org/live',
    });
    expect(s.metadata.tags).toEqual(['council']);
    expect(s.file).not.toContain('someone-elses-raw');
    expect(s.file).not.toContain('forged-vtt');
    expect(s.file).not.toContain('transcript_status');
  };

  it('a draft cannot set server-owned keys on a record that holds none', async () => {
    await publishedSession(); // no recording, no transcript yet
    await injectedDraft(ID, '# Regular Council Meeting\n\nv2');
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.content).toContain('v2');
    expectNoInjectedKeys(s);
  });

  it('a draft published as a NEW record cannot carry server-owned keys', async () => {
    await injectedDraft(ID, '# Regular Council Meeting\n\nfirst');
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.content).toContain('first');
    expectNoInjectedKeys(s);
  });

  it('a draft with no attachment list keeps the record attachments in the row AND the file', async () => {
    await publishedSession();
    await serverWrites();
    await db.createDraft({
      id: ID,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: '# Regular Council Meeting\n\nv5',
      metadata: JSON.stringify({ tags: ['council'] }),
      attached_files: null,
      author: 'clerk',
      created_by: 'clerk',
    });
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.ids).toEqual(['agenda-1', 'minutes-1', PUBLIC]);
    // The file used to be written with no attachments at all.
    expect(s.file).toContain('agenda-1');
    expect(s.file).toContain('minutes-1');
    expect(s.file).toContain(PUBLIC);
  });

  it('publish waits for a capture writer holding the capture lock, and keeps its write', async () => {
    await publishedSession();
    await rm.mergeCapture(
      ID,
      { av_file: RAW, redaction_status: 'pending', public_file: null },
      user
    );
    await editorDraft('# Regular Council Meeting\n\nv6', [doc('agenda-1')]);

    // A capture writer (mergeCapture) is mid-flight: it holds the lock.
    const locks = new ResourceLockManager(db);
    await locks.acquireExternalLock(`capture:${ID}`, 'test-capture-writer');
    const publishing = rm.publishDraft(ID, user, 'published');
    try {
      await new Promise((r) => setTimeout(r, 1500));
      // The publish must not have read-and-written the record meanwhile.
      const during = (await db.getRecord(ID)) as Record<string, any>;
      expect(during.content).not.toContain('v6');
      // The writer finishes its write, then releases.
      const meta = JSON.parse(during.metadata);
      await db.updateRecord(ID, {
        metadata: JSON.stringify({
          ...meta,
          capture: {
            ...meta.capture,
            redaction_status: 'complete',
            public_file: 'late-public',
          },
        }),
      });
    } finally {
      await locks.releaseExternalLock(`capture:${ID}`, 'test-capture-writer');
    }
    await publishing;

    const s = await stored();
    expect(s.content).toContain('v6');
    expect(s.metadata.capture).toMatchObject({
      av_file: RAW,
      redaction_status: 'complete',
      public_file: 'late-public',
    });
    expect(s.file).toContain('public_file: late-public');
  });

  /** The transcription gateway's writeTranscript, with draft minutes. */
  const TOPICS = [
    { title: 'Item 1', description: 'Budget adopted' },
    { title: 'Item 2', description: 'Zoning referred' },
  ];
  const transcriptionWithMinutes = () =>
    rm.updateRecord(
      ID,
      {
        metadata: {
          transcript_status: 'automated',
          media: {
            transcript: 'records/session/x.transcript.vtt',
            transcript_data: { language: 'en', text: 'Hello.', segments: [] },
          },
          topics: TOPICS,
          minutes_status: 'draft',
        },
      },
      user
    );

  /**
   * The record file's frontmatter, parsed. `topics` is a top-level field;
   * `minutes_status` is a passthrough the serializer nests under `metadata:`.
   */
  const frontmatter = (file: string) => {
    const fm = yaml.load(file.split(/^---$/m)[1]) as Record<string, any>;
    return { ...(fm.metadata ?? {}), ...fm };
  };

  it('a draft taken before transcription keeps the draft minutes', async () => {
    await publishedSession();
    await editorDraft('# Regular Council Meeting\n\nv8', [doc('agenda-1')]);
    await transcriptionWithMinutes();
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.content).toContain('v8');
    expect(s.metadata.topics).toEqual(TOPICS);
    expect(s.metadata.minutes_status).toBe('draft');
    expect(s.metadata.transcript_status).toBe('automated');
    const fm = frontmatter(s.file);
    expect(fm.topics).toEqual(TOPICS);
    expect(fm.minutes_status).toBe('draft');
  });

  it("a clerk's edited minutes in the draft win over the record's", async () => {
    await publishedSession();
    await transcriptionWithMinutes();
    const edited = [{ title: 'Item 1', description: 'Budget adopted 5-2' }];
    await db.createDraft({
      id: ID,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: '# Regular Council Meeting\n\nv9',
      metadata: JSON.stringify({
        tags: ['council'],
        topics: edited,
        minutes_status: 'under_review',
      }),
      attached_files: JSON.stringify([doc('agenda-1')]),
      author: 'clerk',
      created_by: 'clerk',
    });
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.metadata.topics).toEqual(edited);
    expect(s.metadata.minutes_status).toBe('under_review');
    const fm = frontmatter(s.file);
    expect(fm.topics).toEqual(edited);
    expect(fm.minutes_status).toBe('under_review');
  });

  it("the draft's empty topics list clears them", async () => {
    await publishedSession();
    await transcriptionWithMinutes();
    await db.createDraft({
      id: ID,
      title: 'Regular Council Meeting',
      type: 'session',
      status: 'published',
      markdown_body: '# Regular Council Meeting\n\nv10',
      metadata: JSON.stringify({ tags: ['council'], topics: [] }),
      attached_files: JSON.stringify([doc('agenda-1')]),
      author: 'clerk',
      created_by: 'clerk',
    });
    await rm.publishDraft(ID, user, 'published');

    const s = await stored();
    expect(s.metadata.topics ?? []).toEqual([]);
    expect(s.metadata.minutes_status).toBe('draft');
    expect(s.file).not.toContain('Budget adopted');
  });

  it('a server write landing between the publish row update and its file write is in the file', async () => {
    await publishedSession();
    await serverWrites();
    await editorDraft('# Regular Council Meeting\n\nv7', [doc('agenda-1')]);

    // The transcription write-back takes no capture lock: let it land right
    // after the saga's own row update, before CreateOrUpdateFile runs.
    const original = db.updateRecord.bind(db);
    let injected = false;
    (db as any).updateRecord = async (id: string, updates: any) => {
      const out = await original(id, updates);
      if (!injected && updates?.workflow_state === null) {
        injected = true;
        const meta = JSON.parse(updates.metadata);
        await original(id, {
          metadata: JSON.stringify({
            ...meta,
            transcript_status: 'reviewed',
          }),
        });
      }
      return out;
    };
    await rm.publishDraft(ID, user, 'published');
    expect(injected).toBe(true);

    const s = await stored();
    expect(s.metadata.transcript_status).toBe('reviewed');
    expect(s.file).toContain('transcript_status: reviewed');
  });

  // ---- RecordManager.updateRecordFromUserInput (PUT /records/:id) ----

  it('a guarded user update keeps capture, transcript and the recording, and applies the rest', async () => {
    await publishedSession();
    await serverWrites();
    const out = await rm.updateRecordFromUserInput(
      ID,
      {
        metadata: {
          capture: {
            av_file: 'someone-elses-raw',
            redaction_status: 'pending',
            all_public: true,
          },
          transcript_status: 'human',
          media: { recording: 'x.mp4' },
          tags: ['edited'],
        },
        attachedFiles: [doc('agenda-1')],
      },
      user
    );
    expect(out).not.toBeNull();
    const s = await stored();
    expect(s.metadata.capture).toMatchObject({
      av_file: RAW,
      redaction_status: 'complete',
      public_file: PUBLIC,
    });
    expect(s.metadata.capture.all_public).toBeUndefined();
    expect(s.metadata.transcript_status).toBe('automated');
    expect(s.metadata.media).toMatchObject({
      recording: 'x.mp4',
      transcript: 'records/session/x.transcript.vtt',
    });
    expect(s.metadata.tags).toEqual(['edited']);
    expect(s.ids).toEqual(['agenda-1', PUBLIC]);
    expect(s.file).not.toContain('someone-elses-raw');
    expect(s.file).toContain(`public_file: ${PUBLIC}`);
  });

  it('returns null for a missing record', async () => {
    expect(
      await rm.updateRecordFromUserInput('no-such-record', { title: 'x' }, user)
    ).toBeNull();
  });

  it('a guarded user update waits for a capture writer holding the lock, and keeps its write', async () => {
    await publishedSession();
    await rm.mergeCapture(
      ID,
      { av_file: RAW, redaction_status: 'pending', public_file: null },
      user
    );

    const locks = new ResourceLockManager(db);
    await locks.acquireExternalLock(`capture:${ID}`, 'test-capture-writer');
    let settled = false;
    const updating = rm
      .updateRecordFromUserInput(
        ID,
        { title: 'Renamed', metadata: { tags: ['edited'] } },
        user
      )
      .finally(() => {
        settled = true;
      });
    try {
      await new Promise((r) => setTimeout(r, 1500));
      expect(settled).toBe(false);
      // The writer (as mergeCaptureLocked does) updates through the
      // UNGUARDED updateRecord while holding the lock — no deadlock with the
      // saga's own record:<id> lock.
      await rm.updateRecord(
        ID,
        {
          metadata: {
            capture: {
              av_file: RAW,
              redaction_status: 'complete',
              public_file: 'late-public',
            },
          },
        },
        user
      );
    } finally {
      await locks.releaseExternalLock(`capture:${ID}`, 'test-capture-writer');
    }
    await updating;

    const s = await stored();
    expect(s.metadata.tags).toEqual(['edited']);
    expect(s.metadata.capture).toMatchObject({
      redaction_status: 'complete',
      public_file: 'late-public',
    });
    expect(s.file).toContain('public_file: late-public');
  });

  it('a guarded user update does not revert a transcript write-back that landed after its read', async () => {
    await publishedSession();
    await serverWrites();
    // The transcription write-back does not take capture:<id>; model it
    // landing between updateRecordFromUserInput's read and its updateRecord.
    const original = rm.updateRecord.bind(rm);
    let raced = false;
    rm.updateRecord = (async (id, request, u) => {
      if (!raced) {
        raced = true;
        await original(
          id,
          {
            metadata: {
              transcript_status: 'reviewed',
              topics: [{ title: 'Late' }],
            },
          },
          u
        );
      }
      return original(id, request, u);
    }) as typeof rm.updateRecord;
    try {
      await rm.updateRecordFromUserInput(
        ID,
        { metadata: { tags: ['edited'] } },
        user
      );
    } finally {
      rm.updateRecord = original;
    }
    const s = await stored();
    expect(raced).toBe(true);
    expect(s.metadata.tags).toEqual(['edited']);
    expect(s.metadata.transcript_status).toBe('reviewed');
    expect(s.metadata.topics).toEqual([{ title: 'Late' }]);
  });

  it('internal writers stay unguarded: mergeCapture and the transcription write-back still write server-owned fields', async () => {
    await publishedSession();
    await serverWrites();
    await rm.updateRecord(
      ID,
      {
        metadata: {
          transcript_status: 'reviewed',
          media: {
            transcript: 'records/session/y.transcript.vtt',
            transcript_data: { language: 'en', text: 'Bye.', segments: [] },
          },
        },
      },
      user
    );
    await rm.mergeCapture(ID, { redaction_status: 'failed' }, user);
    const s = await stored();
    expect(s.metadata.transcript_status).toBe('reviewed');
    expect(s.metadata.media.transcript).toBe(
      'records/session/y.transcript.vtt'
    );
    expect(s.metadata.capture.redaction_status).toBe('failed');
  });
});
