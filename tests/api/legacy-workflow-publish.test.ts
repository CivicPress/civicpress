import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import {
  createAPITestContext,
  cleanupAPITestContext,
  type APITestContext,
} from '../fixtures/test-setup';

/**
 * S2 (2026-12-29) — on the workflows.yml shipped before 2026-09-30 (no
 * `published` status, no transition into any public status but `archived`),
 * status writes and GET /:id/transitions must give the same answer.
 *
 * Measured on a live instance before the fix: the publish dialog said "You
 * cannot make this record public from its current status" (from
 * /transitions), while the Status field offered Published and the server took
 * it — any records:edit role could set Status = Published on a draft and
 * publish it, skipping the review chain. The write paths gated only
 * transition DESTINATIONS, and `published` was none. Now every public status
 * is gated, fail-closed.
 */
describe('publishing on a legacy workflows.yml', () => {
  let context: APITestContext;
  let adminToken: string;
  let clerkToken: string;

  const app = () => context.api.getApp();

  async function token(username: string, role: string) {
    const res = await request(app())
      .post('/api/v1/auth/simulated')
      .send({ username, role });
    expect(res.status).toBe(200);
    return res.body.data.session.token as string;
  }

  async function createDraft(t: string, title: string, status?: string) {
    return request(app())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${t}`)
      .send({ type: 'policy', title, content: `# ${title}`, status });
  }

  async function draftId(t: string, title: string) {
    const res = await createDraft(t, title);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id as string;
  }

  async function transitions(t: string, id: string): Promise<string[]> {
    const res = await request(app())
      .get(`/api/v1/records/${id}/transitions`)
      .set('Authorization', `Bearer ${t}`);
    expect(res.status).toBe(200);
    return res.body?.data?.transitions ?? res.body?.data ?? [];
  }

  async function putDraftStatus(t: string, id: string, status: string) {
    return request(app())
      .put(`/api/v1/records/${id}/draft`)
      .set('Authorization', `Bearer ${t}`)
      .send({ status });
  }

  async function publishAs(t: string, id: string, status: string) {
    return request(app())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${t}`)
      .send({ status });
  }

  async function anonymousStatus(id: string) {
    return (await request(app()).get(`/api/v1/records/${id}`)).status;
  }

  beforeAll(async () => {
    context = await createAPITestContext({ legacyWorkflow: true });
    adminToken = await token('legacy-admin', 'admin');
    clerkToken = await token('legacy-clerk', 'clerk');
  });

  afterAll(async () => {
    await cleanupAPITestContext(context);
  });

  it('a clerk is not offered published, and the server agrees', async () => {
    const id = await draftId(clerkToken, 'Clerk draft');
    expect(await transitions(clerkToken, id)).not.toContain('published');

    const put = await putDraftStatus(clerkToken, id, 'published');
    expect(put.status, JSON.stringify(put.body)).toBe(403);
    expect(put.body?.error?.code).toBe('INVALID_STATUS_TRANSITION');
    // The reason says the workflow has no way in, not just "not allowed".
    expect(String(put.body?.error?.message)).toContain(
      "workflows.yml has no transition into 'published'"
    );

    const pub = await publishAs(clerkToken, id, 'published');
    expect(pub.status, JSON.stringify(pub.body)).toBe(403);
    expect(await anonymousStatus(id)).toBe(404);
  });

  it('publishing in draft still works, and the record stays non-public', async () => {
    const id = await draftId(clerkToken, 'Clerk publishes in draft');
    const pub = await publishAs(clerkToken, id, 'draft');
    expect([200, 201], JSON.stringify(pub.body)).toContain(pub.status);
    expect(await anonymousStatus(id)).toBe(404);
  });

  it('an admin is refused published too', async () => {
    const id = await draftId(adminToken, 'Admin draft');
    expect(await transitions(adminToken, id)).not.toContain('published');
    expect((await putDraftStatus(adminToken, id, 'published')).status).toBe(
      403
    );
    expect((await publishAs(adminToken, id, 'published')).status).toBe(403);
    expect(await anonymousStatus(id)).toBe(404);
  });

  it('nobody creates a record straight at a public status, but draft is fine', async () => {
    for (const t of [adminToken, clerkToken]) {
      expect((await createDraft(t, 'Born published', 'published')).status).toBe(
        403
      );
      expect((await createDraft(t, 'Born expired', 'expired')).status).toBe(
        403
      );
      expect((await createDraft(t, 'Born a draft', 'draft')).status).toBe(201);
    }
  });

  it('an admin can still archive through PUT /records/:id', async () => {
    const id = await draftId(adminToken, 'To archive');
    const pub = await publishAs(adminToken, id, 'draft');
    expect([200, 201]).toContain(pub.status);

    const put = await request(app())
      .put(`/api/v1/records/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'archived' });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await anonymousStatus(id)).toBe(200);
  });

  it('a direct PUT /records/:id to published is refused', async () => {
    const id = await draftId(adminToken, 'Direct update');
    const pub = await publishAs(adminToken, id, 'draft');
    expect([200, 201]).toContain(pub.status);
    const put = await request(app())
      .put(`/api/v1/records/${id}`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'published' });
    expect(put.status, JSON.stringify(put.body)).toBe(403);
    expect(await anonymousStatus(id)).toBe(404);
  });

  it('listed by /transitions <=> accepted, for every role and public status', async () => {
    const disagreements: string[] = [];
    for (const [role, t] of [
      ['admin', adminToken],
      ['clerk', clerkToken],
    ] as const) {
      for (const status of ['published', 'archived', 'expired']) {
        const id = await draftId(t, `${role} -> ${status}`);
        const listed = (await transitions(t, id)).includes(status);
        const res = await putDraftStatus(t, id, status);
        const accepted = res.status === 200;
        if (!accepted && res.status !== 403) {
          disagreements.push(`${role} -> ${status}: HTTP ${res.status}`);
        } else if (listed !== accepted) {
          disagreements.push(
            `${role} -> ${status}: listed=${listed} accepted=${accepted}`
          );
        }
      }
    }
    expect(disagreements).toEqual([]);
  });
});

