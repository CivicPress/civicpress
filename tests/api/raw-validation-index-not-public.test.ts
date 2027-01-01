/**
 * The three routes that still answered for records the record route hides
 * (Mac check, 2027-01-01), the same family as the /history fix:
 * - GET /records/:id/raw checked the literal 'published', for visitors only:
 *   an "Internal only" record was served whole to everyone, a draft FILE to
 *   any signed-in account, and an archived record was refused.
 * - /validation and the /indexing reads asked only records:view, and read
 *   the files in every status: staff only now.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
} from '../fixtures/test-setup';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

await setupGlobalTestEnvironment();

const SYSTEM = { id: 0, username: 'system', role: 'admin' } as any;

describe('raw, validation and index do not show what the record route hides', () => {
  let context: any;
  let clerkToken: string;
  let publicRoleToken: string;
  const app = () => context.api.getApp();

  const signIn = async (username: string, role: string) => {
    const res = await request(app())
      .post('/api/v1/auth/simulated')
      .send({ username, role });
    expect(res.status).toBe(200);
    return res.body.data.session.token as string;
  };

  type Who = 'guest' | 'publicRole' | 'clerk';
  const get = (who: Who, url: string) => {
    const r = request(app()).get(url);
    if (who === 'publicRole')
      r.set('Authorization', `Bearer ${publicRoleToken}`);
    if (who === 'clerk') r.set('Authorization', `Bearer ${clerkToken}`);
    return r;
  };

  // Files made the way the Broadcast Box makes a session record:
  // createRecord with a status, straight to a file.
  const fileRecord = async (title: string, status: string) => {
    const rec = await context.civic.getRecordManager().createRecord(
      {
        title,
        type: 'policy',
        status,
        content: `# ${title}\n\nSECRET-${title}`,
      },
      SYSTEM
    );
    return rec.id as string;
  };

  let draftFile: string;
  let internalOnly: string;
  let archived: string;
  let published: string;

  beforeEach(async () => {
    context = await createAPITestContext();
    clerkToken = await signIn('clerk', 'clerk');
    publicRoleToken = await signIn('citizen', 'public');
    draftFile = await fileRecord('Draftfile', 'draft');
    internalOnly = await fileRecord('Internalonly', 'published');
    await context.civic
      .getDatabaseService()
      .updateRecord(internalOnly, { workflow_state: 'internal_only' });
    archived = await fileRecord('Archivedone', 'archived');
    published = await fileRecord('Publishedone', 'published');
  });

  afterEach(async () => {
    await cleanupAPITestContext(context);
  });

  it('/raw answers exactly as the record route, for visitors and public accounts', async () => {
    const cases: Array<[string, Who, number]> = [
      [draftFile, 'guest', 404],
      [draftFile, 'publicRole', 404],
      [internalOnly, 'guest', 404],
      [internalOnly, 'publicRole', 404],
      [archived, 'guest', 200],
      [archived, 'publicRole', 200],
      [published, 'guest', 200],
      [published, 'publicRole', 200],
    ];
    for (const [id, who, want] of cases) {
      const rec = await get(who, `/api/v1/records/${id}`);
      const raw = await get(who, `/api/v1/records/${id}/raw`);
      expect(rec.status, `${id} ${who} record`).toBe(want);
      expect(raw.status, `${id} ${who} raw`).toBe(want);
      if (want === 404)
        expect(JSON.stringify(raw.body)).not.toContain('SECRET');
    }
  });

  it('staff still get /raw of every one', async () => {
    for (const id of [draftFile, internalOnly, archived, published]) {
      const raw = await get('clerk', `/api/v1/records/${id}/raw`);
      expect(raw.status, id).toBe(200);
      expect(JSON.stringify(raw.body)).toContain('SECRET');
    }
  });

  it('validation is staff only', async () => {
    for (const id of [draftFile, internalOnly]) {
      const res = await get('publicRole', `/api/v1/validation/record/${id}`);
      expect(res.status, id).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('SECRET');
    }
    const bulk = await request(app())
      .post('/api/v1/validation/bulk')
      .set('Authorization', `Bearer ${publicRoleToken}`)
      .send({ recordIds: [draftFile, internalOnly] });
    expect(bulk.status).toBe(403);
    expect(JSON.stringify(bulk.body)).not.toContain('Draftfile');
    expect((await get('publicRole', '/api/v1/validation/status')).status).toBe(
      403
    );

    const staff = await get('clerk', `/api/v1/validation/record/${draftFile}`);
    expect(staff.status).toBe(200);
  });

  it('the index search, status and stats are staff only', async () => {
    await context.civic.getIndexingService().generateIndexes();
    for (const url of [
      '/api/v1/indexing/search?q=Draftfile',
      '/api/v1/indexing/search?q=Internalonly',
      '/api/v1/indexing/status',
      '/api/v1/indexing/stats',
    ]) {
      const res = await get('publicRole', url);
      expect(res.status, url).toBe(403);
      expect(JSON.stringify(res.body)).not.toMatch(/Draftfile|Internalonly/);
    }
    const staff = await get('clerk', '/api/v1/indexing/search?q=Draftfile');
    expect(staff.status).toBe(200);
    expect(JSON.stringify(staff.body)).toContain('Draftfile');
  });
});
