/**
 * FA-API-008 — status-transition rules are enforced on ALL write paths, not
 * just POST /:id/status.
 *
 * Test workflow (fixtures/test-setup.ts): global transitions
 * draft→proposed→reviewed→approved→archived, plus draft→published and
 * approved→published as in the shipped file; the `clerk` role may transition
 * draft→proposed, draft→published and any→archived, but CANNOT reach
 * 'approved'. So a clerk must not be able to fabricate an 'approved' record
 * via create, PUT, or publish. 'published' is gated like every public status
 * (S2, 2026-12-29): it is reachable here because the graph and the role grant
 * it — see legacy-workflow-publish.test.ts for a workflow that does not.
 */

import request from 'supertest';
import {
  createAPITestContext,
  APITestContext,
  cleanupAPITestContext,
} from '../fixtures/test-setup';

describe('FA-API-008: status-transition authz on write paths', () => {
  let context: APITestContext;
  let adminToken: string;
  let clerkToken: string;

  beforeAll(async () => {
    context = await createAPITestContext();
    const admin = await request(context.api.getApp())
      .post('/api/v1/auth/simulated')
      .send({ username: 'admin', role: 'admin' });
    adminToken = admin.body.data.session.token;
    const clerk = await request(context.api.getApp())
      .post('/api/v1/auth/simulated')
      .send({ username: 'clerk', role: 'clerk' });
    clerkToken = clerk.body.data.session.token;
  });

  afterAll(async () => {
    await cleanupAPITestContext(context);
  });

  async function createDraft(token: string, title: string) {
    const res = await request(context.api.getApp())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'policy', title, content: '# Body' });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  }

  it('clerk cannot PUBLISH straight to approved (skips the review chain)', async () => {
    const id = await createDraft(clerkToken, 'Clerk Fabricated Approval');
    const res = await request(context.api.getApp())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'approved' });
    expect(res.status).toBe(403);
  });

  // Re-audit bypass: set the controlled status at draft-CREATE time (createDraft
  // stored it verbatim), then publish with an empty body so the publish
  // target-status guard was skipped → a published 'approved' record.
  it('clerk cannot CREATE a draft directly at approved (draft-then-publish bypass)', async () => {
    const res = await request(context.api.getApp())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({
        type: 'policy',
        title: 'Sneaky Approval',
        content: '# Body',
        status: 'approved',
      });
    expect(res.status).toBe(403);
  });

  it('clerk cannot UPDATE a draft to approved', async () => {
    const id = await createDraft(clerkToken, 'Clerk Draft To Approve');
    const put = await request(context.api.getApp())
      .put(`/api/v1/records/${id}/draft`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'approved' });
    expect(put.status).toBe(403);
  });

  it('clerk cannot PUT an existing record to approved', async () => {
    // Admin creates + publishes a record (draft → published) first.
    const id = await createDraft(adminToken, 'Real Policy');
    const pub = await request(context.api.getApp())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'published' });
    expect([200, 201]).toContain(pub.status);

    const res = await request(context.api.getApp())
      .put(`/api/v1/records/${id}`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'approved' });
    expect(res.status).toBe(403);
  });

  it('a publish to published the workflow grants is NOT blocked', async () => {
    const id = await createDraft(adminToken, 'Normal Publish');
    const res = await request(context.api.getApp())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'published' });
    expect([200, 201]).toContain(res.status);
  });

  it('a plain publish with no target status is unaffected', async () => {
    const id = await createDraft(adminToken, 'Publish No Status');
    const res = await request(context.api.getApp())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect([200, 201]).toContain(res.status);
  });
});
