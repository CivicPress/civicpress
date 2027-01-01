import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import {
  RecordSchemaBuilder,
  setModuleResolver,
} from '../../core/dist/records/record-schema-builder.js';
import { ModuleResolver } from '../../core/dist/modules/module-resolver.js';
import { initializeStorageService } from '../../modules/storage/dist/index.js';
import { CoreRecordsGateway } from '../../services/transcription/dist/gateways/core-records-gateway.js';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
  type APITestContext,
} from '../fixtures/test-setup';

await setupGlobalTestEnvironment();

/**
 * S4 (maintainer decision 2026-12-28): "Nothing that belongs to a record may
 * be reachable by guests before the record is public: not the video, the
 * transcript, the attachments, or any other file."
 *
 * Driven end to end through the real routes on a hermetic tmpdir instance, in
 * the two shapes a record really takes:
 *
 *  - a BroadcastBox session: a `records` row created as a draft by the session
 *    controller, linked by the redaction worker's mergeCapture (the public
 *    video in attached_files, the original in capture.av_file) and by the
 *    transcription gateway's writeTranscript (media.transcript);
 *  - an editor draft: POST /records, which exists only in record_drafts until
 *    POST /records/:id/publish.
 *
 * "Public" is the record status list (getPublicRecordStatuses), the same list
 * the record routes use — published, archived and expired by default.
 *
 * A guest refused because the record is not public gets 404, the answer the
 * record routes give for a draft, so the response does not reveal that an
 * unpublished record owns the file.
 */

const SYSTEM_USER = { id: 1, username: 'system', role: 'admin' };

