import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
} from '../fixtures/test-setup';

// Every publish and every server write is a real Git commit.
vi.setConfig({ testTimeout: 60000, hookTimeout: 30000 });

await setupGlobalTestEnvironment();

/**
 * A clerk edits a session record while BroadcastBox writes the recording and
 * the transcript onto it, then publishes: the published record must still
 * carry `metadata.capture`, `transcript_status`, `media.transcript*` and the
 * public 'Recording' attachment (core/src/records/server-owned-fields.ts).
 * Before the fix the draft replaced metadata and attached_files wholesale and
 * the video and transcript were gone.
 */
describe('publishing a draft keeps server-owned record fields', () => {
  let context: any;
  let app: any;
  let token: string;
  const SYSTEM = { id: 1, username: 'system', role: 'admin' } as any;

  beforeEach(async () => {
    context = await createAPITestContext();
    app = context.api.getApp();
    // Hermetic instance: everything this test writes lands under os.tmpdir().
    expect(
      resolve(context.civic.getDataDir()).startsWith(resolve(tmpdir()))
    ).toBe(true);
    const auth = await request(app)
      .post('/api/v1/auth/simulated')
      .send({ username: 'admin', role: 'admin' });
    if (!auth.body.success || !auth.body.data?.session) {
      throw new Error(`Auth failed: ${JSON.stringify(auth.body)}`);
    }
    token = auth.body.data.session.token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupAPITestContext(context);
  });

  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  const doc = (id: string) => ({
    id,
    path: `/api/v1/storage/files/${id}`,
    original_name: `${id}.pdf`,
    category: 'Document',
  });

  it('body edit + publish keeps capture, transcript and the recording; a removed normal attachment stays removed', async () => {
    const id = 'session-keeps-server-fields';

    // 1. The record, published with two normal attachments.
    const created = await auth(
      request(app).put(`/api/v1/records/${id}/draft`)
    ).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv1',
      metadata: { tags: ['council'], description: 'Minutes' },
      attachedFiles: [doc('agenda-1'), doc('minutes-1')],
    });
    expect(created.status).toBe(200);
    const first = await auth(
      request(app).post(`/api/v1/records/${id}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(first.status);

    // 2. The clerk opens the editor and the draft is taken from the record
    //    as the editor builds it (metadata = tags + description).
    const opened = await auth(
      request(app).put(`/api/v1/records/${id}/draft`)
    ).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv1',
      metadata: { tags: ['council'], description: 'Minutes' },
      attachedFiles: [doc('agenda-1'), doc('minutes-1')],
    });
    expect(opened.status).toBe(200);

    // 3. Meanwhile the server writes onto the RECORD, as BroadcastBox does.
    const rm = context.civic.getRecordManager();
    await rm.mergeCapture(
      id,
      {
        device: 'bb-1',
        av_file: 'raw-1',
        redaction_status: 'pending',
        public_file: null,
      },
      SYSTEM
    );
    await rm.mergeCapture(
      id,
      { redaction_status: 'complete', public_file: 'public-1' },
      SYSTEM,
      {
        appendAttachedFile: {
          id: 'public-1',
          path: '/api/v1/storage/files/public-1',
          original_name: `recording-${id}-public.mp4`,
          description: 'Session recording (redacted public variant)',
          category: 'Recording',
        },
      }
    );
    await rm.updateRecord(
      id,
      {
        metadata: {
          transcript_status: 'automated',
          media: {
            transcript: 'records/session/x.transcript.vtt',
            transcript_data: { language: 'en', text: 'Hello.', segments: [] },
          },
          // Draft structured minutes, seeded for the clerk to review.
          topics: [{ title: 'Item 1', description: 'Budget adopted' }],
          minutes_status: 'draft',
        },
      },
      SYSTEM
    );

    // 4. The clerk edits the body, removes the minutes attachment, publishes.
    const edited = await auth(
      request(app).put(`/api/v1/records/${id}/draft`)
    ).send({
      markdownBody: '# Regular Council Meeting\n\nv2 edited by the clerk',
      metadata: { tags: ['council'], description: 'Minutes' },
      attachedFiles: [doc('agenda-1')],
    });
    expect(edited.status).toBe(200);
    const published = await auth(
      request(app).post(`/api/v1/records/${id}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(published.status);

    // 5. What is stored (DB row) and what is on disk (the record file).
    const row = await context.civic.getDatabaseService().getRecord(id);
    const metadata = JSON.parse(row.metadata);
    const ids = JSON.parse(row.attached_files).map((f: any) => f.id);
    const file = readFileSync(
      join(context.civic.getDataDir(), row.path),
      'utf8'
    );

    expect({
      body: row.content.includes('v2 edited by the clerk'),
      capture: metadata.capture,
      transcript_status: metadata.transcript_status,
      transcript: metadata.media?.transcript,
      transcriptText: metadata.media?.transcript_data?.text,
      topics: metadata.topics,
      minutes_status: metadata.minutes_status,
      attachments: ids,
    }).toEqual({
      body: true,
      capture: expect.objectContaining({
        av_file: 'raw-1',
        public_file: 'public-1',
        redaction_status: 'complete',
      }),
      transcript_status: 'automated',
      transcript: 'records/session/x.transcript.vtt',
      transcriptText: 'Hello.',
      topics: [{ title: 'Item 1', description: 'Budget adopted' }],
      minutes_status: 'draft',
      attachments: ['agenda-1', 'public-1'],
    });
    expect(file).toContain('public_file: public-1');
    expect(file).toContain('topics:');
    expect(file).toContain('Budget adopted');
    expect(file).toContain('minutes_status: draft');
    expect(file).toContain('transcript_status: automated');
    expect(file).not.toContain('minutes-1');

    // The public API read shows the same.
    const read = await auth(request(app).get(`/api/v1/records/${id}`));
    expect(read.status).toBe(200);
    expect(read.body.data.attachedFiles.map((f: any) => f.id)).toEqual([
      'agenda-1',
      'public-1',
    ]);
    expect(read.body.data.metadata?.topics).toEqual([
      { title: 'Item 1', description: 'Budget adopted' },
    ]);
    expect(read.body.data.metadata?.minutes_status).toBe('draft');
  });
  const storedRecord = (id: string) => {
    return context.civic
      .getDatabaseService()
      .getRecord(id)
      .then((row: any) => ({
        row,
        metadata: JSON.parse(row.metadata),
        ids: row.attached_files
          ? JSON.parse(row.attached_files).map((f: any) => f.id)
          : [],
        file: readFileSync(join(context.civic.getDataDir(), row.path), 'utf8'),
      }));
  };

  const injected = {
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
  };

  const expectNothingInjected = (
    s: Awaited<ReturnType<typeof storedRecord>>
  ) => {
    expect({
      capture: s.metadata.capture,
      transcript_status: s.metadata.transcript_status,
      media: s.metadata.media,
    }).toEqual({
      capture: undefined,
      transcript_status: undefined,
      media: { livestream: 'https://example.org/live' },
    });
    expect(s.file).not.toContain('someone-elses-raw');
    expect(s.file).not.toContain('forged-vtt');
  };

  it('a draft cannot put server-owned keys on an existing record or a new one', async () => {
    // Existing record, no recording yet.
    const id = 'session-no-recording-yet';
    await auth(request(app).put(`/api/v1/records/${id}/draft`)).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv1',
      metadata: { tags: ['council'] },
    });
    await auth(request(app).post(`/api/v1/records/${id}/publish`)).send({
      status: 'published',
    });
    const edited = await auth(
      request(app).put(`/api/v1/records/${id}/draft`)
    ).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv2',
      metadata: injected,
    });
    expect(edited.status).toBe(200);
    const published = await auth(
      request(app).post(`/api/v1/records/${id}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(published.status);
    expectNothingInjected(await storedRecord(id));

    // A brand-new record published from such a draft.
    const fresh = 'session-fresh-injected';
    const created = await auth(
      request(app).put(`/api/v1/records/${fresh}/draft`)
    ).send({
      title: 'Special Meeting',
      type: 'session',
      markdownBody: '# Special Meeting\n',
      metadata: injected,
    });
    expect(created.status).toBe(200);
    const firstPublish = await auth(
      request(app).post(`/api/v1/records/${fresh}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(firstPublish.status);
    expectNothingInjected(await storedRecord(fresh));
  });

  it('a draft taken before a public recording was withdrawn does not bring it back', async () => {
    const id = 'session-withdrawn-recording';
    await sessionWithServerWrites(id);
    const draft = await auth(
      request(app).put(`/api/v1/records/${id}/draft`)
    ).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv2',
      metadata: { tags: ['council'] },
      attachedFiles: [doc('agenda-1'), doc('public-1')],
    });
    expect(draft.status).toBe(200);
    await context.civic
      .getRecordManager()
      .mergeCapture(id, { public_file: null }, SYSTEM, {
        removeAttachedFileIds: () => ['public-1'],
      });
    const published = await auth(
      request(app).post(`/api/v1/records/${id}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(published.status);

    const s = await storedRecord(id);
    expect(s.ids).toEqual(['agenda-1']);
    expect(s.file).not.toContain('files/public-1');
    const anonymous = await request(app).get(`/api/v1/records/${id}`);
    expect(JSON.stringify(anonymous.body)).not.toContain('files/public-1');
  });

  it('a clerk can remove every attachment (an empty list is not "no list")', async () => {
    const id = 'session-remove-all-attachments';
    await auth(request(app).put(`/api/v1/records/${id}/draft`)).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv1',
      metadata: { tags: ['council'] },
      attachedFiles: [doc('agenda-1'), doc('minutes-1')],
    });
    await auth(request(app).post(`/api/v1/records/${id}/publish`)).send({
      status: 'published',
    });
    expect((await storedRecord(id)).ids).toEqual(['agenda-1', 'minutes-1']);

    // A new draft row, first saved with the list emptied in the editor.
    const emptied = await auth(
      request(app).put(`/api/v1/records/${id}/draft`)
    ).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv2',
      metadata: { tags: ['council'] },
      attachedFiles: [],
    });
    expect(emptied.status).toBe(200);
    const published = await auth(
      request(app).post(`/api/v1/records/${id}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(published.status);

    const s = await storedRecord(id);
    expect(s.ids).toEqual([]);
    expect(s.file).not.toContain('agenda-1');
    expect(s.file).not.toContain('minutes-1');
  });

  // ---- PUT /api/v1/records/:id (a direct, partial update) ----

  /** A published session record carrying what BroadcastBox wrote. */
  const sessionWithServerWrites = async (id: string) => {
    await auth(request(app).put(`/api/v1/records/${id}/draft`)).send({
      title: 'Regular Council Meeting',
      type: 'session',
      markdownBody: '# Regular Council Meeting\n\nv1',
      metadata: {
        tags: ['council'],
        description: 'Minutes',
        document_number: 'SES-2026-001',
      },
      attachedFiles: [doc('agenda-1'), doc('minutes-1')],
    });
    const pub = await auth(
      request(app).post(`/api/v1/records/${id}/publish`)
    ).send({ status: 'published' });
    expect([200, 201]).toContain(pub.status);
    const rm = context.civic.getRecordManager();
    await rm.mergeCapture(
      id,
      {
        device: 'bb-1',
        av_file: 'raw-1',
        redaction_status: 'complete',
        public_file: 'public-1',
      },
      SYSTEM,
      {
        appendAttachedFile: {
          id: 'public-1',
          path: '/api/v1/storage/files/public-1',
          original_name: `recording-${id}-public.mp4`,
          category: 'Recording',
        },
      }
    );
    await rm.updateRecord(
      id,
      {
        metadata: {
          transcript_status: 'automated',
          media: {
            transcript: 'records/session/x.transcript.vtt',
            transcript_data: { language: 'en', text: 'Hello.', segments: [] },
          },
        },
      },
      SYSTEM
    );
    const before = await storedRecord(id);
    expect(before.metadata.capture?.public_file).toBe('public-1');
    expect(before.ids).toEqual(['agenda-1', 'minutes-1', 'public-1']);
    return before;
  };

  const forgedPut = {
    metadata: {
      capture: {
        av_file: 'other-raw',
        all_public: true,
        redaction_status: 'pending',
      },
      transcript_status: 'human',
      media: { recording: 'x' },
      document_number: 'X-1',
      tags: ['edited'],
    },
    attachedFiles: [doc('agenda-1')],
  };

  const expectServerFieldsKept = (
    s: Awaited<ReturnType<typeof storedRecord>>,
    documentNumber: string
  ) => {
    expect({
      capture: s.metadata.capture,
      transcript_status: s.metadata.transcript_status,
      transcript: s.metadata.media?.transcript,
      transcriptText: s.metadata.media?.transcript_data?.text,
      document_number: s.metadata.document_number,
    }).toEqual({
      capture: expect.objectContaining({
        av_file: 'raw-1',
        public_file: 'public-1',
        redaction_status: 'complete',
      }),
      transcript_status: 'automated',
      transcript: 'records/session/x.transcript.vtt',
      transcriptText: 'Hello.',
      document_number: documentNumber,
    });
    expect(s.metadata.capture.all_public).toBeUndefined();
    expect(s.file).toContain('public_file: public-1');
    expect(s.file).toContain('transcript_status: automated');
    expect(s.file).not.toContain('other-raw');
  };

  const clerkToken = async () => {
    const res = await request(app)
      .post('/api/v1/auth/simulated')
      .send({ username: 'clerk', role: 'clerk' });
    return res.body.data.session.token as string;
  };

  it.each([
    ['admin', () => Promise.resolve(token)],
    ['clerk', clerkToken],
  ])(
    'PUT /records/:id as %s keeps capture, transcript, document_number and the recording; applies the rest',
    async (who, getToken) => {
      const id = `session-put-guard-${who}`;
      const before = await sessionWithServerWrites(id);
      const bearer = await getToken();

      const put = await request(app)
        .put(`/api/v1/records/${id}`)
        .set('Authorization', `Bearer ${bearer}`)
        .send(forgedPut);
      expect(put.status).toBe(200);
      // The response is the stored record: the dropped values never appear.
      expect(put.body.data.metadata.capture.av_file).toBe('raw-1');
      expect(put.body.data.metadata.transcript_status).toBe('automated');

      const s = await storedRecord(id);
      expectServerFieldsKept(s, before.metadata.document_number);
      expect(before.metadata.document_number).toBeTruthy();
      expect(s.metadata.media?.recording).toBe('x');
      expect(s.metadata.tags).toEqual(['edited']);
      expect(s.ids).toEqual(['agenda-1', 'public-1']);
      expect(s.file).not.toContain('minutes-1');
    }
  );

  /**
   * The test workflow has no `published` → `archived` edge; put the record at
   * a status the archive transition is allowed from (an internal write).
   */
  const toProposed = (id: string) =>
    context.civic
      .getRecordManager()
      .updateRecord(id, { status: 'proposed' }, SYSTEM);

  it('PUT /records/:id with only a status (the UI archive) leaves everything intact', async () => {
    const id = 'session-put-archive';
    const before = await sessionWithServerWrites(id);
    await toProposed(id);
    const put = await auth(request(app).put(`/api/v1/records/${id}`)).send({
      status: 'archived',
    });
    expect(put.status).toBe(200);
    const s = await storedRecord(id);
    expect(s.row.status).toBe('archived');
    expectServerFieldsKept(s, before.metadata.document_number);
    expect(s.metadata.tags).toEqual(['council']);
    expect(s.ids).toEqual(['agenda-1', 'minutes-1', 'public-1']);
  });

  it('POST /records/:id/status keeps capture, media and the public recording', async () => {
    const id = 'session-status-route';
    const before = await sessionWithServerWrites(id);
    await toProposed(id);
    const res = await auth(
      request(app).post(`/api/v1/records/${id}/status`)
    ).send({ status: 'archived', comment: 'done' });
    expect(res.status).toBe(200);
    const s = await storedRecord(id);
    expect(s.row.status).toBe('archived');
    expectServerFieldsKept(s, before.metadata.document_number);
    expect(s.metadata.statusChangeComment).toBe('done');
    expect(s.metadata.previousStatus).toBe('proposed');
    expect(s.ids).toEqual(['agenda-1', 'minutes-1', 'public-1']);
  });
});
