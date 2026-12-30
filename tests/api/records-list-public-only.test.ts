import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { CentralConfigManager } from '@civicpress/core';
import {
  createAPITestContext,
  cleanupAPITestContext,
  type APITestContext,
} from '../fixtures/test-setup';

/**
 * `GET /api/v1/records?public=true` returns the list an anonymous reader gets,
 * whoever is asking.
 *
 * The home page's "Latest Public Records" asked for `/records?limit=5`. For a
 * guest that is the public list, because the read gate narrows a caller
 * without `records:view_unpublished` to the statuses configured `public: true`.
 * A clerk or an admin holds that permission, so the very same request returned
 * every status, and drafts appeared under a heading that says "public" (browser
 * pass of 2026-12-28).
 *
 * A signed-in client had no way to ask for the public list: this route has
 * never read `status` from the query, and a list of status names kept in the
 * client would be a second copy of configuration the server owns. So the
 * request says "public only" and the server keeps deciding which statuses that
 * means.
 *
 * Rows are written straight into the table, one per status, as in
 * public-published-only.test.ts: the read path is the subject, not the writers.
 */
describe('GET /records?public=true lists public records only, whoever asks', () => {
  let context: APITestContext;
  const tokens: Record<string, string> = {};

  const STATUSES = [
    'draft',
    'pending_review',
    'approved',
    'rejected',
    'published',
    'archived',
    'expired',
    'a_custom_status_nobody_declared',
  ];

  type Listed = { id: string; status: string };

  beforeAll(async () => {
    context = await createAPITestContext();
    const db = context.api.getCivicPress().getDatabaseService();
    for (const status of STATUSES) {
      await db.createRecord({
        id: `view-${status}`,
        title: `View ${status}`,
        type: 'policy',
        status,
        content: 'body',
        metadata: '{}',
        path: `records/view-${status}.md`,
        author: 'view-test',
      });
    }

    for (const role of ['admin', 'clerk', 'public']) {
      const res = await request(context.api.getApp())
        .post('/api/v1/auth/simulated')
        .send({ username: `view-${role}`, role });
      expect(res.status).toBe(200);
      tokens[role] = res.body.data.session.token as string;
    }
  }, 60000);

  afterAll(async () => {
    await cleanupAPITestContext(context);
  });

  /** `role` undefined = no Authorization header at all. */
  function get(query: string, role?: string) {
    const req = request(context.api.getApp()).get(`/api/v1/records?${query}`);
    return role ? req.set('Authorization', `Bearer ${tokens[role]}`) : req;
  }

  function seeded(records: Listed[]): string[] {
    return records
      .filter((r) => r.id.startsWith('view-'))
      .map((r) => r.status)
      .sort();
  }

  function publicStatuses(): string[] {
    const statuses = CentralConfigManager.getPublicRecordStatuses();
    // Guard against a vacuous pass: the expectations are computed from
    // configuration, so it must not be able to mean "everything" or "nothing".
    expect(statuses).toContain('published');
    expect(statuses).not.toContain('draft');
    return statuses;
  }

  it.each([
    ['a clerk', 'clerk'],
    ['an admin', 'admin'],
  ])(
    'narrows %s, who otherwise sees drafts, to the public statuses',
    async (_who, role) => {
      const isPublic = publicStatuses();

      // The precondition that makes this test mean something: asked the old
      // way, this caller is shown unpublished records.
      const everything = await get('limit=200', role);
      expect(everything.status).toBe(200);
      expect(seeded(everything.body.data.records)).toContain('draft');

      const res = await get('limit=200&public=true', role);
      expect(res.status).toBe(200);

      const records: Listed[] = res.body.data.records;
      expect(seeded(records)).toEqual(
        STATUSES.filter((s) => isPublic.includes(s)).sort()
      );
      // ...and not only among the rows written here.
      expect(
        records.filter((r) => !isPublic.includes(r.status)).map((r) => r.id)
      ).toEqual([]);
    }
  );

  it.each([
    ['no one signed in', undefined],
    ['a self-registered account', 'public'],
    ['a clerk', 'clerk'],
    ['an admin', 'admin'],
  ])(
    'gives %s the list an anonymous reader gets — same records, same count',
    async (_who, role) => {
      const anonymous = await get('limit=200');
      expect(anonymous.status).toBe(200);
      expect(anonymous.body.data.records.length).toBeGreaterThan(0);

      const res = await get('limit=200&public=true', role);
      expect(res.status).toBe(200);

      const ids = (records: Listed[]) => records.map((r) => r.id);
      expect(ids(res.body.data.records)).toEqual(
        ids(anonymous.body.data.records)
      );
      expect(res.body.data.totalCount).toBe(anonymous.body.data.totalCount);
    }
  );

  it('applies the page size to the public list, not to a list filtered afterwards', async () => {
    // The home page asks for five. A page cut first and narrowed second would
    // come back short, or empty, whenever unpublished rows sort ahead of the
    // public ones. Sorted by title they do here — checked, not assumed:
    const isPublic = publicStatuses();
    const page = 'sort=title_asc&limit=4';
    const unfiltered = await get(page, 'clerk');
    expect(
      unfiltered.body.data.records.some(
        (r: Listed) => !isPublic.includes(r.status)
      )
    ).toBe(true);

    const anonymous = await get(page);
    const res = await get(`${page}&public=true`, 'clerk');
    expect(res.status).toBe(200);

    const records: Listed[] = res.body.data.records;
    expect(records).toHaveLength(4);
    expect(records.filter((r) => !isPublic.includes(r.status))).toEqual([]);
    expect(records.map((r) => r.id)).toEqual(
      anonymous.body.data.records.map((r: Listed) => r.id)
    );
    expect(res.body.data.totalCount).toBe(anonymous.body.data.totalCount);
  });

  it('changes nothing for a request that does not send it', async () => {
    const isPublic = publicStatuses();

    const anonymous = await get('limit=200');
    expect(anonymous.status).toBe(200);
    expect(seeded(anonymous.body.data.records)).toEqual(
      STATUSES.filter((s) => isPublic.includes(s)).sort()
    );

    const clerk = await get('limit=200', 'clerk');
    expect(clerk.status).toBe(200);
    expect(seeded(clerk.body.data.records)).toEqual([...STATUSES].sort());
  });

  it.each([
    ['false', 'public=false'],
    ['another value', 'public=1'],
    ['an empty value', 'public='],
    ['the parameter sent twice', 'public=true&public=true'],
  ])(
    'refuses %s instead of quietly listing everything',
    async (_label, query) => {
      // Ignored, any of these would hand a clerk the unfiltered list under a
      // request that reads as "public only" — or, for `false`, leave the
      // caller guessing whether it means "everything" or "the rest".
      const res = await get(`limit=200&${query}`, 'clerk');
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.data).toBeUndefined();
    }
  );
});
