import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
} from '../fixtures/test-setup';

// Every case seeds drafts, and publishing is a real Git commit.
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

await setupGlobalTestEnvironment();

/**
 * Bug 1 (2026-12-28, data loss): the same draft open in tabs A and B; B saves;
 * A, never reloaded, autosaves from its old copy — and B's line was gone, with
 * no warning anywhere. PUT /draft wrote unconditionally.
 *
 * A save may now say which version of the draft it is based on (`baseVersion`)
 * and which editor made it (`editSession`). Such a save is applied only if the
 * draft is still at that version, or if that same editor wrote it last;
 * otherwise 409 DRAFT_CONFLICT and nothing is written. A save that says
 * nothing is applied as before.
 */
describe('PUT /api/v1/records/:id/draft — version check (bug 1)', () => {
  let context: any;
  let app: any;
  let token: string;

  beforeEach(async () => {
    context = await createAPITestContext();
    app = context.api.getApp();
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

  const put = (id: string, body: Record<string, unknown>) =>
    request(app)
      .put(`/api/v1/records/${id}/draft`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
  const load = (id: string) =>
    request(app)
      .get(`/api/v1/records/${id}?edit=true`)
      .set('Authorization', `Bearer ${token}`);
  const draftRow = (id: string) =>
    context.civic.getDatabaseService().getDraft(id);

  /** A draft both tabs have open; returns the version they loaded. */
  const openSharedDraft = async (id: string, extra = {}) => {
    const created = await put(id, {
      title: 'Shared draft',
      type: 'policy',
      markdownBody: '# Shared\n\nfirst line',
      ...extra,
    });
    expect(created.status).toBe(200);
    const loaded = await load(id);
    expect(loaded.status).toBe(200);
    expect(loaded.body.data.isDraft).toBe(true);
    return loaded.body.data.draftVersion as number;
  };

  /** A record that is published and has no draft (the editor's base is 0). */
  const publishedWithoutDraft = async () => {
    const created = await request(app)
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'policy', title: 'Published', content: '# Published' });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    const published = await request(app)
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'published' });
    expect([200, 201]).toContain(published.status);
    return id;
  };

  it('the reported steps: a stale tab is refused and the other tab’s saved line survives', async () => {
    const v = await openSharedDraft('bug1-steps');

    // Tab B adds a line and autosaves.
    const b = await put('bug1-steps', {
      markdownBody: '# Shared\n\nfirst line\nline from B',
      baseVersion: v,
      editSession: 'tab-B',
    });
    expect(b.status).toBe(200);

    // Tab A, never reloaded, adds its own line to its old copy and autosaves.
    const a = await put('bug1-steps', {
      markdownBody: '# Shared\n\nfirst line\nline from A',
      baseVersion: v,
      editSession: 'tab-A',
    });

    // Reload B.
    const reloaded = await load('bug1-steps');
    expect({
      tabA: a.status,
      code: a.body.error?.code,
      bLineSurvives: reloaded.body.data.markdownBody.includes('line from B'),
      aLineStored: reloaded.body.data.markdownBody.includes('line from A'),
    }).toEqual({
      tabA: 409,
      code: 'DRAFT_CONFLICT',
      bLineSurvives: true,
      aLineStored: false,
    });
    expect(a.body).toMatchObject({
      success: false,
      error: {
        code: 'DRAFT_CONFLICT',
        message: "Draft 'bug1-steps' has a newer saved version",
        details: { currentVersion: v + 1 },
        correlationId: expect.stringMatching(/^err_/),
      },
    });
    expect(b.body.data.draftVersion).toBe(v + 1);
    expect(reloaded.body.data.draftVersion).toBe(v + 1);
  });

  it('exposes the version: GET ?edit=true and every save answer carry draftVersion, never the session', async () => {
    const v = await openSharedDraft('exposed');
    expect(Number.isSafeInteger(v)).toBe(true);

    const saved = await put('exposed', {
      markdownBody: 'x',
      baseVersion: v,
      editSession: 'secret-session-id',
    });
    expect(saved.body.data.draftVersion).toBe(v + 1);

    const created = await request(app)
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'policy', title: 'New one', content: '# New' });
    expect(created.status).toBe(201);
    expect(Number.isSafeInteger(created.body.data.draftVersion)).toBe(true);

    const reloaded = await load('exposed');
    for (const res of [saved, created, reloaded]) {
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('last_edit_session');
      expect(text).not.toContain('secret-session-id');
    }
  });

  it('a published record without a draft has no draftVersion (the editor’s base is 0)', async () => {
    const id = await publishedWithoutDraft();
    const loaded = await load(id);
    expect(loaded.status).toBe(200);
    expect(loaded.body.data.isDraft).toBe(false);
    expect(loaded.body.data).not.toHaveProperty('draftVersion');
  });

  it('a save based on the current version is written and advances the version by one', async () => {
    const v = await openSharedDraft('current');
    const res = await put('current', {
      markdownBody: '# Shared\n\nfirst line\nsecond line',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.draftVersion).toBe(v + 1);

    const reloaded = await load('current');
    expect(reloaded.body.data.markdownBody).toContain('second line');
    expect(reloaded.body.data.draftVersion).toBe(v + 1);
  });

  // If an answer reported the version of a re-read instead, an editor could
  // adopt a version that already includes somebody else's write, and its next
  // save would overwrite that write without a conflict.
  it('the answer carries the version THIS save produced, even if someone writes right after it', async () => {
    const v = await openSharedDraft('own-version');
    const db = context.civic.getDatabaseService();
    const save = db.saveDraft.bind(db);
    vi.spyOn(db, 'saveDraft').mockImplementationOnce(
      async (...args: Parameters<typeof save>) => {
        const produced = await save(...args);
        await db.updateDraft('own-version', { markdown_body: 'foreign write' });
        return produced;
      }
    );

    const res = await put('own-version', {
      markdownBody: 'mine',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.draftVersion).toBe(v + 1);

    // So the editor's next save is refused instead of overwriting that write.
    const next = await put('own-version', {
      markdownBody: 'mine, again',
      baseVersion: res.body.data.draftVersion,
      editSession: 'tab-A',
    });
    expect(next.status).toBe(409);
    expect((await load('own-version')).body.data.markdownBody).toBe(
      'foreign write'
    );
  });

  it('a creating save also answers with the version it inserted, not a later one', async () => {
    const id = await publishedWithoutDraft();
    const db = context.civic.getDatabaseService();
    const create = db.createDraft.bind(db);
    vi.spyOn(db, 'createDraft').mockImplementationOnce(
      async (...args: Parameters<typeof create>) => {
        await create(...args);
        await db.updateDraft(id, { markdown_body: 'foreign write' });
      }
    );

    const res = await put(id, {
      title: 'Published',
      type: 'policy',
      markdownBody: 'mine',
      baseVersion: 0,
      editSession: 'tab-A',
    });
    expect(res.status).toBe(200);
    const row = await draftRow(id);
    expect(res.body.data.draftVersion).toBe(row.version - 1);
  });

  it('a client that sends no version is accepted as before, and still advances the version', async () => {
    const v = await openSharedDraft('unversioned');
    await put('unversioned', {
      markdownBody: 'from a versioned editor',
      baseVersion: v,
      editSession: 'tab-B',
    });

    // CLI, scripts, a tab still on the old bundle: no version, no session.
    const res = await put('unversioned', { markdownBody: 'from a script' });
    expect(res.status).toBe(200);
    expect(res.body.data.draftVersion).toBe(v + 2);
    const reloaded = await load('unversioned');
    expect(reloaded.body.data.markdownBody).toBe('from a script');

    // ...and the versioned editor is told on its next save instead of
    // overwriting in turn.
    const next = await put('unversioned', {
      markdownBody: 'tab B again',
      baseVersion: v + 1,
      editSession: 'tab-B',
    });
    expect(next.status).toBe(409);
    expect(next.body.error.details.currentVersion).toBe(v + 2);
  });

  it('a retry whose first attempt was applied but whose reply was lost is accepted', async () => {
    const v = await openSharedDraft('lost-reply');
    const first = await put('lost-reply', {
      markdownBody: 'attempt 1',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(first.status).toBe(200);

    // The editor never got that answer: same base, same session, newer text.
    const retry = await put('lost-reply', {
      markdownBody: 'attempt 2',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(retry.status).toBe(200);
    expect(retry.body.data.draftVersion).toBe(v + 2);
    expect((await load('lost-reply')).body.data.markdownBody).toBe('attempt 2');

    // The same request from any other editor is a conflict.
    const other = await put('lost-reply', {
      markdownBody: 'other tab',
      baseVersion: v,
      editSession: 'tab-B',
    });
    expect(other.status).toBe(409);
    expect(other.body.error.details.currentVersion).toBe(v + 2);
  });

  it('a retry after someone else saved in between is refused, and their text stays', async () => {
    const v = await openSharedDraft('retry-after-foreign');
    await put('retry-after-foreign', {
      markdownBody: 'A, reply lost',
      baseVersion: v,
      editSession: 'tab-A',
    });
    const b = await put('retry-after-foreign', {
      markdownBody: 'B saved after A',
      baseVersion: v + 1,
      editSession: 'tab-B',
    });
    expect(b.status).toBe(200);

    const retry = await put('retry-after-foreign', {
      markdownBody: 'A retries',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(retry.status).toBe(409);
    expect(retry.body.error.details.currentVersion).toBe(v + 2);
    expect((await load('retry-after-foreign')).body.data.markdownBody).toBe(
      'B saved after A'
    );
  });

  it('a published record without a draft: base 0 creates the draft once, for one editor', async () => {
    const id = await publishedWithoutDraft();
    const body = { title: 'Published', type: 'policy', markdownBody: 'edit' };

    const first = await put(id, { ...body, baseVersion: 0, editSession: 'A' });
    expect(first.status).toBe(200);
    const created = first.body.data.draftVersion;
    expect(Number.isSafeInteger(created)).toBe(true);
    const loaded = await load(id);
    expect(loaded.body.data.isDraft).toBe(true);
    expect(loaded.body.data.draftVersion).toBe(created);

    // Another tab that also opened the published record (base 0).
    const other = await put(id, { ...body, baseVersion: 0, editSession: 'B' });
    expect(other.status).toBe(409);
    expect(other.body.error.details.currentVersion).toBe(created);

    // The creating editor's retry (its reply was lost) is accepted.
    const retry = await put(id, { ...body, baseVersion: 0, editSession: 'A' });
    expect(retry.status).toBe(200);
    expect(retry.body.data.draftVersion).toBe(created + 1);
  });

  describe('two first saves that both decide to create the draft', () => {
    /** Hold every INSERT until two saves have reached it, so they really race. */
    const raceTheCreates = () => {
      const db = context.civic.getDatabaseService();
      const original = db.createDraft.bind(db);
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
        setTimeout(resolve, 5000); // never hang the test
      });
      vi.spyOn(db, 'createDraft').mockImplementation(async (data: unknown) => {
        arrived += 1;
        if (arrived >= 2) release();
        await gate;
        return original(data);
      });
      return () => arrived;
    };

    it('from the same editor (double-click on Save): both are accepted', async () => {
      const id = await publishedWithoutDraft();
      const arrived = raceTheCreates();
      const body = { title: 'Published', type: 'policy', markdownBody: 'x' };

      const results = await Promise.all([
        put(id, { ...body, baseVersion: 0, editSession: 'A' }),
        put(id, {
          ...body,
          markdownBody: 'y',
          baseVersion: 0,
          editSession: 'A',
        }),
      ]);

      expect(arrived()).toBe(2);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
    });

    it('from two editors: exactly one is accepted, the other gets the conflict', async () => {
      const id = await publishedWithoutDraft();
      const arrived = raceTheCreates();
      const body = { title: 'Published', type: 'policy', markdownBody: 'x' };

      const results = await Promise.all([
        put(id, { ...body, baseVersion: 0, editSession: 'A' }),
        put(id, {
          ...body,
          markdownBody: 'y',
          baseVersion: 0,
          editSession: 'B',
        }),
      ]);

      expect(arrived()).toBe(2);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(loser.body.error.code).toBe('DRAFT_CONFLICT');
    });
  });

  it('a draft deleted in another tab is not silently re-created by a stale save', async () => {
    const v = await openSharedDraft('deleted-elsewhere');
    const del = await request(app)
      .delete('/api/v1/records/deleted-elsewhere/draft')
      .set('Authorization', `Bearer ${token}`);
    expect(del.status).toBe(200);

    const late = await put('deleted-elsewhere', {
      title: 'Shared draft',
      type: 'policy',
      markdownBody: 'late autosave',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject({
      code: 'DRAFT_CONFLICT',
      message: "Draft 'deleted-elsewhere' no longer exists",
      details: { currentVersion: null },
    });
    expect(await draftRow('deleted-elsewhere')).toBeNull();
  });

  it('a draft published in another tab is not silently re-created by a stale save', async () => {
    const v = await openSharedDraft('published-elsewhere');
    const pub = await request(app)
      .post('/api/v1/records/published-elsewhere/publish')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'published' });
    expect([200, 201]).toContain(pub.status);

    const late = await put('published-elsewhere', {
      title: 'Shared draft',
      type: 'policy',
      markdownBody: 'late autosave',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(late.status).toBe(409);
    expect(late.body.error.details).toEqual({ currentVersion: null });
    expect(await draftRow('published-elsewhere')).toBeNull();
    expect((await load('published-elsewhere')).body.data.isDraft).toBe(false);
  });

  describe('S8: a copy of the published record that is out of date', () => {
    // The reported steps: the clerk opens a published record (no draft, base
    // 0) while the admin holds the lock. The admin saves, publishes and
    // leaves, so there is no draft again. The clerk's page, never reloaded,
    // saves with base 0 — and used to create a draft from the OLD text, which
    // a publish then put over the admin's changes without a word.
    const clerkOpens = async (id: string) => {
      const loaded = await load(id);
      expect(loaded.body.data.isDraft).toBe(false);
      return loaded.body.data.updated_at as string;
    };
    const adminEditsAndPublishes = async (id: string) => {
      const saved = await put(id, {
        title: 'Published',
        type: 'policy',
        markdownBody: "# Published\n\nthe admin's change",
      });
      expect(saved.status).toBe(200);
      const pub = await request(app)
        .post(`/api/v1/records/${id}/publish`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'published' });
      expect([200, 201]).toContain(pub.status);
      expect(await draftRow(id)).toBeNull();
    };

    it('a stale first save is refused and the published change survives', async () => {
      const id = await publishedWithoutDraft();
      const basePublishedAt = await clerkOpens(id);
      await adminEditsAndPublishes(id);

      const stale = await put(id, {
        title: 'Published',
        type: 'policy',
        markdownBody: '# Published\n\nthe old text',
        baseVersion: 0,
        editSession: 'clerk-tab',
        basePublishedAt,
      });
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe('DRAFT_CONFLICT');
      expect(stale.body.error.details).toEqual({ currentVersion: null });
      expect(await draftRow(id)).toBeNull();
      expect((await load(id)).body.data.markdownBody).toContain(
        "the admin's change"
      );
    });

    it('a first save from an up-to-date copy creates the draft as before', async () => {
      const id = await publishedWithoutDraft();
      const basePublishedAt = await clerkOpens(id);
      const ok = await put(id, {
        title: 'Published',
        type: 'policy',
        markdownBody: '# Published\n\nmy edit',
        baseVersion: 0,
        editSession: 'clerk-tab',
        basePublishedAt,
      });
      expect(ok.status).toBe(200);
      expect((await draftRow(id))?.markdown_body).toContain('my edit');
    });

    it("a client that does not send basePublishedAt keeps today's behaviour", async () => {
      const id = await publishedWithoutDraft();
      await clerkOpens(id);
      await adminEditsAndPublishes(id);
      const legacy = await put(id, {
        title: 'Published',
        type: 'policy',
        markdownBody: 'legacy save',
        baseVersion: 0,
        editSession: 'old-ui',
      });
      expect(legacy.status).toBe(200);
    });

    it('refuses a malformed basePublishedAt with 400 and writes nothing', async () => {
      const id = await publishedWithoutDraft();
      const bad = await put(id, {
        title: 'Published',
        type: 'policy',
        markdownBody: 'x',
        baseVersion: 0,
        basePublishedAt: 12,
      });
      expect(bad.status).toBe(400);
      expect(await draftRow(id)).toBeNull();
    });
  });

  it('two saves on the same base racing over HTTP: exactly one wins', async () => {
    const v = await openSharedDraft('http-race');
    const results = await Promise.all([
      put('http-race', {
        markdownBody: 'one',
        baseVersion: v,
        editSession: 'r1',
      }),
      put('http-race', {
        markdownBody: 'two',
        baseVersion: v,
        editSession: 'r2',
      }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!;
    expect(winner.body.data.draftVersion).toBe(v + 1);
  });

  it('a stale save is reported as a conflict before its outdated status is judged', async () => {
    const v = await openSharedDraft('stale-status', { status: 'draft' });
    const moved = await put('stale-status', {
      status: 'proposed',
      baseVersion: v,
      editSession: 'tab-B',
    });
    expect(moved.status).toBe(200);

    // From 'proposed', 'approved' is not a legal transition: without the
    // version check first, this stale save would be answered 403.
    const stale = await put('stale-status', {
      status: 'approved',
      markdownBody: 'stale copy',
      baseVersion: v,
      editSession: 'tab-A',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('DRAFT_CONFLICT');
  });

  it('refuses a malformed baseVersion or editSession with 400 and writes nothing', async () => {
    const v = await openSharedDraft('malformed');
    for (const bad of [
      { baseVersion: -1 },
      { baseVersion: 'abc' },
      { baseVersion: 1.5 },
      { baseVersion: v, editSession: '' },
      { baseVersion: v, editSession: 'x'.repeat(65) },
      { baseVersion: v, editSession: 42 },
    ]) {
      const res = await put('malformed', {
        markdownBody: 'should not land',
        ...bad,
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const reloaded = await load('malformed');
    expect(reloaded.body.data.markdownBody).toBe('# Shared\n\nfirst line');
    expect(reloaded.body.data.draftVersion).toBe(v);
  });
});