/**
 * A hand-edited workflows.yml with `transitions` but no `statuses` list has no
 * initial status. The create, draft-create and first-publish guards used to
 * skip the check entirely in that case (`if (initialStatus)`), so any
 * records:edit role could create or first-publish at a public status. They
 * now judge from 'draft', as the draft-update guard already did.
 */
describe('publishing on a workflows.yml with no statuses list', () => {
  let context: APITestContext;
  let clerkToken: string;
  const app = () => context.api.getApp();

  beforeAll(async () => {
    context = await createAPITestContext({
      workflowsYml: [
        'transitions:',
        '  draft: [proposed]',
        '  proposed: [approved]',
        'roles:',
        '  clerk:',
        '    can_create: [policy]',
        '    can_edit: [policy]',
        '    can_transition:',
        '      draft: [proposed]',
        '',
      ].join('\n'),
    });
    const res = await request(app())
      .post('/api/v1/auth/simulated')
      .send({ username: 'nostatus-clerk', role: 'clerk' });
    expect(res.status).toBe(200);
    clerkToken = res.body.data.session.token as string;
  });

  afterAll(async () => {
    await cleanupAPITestContext(context);
  });

  it('a clerk cannot create a draft at a public status', async () => {
    const res = await request(app())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({
        type: 'policy',
        title: 'Born published',
        content: '# x',
        status: 'published',
      });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body?.error?.code).toBe('INVALID_STATUS_TRANSITION');
  });

  it('a clerk cannot first-publish a draft at a public status', async () => {
    const created = await request(app())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ type: 'policy', title: 'Plain draft', content: '# x' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.id as string;
    const pub = await request(app())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'published' });
    expect(pub.status, JSON.stringify(pub.body)).toBe(403);
    expect((await request(app()).get(`/api/v1/records/${id}`)).status).toBe(
      404
    );
  });
});