describe('S4: a record’s files stay closed to guests until the record is public', () => {
  let context: APITestContext;
  let adminToken: string;
  let clerkToken: string;
  let publicRoleToken: string;
  let fixtures: string;

  const app = () => context.api.getApp();
  const files = (id: string) => `/api/v1/storage/files/${id}`;
  const info = (id: string) => `/api/v1/storage/files/${id}/info`;

  const signIn = async (username: string, role: string) => {
    const res = await request(app())
      .post('/api/v1/auth/simulated')
      .send({ username, role });
    expect(res.status).toBe(200);
    return res.body.data.session.token as string;
  };

  const upload = async (folder: string, name: string, bytes: string) => {
    const source = path.join(fixtures, name);
    await fs.writeFile(source, bytes);
    const res = await request(app())
      .post('/api/v1/storage/files')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', source)
      .field('folder', folder);
    expect(res.status, `upload ${name} to ${folder}`).toBe(200);
    return res.body.data.id as string;
  };

  type Who = 'guest' | 'badToken' | 'publicRole' | 'clerk';
  const get = (who: Who, url: string, range?: string) => {
    const r = request(app()).get(url);
    if (who === 'badToken') r.set('Authorization', 'Bearer garbage');
    if (who === 'publicRole')
      r.set('Authorization', `Bearer ${publicRoleToken}`);
    if (who === 'clerk') r.set('Authorization', `Bearer ${clerkToken}`);
    if (range) r.set('Range', range);
    return r;
  };

  /** Download and /info must agree; both must carry the no-shared-cache headers. */
  const expectBoth = async (who: Who, id: string, status: number) => {
    const download = await get(who, files(id));
    const meta = await get(who, info(id));
    expect(download.status, `${who} GET /files/${id}`).toBe(status);
    expect(meta.status, `${who} GET /files/${id}/info`).toBe(status);
    for (const res of [download, meta]) {
      expect(res.headers['cache-control']).toBe('private, no-cache');
      expect(String(res.headers['vary'] ?? '')).toMatch(/Authorization/i);
    }
  };

  const GUESTS: Who[] = ['guest', 'badToken', 'publicRole'];

  /**
   * The transcription gateway's real write-back: uploads a transcript.vtt to
   * `transcripts` and points media.transcript at it. Returns that pointer.
   */
  const writeTranscript = async (id: string, text: string) => {
    const rm = context.civic.getRecordManager();
    const storage = context.civic.getService('storage');
    await initializeStorageService(storage);
    const gateway = new CoreRecordsGateway({
      records: rm,
      storage,
      user: SYSTEM_USER,
    } as any);
    await gateway.writeTranscript(id, {
      transcript: {
        language: 'en',
        text,
        segments: [{ start: 0, end: 1.5, text }],
      } as any,
      status: 'automated',
    });
    const withTranscript = await rm.getRecord(id);
    const media = (withTranscript.metadata?.media ??
      (withTranscript as any).media) as Record<string, unknown>;
    const transcriptRef = String(media?.transcript ?? '');
    expect(transcriptRef).toMatch(/^\/api\/v1\/storage\/files\/[0-9a-f-]{36}$/);
    return transcriptRef;
  };

  /**
   * A BroadcastBox session, built with the real writers: the controller's
   * createRecord (draft), the upload finalize's mergeCapture (av_file), the
   * redaction worker's mergeCapture + appendAttachedFile (public video), the
   * clerk's attachment, and the transcription gateway's writeTranscript.
   */
  const bbSession = async () => {
    const rm = context.civic.getRecordManager();
    const created = await rm.createRecord(
      {
        title: `Council meeting ${Math.random().toString(36).slice(2, 8)}`,
        type: 'session',
        status: 'draft',
        content: '# Council meeting\n',
        metadata: {},
      },
      SYSTEM_USER
    );
    const id = created.id as string;

    const raw = await upload('recordings_raw', 'original.mp4', 'R'.repeat(64));
    await rm.mergeCapture(
      id,
      { device: 'box-1', av_file: raw, redaction_status: 'pending' },
      SYSTEM_USER
    );

    const video = await upload('recordings', 'public.mp4', 'V'.repeat(64));
    await rm.mergeCapture(
      id,
      { public_file: video, redaction_status: 'complete' },
      SYSTEM_USER,
      {
        appendAttachedFile: {
          id: video,
          path: `/api/v1/storage/files/${video}`,
          original_name: `recording-${id}-public.mp4`,
          description: 'Session recording (redacted public variant)',
          category: 'Recording',
        },
      }
    );

    const attachment = await upload('attachments', 'notes.txt', 'agenda notes');
    const current = await rm.getRecord(id);
    await rm.updateRecord(
      id,
      {
        attachedFiles: [
          ...(current.attachedFiles ?? []),
          {
            id: attachment,
            path: files(attachment),
            original_name: 'notes.txt',
          },
        ],
      },
      SYSTEM_USER
    );

    const transcriptRef = await writeTranscript(id, 'Hello council.');
    const transcript = transcriptRef.split('/').pop() as string;

    // The shapes the gate relies on, as the writers really produced them.
    const row = (
      await context.civic
        .getDatabaseService()
        .getAdapter()
        .query(
          'SELECT status, metadata, attached_files FROM records WHERE id = ?',
          [id]
        )
    )[0] as { status: string; metadata: string; attached_files: string };
    expect(row.status).toBe('draft');
    const meta = JSON.parse(row.metadata);
    expect(meta.media.transcript).toBe(transcriptRef);
    expect(meta.capture.av_file).toBe(raw);
    expect(meta.capture.public_file).toBe(video);
    expect(row.attached_files).toContain(video);
    expect(row.attached_files).toContain(attachment);
    expect(row.attached_files).not.toContain(raw);

    return { id, video, transcript, attachment, raw };
  };

  const setStatus = async (token: string, id: string, status: string) => {
    const res = await request(app())
      .post(`/api/v1/records/${id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  beforeEach(async () => {
    context = await createAPITestContext({ shippedDefaults: true });
    expect(context.testDir.startsWith(os.tmpdir())).toBe(true);
    fixtures = path.join(context.testDir, 'fixtures');
    await fs.ensureDir(fixtures);

    // The broadcast-box schema extension (capture.*, media.transcript_data),
    // as on an instance with the module enabled. Spies only: no config write.
    setModuleResolver(new ModuleResolver(path.join(process.cwd(), 'modules')));
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);
    RecordSchemaBuilder.clearCache();

    adminToken = await signIn('admin', 'admin');
    clerkToken = await signIn('clerk', 'clerk');
    // What a free self-registration gets: the `public` role, which holds
    // records:view and storage:download but not records:view_unpublished.
    publicRoleToken = await signIn('citizen', 'public');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    RecordSchemaBuilder.clearCache();
    const { resetStorageServices } =
      await import('../../modules/api/src/routes/uuid-storage.js');
    resetStorageServices();
    await cleanupAPITestContext(context);
  });

  it('check 1: a draft session’s video, transcript and attachment are refused to guests and open to the clerk', async () => {
    const s = await bbSession();

    for (const id of [s.video, s.transcript, s.attachment]) {
      for (const who of GUESTS) await expectBoth(who, id, 404);
      await expectBoth('clerk', id, 200);
    }
    const partial = await get('clerk', files(s.video), 'bytes=0-9');
    expect(partial.status).toBe(206);
    expect(partial.headers['content-range']).toBe('bytes 0-9/64');
    // A guest's Range request gets no bytes either.
    expect((await get('guest', files(s.video), 'bytes=0-9')).status).toBe(404);
  });

  it('check 2: publishing the session opens all three to guests (Range too)', async () => {
    const s = await bbSession();
    await setStatus(clerkToken, s.id, 'published');

    for (const id of [s.video, s.transcript, s.attachment]) {
      for (const who of GUESTS) await expectBoth(who, id, 200);
    }
    const partial = await get('guest', files(s.video), 'bytes=0-9');
    expect(partial.status).toBe(206);

    // The decision is not cached: if the index says draft again, it closes.
    await context.civic
      .getDatabaseService()
      .updateRecord(s.id, { status: 'draft' });
    for (const id of [s.video, s.transcript, s.attachment]) {
      await expectBoth('guest', id, 404);
    }
  });

  it('"Internal only" closes a public record’s files to guests at once, and taking the mark off opens them again (2027-01-01)', async () => {
    const s = await bbSession();
    await setStatus(clerkToken, s.id, 'published');
    await expectBoth('guest', s.video, 200);
    const current = await context.civic.getRecordManager().getRecord(s.id);

    // The clerk marks the record internal only: its draft, saved.
    const marked = await request(app())
      .put(`/api/v1/records/${s.id}/draft`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({
        title: current.title,
        type: 'session',
        workflowState: 'internal_only',
      });
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    for (const id of [s.video, s.transcript, s.attachment]) {
      for (const who of GUESTS) await expectBoth(who, id, 404);
      await expectBoth('clerk', id, 200);
    }

    const unmarked = await request(app())
      .put(`/api/v1/records/${s.id}/draft`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ title: current.title, type: 'session', workflowState: 'draft' });
    expect(unmarked.status).toBe(200);
    for (const id of [s.video, s.transcript, s.attachment]) {
      await expectBoth('guest', id, 200);
    }
  });

  it('check 2b: the public STATUS LIST decides, not the word "published" (draft → archived)', async () => {
    const s = await bbSession();
    await setStatus(adminToken, s.id, 'archived');

    for (const id of [s.video, s.transcript, s.attachment]) {
      await expectBoth('guest', id, 200);
    }
  });

  it('check 3: the original recording stays refused to guests, draft and published', async () => {
    const s = await bbSession();
    for (const who of ['guest', 'badToken'] as Who[]) {
      await expectBoth(who, s.raw, 401);
    }
    await expectBoth('publicRole', s.raw, 403);

    await setStatus(clerkToken, s.id, 'published');
    for (const who of ['guest', 'badToken'] as Who[]) {
      await expectBoth(who, s.raw, 401);
    }
    await expectBoth('publicRole', s.raw, 403);
    expect((await get('guest', files(s.raw), 'bytes=0-9')).status).toBe(401);
  });

  it('an editor draft (record_drafts only) keeps its public-folder attachment and inline image closed until publish, even when the client sent status "published"', async () => {
    const attached = await upload('public', 'leaflet.txt', 'leaflet');
    const inline = await upload('public', 'map.png', 'PNGBYTES');

    const created = await request(app())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({
        title: 'Parking bylaw',
        type: 'bylaw',
        status: 'published', // a client-supplied status on the DRAFT row
        content: `# Parking\n\n![map](${inline})\n`,
        attachedFiles: [
          { id: attached, path: files(attached), original_name: 'leaflet.txt' },
        ],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.id as string;

    for (const fileId of [attached, inline]) {
      for (const who of GUESTS) await expectBoth(who, fileId, 404);
      await expectBoth('clerk', fileId, 200);
    }

    const published = await request(app())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'published' });
    expect(published.status, JSON.stringify(published.body)).toBe(201);

    for (const fileId of [attached, inline]) {
      await expectBoth('guest', fileId, 200);
    }
  });

  it('site assets keep working: unreferenced public/icons files are open; an icon used in a draft stays open; an unreferenced recording is closed', async () => {
    const asset = await upload('public', 'logo.txt', 'logo');
    const icon = await upload('icons', 'pin.png', 'PNGBYTES');
    const orphanRecording = await upload(
      'recordings',
      'orphan.mp4',
      'O'.repeat(64)
    );
    await expectBoth('guest', asset, 200);
    await expectBoth('guest', icon, 200);
    await expectBoth('guest', orphanRecording, 401);

    await context.civic.getDatabaseService().createRecord({
      id: 'draft-using-icon',
      title: 'Draft using an icon',
      type: 'bylaw',
      status: 'draft',
      content: `![pin](${icon})`,
      author: 'clerk',
    });
    await expectBoth('guest', icon, 200);
  });

  it('existing instance: an old storage.yml with recordings/transcripts/sessions public still refuses a draft’s files', async () => {
    const configManager = context.civic.getService(
      'storageConfigManager'
    ) as any;
    const ymlPath = configManager.configPath as string;
    expect(ymlPath.startsWith(os.tmpdir())).toBe(true);
    const yaml = (await import('yaml')).default;
    // This instance runs on the code defaults (no storage.yml); write one the
    // way `civic init` did before S4: the shipped file, three folders public.
    const current: any = (await fs.pathExists(ymlPath))
      ? yaml.parse(await fs.readFile(ymlPath, 'utf8'))
      : configManager.getDefaultConfig();
    current.folders = {
      ...(current.folders ?? {}),
      recordings: {
        path: 'recordings',
        access: 'public',
        allowed_types: ['mp4'],
        max_size: '4096MB',
      },
      transcripts: {
        path: 'transcripts',
        access: 'public',
        allowed_types: ['vtt', 'txt'],
        max_size: '25MB',
      },
      sessions: {
        path: 'sessions',
        access: 'public',
        allowed_types: ['mp4', 'pdf', 'md'],
        max_size: '100MB',
      },
    };
    await fs.ensureDir(path.dirname(ymlPath));
    await fs.writeFile(ymlPath, yaml.stringify(current));
    expect((await configManager.loadConfig()).folders.recordings.access).toBe(
      'public'
    );

    const s = await bbSession();
    for (const id of [s.video, s.transcript]) {
      for (const who of GUESTS) await expectBoth(who, id, 404);
      await expectBoth('clerk', id, 200);
    }
    // A recording no record references (an upload before its link, a
    // superseded transcript, an orphan) is not served to guests either.
    const orphan = await upload('recordings', 'orphan.mp4', 'O'.repeat(64));
    await expectBoth('guest', orphan, 401);

    await setStatus(clerkToken, s.id, 'published');
    for (const id of [s.video, s.transcript]) {
      await expectBoth('guest', id, 200);
    }
  });

  it('capture.* opens nothing: capture.public_file alone is not a reference; capture.av_file never opens a private file', async () => {
    const video = await upload(
      'recordings',
      'only-capture.mp4',
      'C'.repeat(64)
    );
    const raw = await upload('recordings_raw', 'only-raw.mp4', 'R'.repeat(64));
    await context.civic.getDatabaseService().createRecord({
      id: 'published-with-capture-only',
      title: 'Published session, capture only',
      type: 'session',
      status: 'published',
      content: 'body',
      metadata: JSON.stringify({
        capture: { public_file: video, av_file: raw },
      }),
      author: 'system',
    });
    await expectBoth('guest', video, 401);
    await expectBoth('guest', raw, 401);
  });

  it('a malformed metadata row does not break the gate', async () => {
    const asset = await upload('public', 'notice.txt', 'notice');
    await context.civic.getDatabaseService().createRecord({
      id: 'broken-metadata',
      title: 'Broken metadata',
      type: 'bylaw',
      status: 'published',
      content: 'body',
      metadata: '{not json',
      author: 'system',
    });
    await expectBoth('guest', asset, 200);

    const s = await bbSession();
    await expectBoth('guest', s.transcript, 404);
  });

  it('a draft session’s git history (diff routes) is not readable without records:view_unpublished', async () => {
    const s = await bbSession();
    const routes = [
      `/api/v1/diff/${s.id}/versions`,
      `/api/v1/diff/${s.id}/history`,
      `/api/v1/diff/${s.id}/commits`,
    ];
    for (const url of routes) {
      const asCitizen = await request(app())
        .get(url)
        .set('Authorization', `Bearer ${publicRoleToken}`);
      expect(asCitizen.status, url).toBe(404);
      expect(JSON.stringify(asCitizen.body)).not.toContain(s.raw);
      const asClerk = await request(app())
        .get(url)
        .set('Authorization', `Bearer ${clerkToken}`);
      expect(asClerk.status, url).toBe(200);
    }

    // The compare route itself: the frontmatter diff carries capture.av_file.
    const commits = await request(app())
      .get(`/api/v1/diff/${s.id}/commits`)
      .set('Authorization', `Bearer ${clerkToken}`);
    const list = JSON.stringify(commits.body).match(/\b[0-9a-f]{40}\b/g) ?? [];
    expect(list.length, JSON.stringify(commits.body)).toBeGreaterThanOrEqual(2);
    const first = list[list.length - 1];
    const compare = `/api/v1/diff/${s.id}?commit1=${first}&commit2=HEAD`;
    const compareCitizen = await request(app())
      .get(compare)
      .set('Authorization', `Bearer ${publicRoleToken}`);
    expect(compareCitizen.status, compare).toBe(404);
    expect(JSON.stringify(compareCitizen.body)).not.toContain(s.raw);
    const compareClerk = await request(app())
      .get(compare)
      .set('Authorization', `Bearer ${clerkToken}`);
    expect(compareClerk.status, JSON.stringify(compareClerk.body)).toBe(200);

    await setStatus(clerkToken, s.id, 'published');
    const after = await request(app())
      .get(routes[0])
      .set('Authorization', `Bearer ${publicRoleToken}`);
    expect(after.status).toBe(200);
  });

  it('files no record references yet, in record folders, are refused to signed-in accounts without records:view_unpublished', async () => {
    const s = await bbSession();
    // A second write-back supersedes the first transcript: the first is now
    // referenced by nothing, but it still holds the draft session's text.
    const secondRef = await writeTranscript(s.id, 'SECRET second run');
    const current = secondRef.split('/').pop() as string;
    expect(current).not.toBe(s.transcript);
    const superseded = s.transcript;

    const orphans = {
      recordings: await upload('recordings', 'pending.mp4', 'P'.repeat(64)),
      attachments: await upload('attachments', 'loose.txt', 'loose'),
      sessions: await upload('sessions', 'agenda.md', '# agenda'),
    };

    for (const id of [superseded, ...Object.values(orphans)]) {
      await expectBoth('publicRole', id, 404);
      await expectBoth('guest', id, 401);
      await expectBoth('clerk', id, 200);
    }
    await expectBoth('publicRole', current, 404);
  });

  it('record folders cannot be listed without records:view_unpublished (the listing names every draft session’s files)', async () => {
    await bbSession();
    for (const folder of [
      'recordings',
      'transcripts',
      'sessions',
      'attachments',
    ]) {
      const url = `/api/v1/storage/folders/${folder}/files`;
      const asCitizen = await request(app())
        .get(url)
        .set('Authorization', `Bearer ${publicRoleToken}`);
      expect(asCitizen.status, `public role lists ${folder}`).toBe(403);
      expect((await request(app()).get(url)).status).toBe(401);
      const asClerk = await request(app())
        .get(url)
        .set('Authorization', `Bearer ${clerkToken}`);
      expect(asClerk.status, `clerk lists ${folder}`).toBe(200);
    }
    // Ordinary folders keep the storage:download grant.
    const publicFolder = await request(app())
      .get('/api/v1/storage/folders/public/files')
      .set('Authorization', `Bearer ${publicRoleToken}`);
    expect(publicFolder.status).toBe(200);
  });

  it('a failing records lookup fails closed: 503 where the folder would serve, the folder’s own refusal otherwise', async () => {
    const asset = await upload('public', 'notice.txt', 'notice');
    const attachment = await upload('attachments', 'memo.txt', 'memo');
    const db = context.civic.getDatabaseService();
    vi.spyOn(db, 'fileRecordVisibility').mockRejectedValue(
      new Error('index down')
    );
    await expectBoth('guest', asset, 503);
    await expectBoth('guest', attachment, 401);
    await expectBoth('publicRole', attachment, 503);
    // Reviewers do not need the lookup.
    await expectBoth('clerk', attachment, 200);
  });
});
