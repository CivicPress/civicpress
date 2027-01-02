/**
 * "Internal only" takes a record out of public view at once (maintainer
 * decision 2027-01-01): a published record marked internal only answers the
 * public exactly as a draft does (404, left out of lists, summary, search and
 * history), while staff still see it and can take the mark off.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createAPITestContext,
  cleanupAPITestContext,
  setupGlobalTestEnvironment,
} from '../fixtures/test-setup';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

await setupGlobalTestEnvironment();

describe('"Internal only" is not public', () => {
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

  beforeEach(async () => {
    context = await createAPITestContext();
    clerkToken = await signIn('clerk', 'clerk');
    // A free self-registration: records:view, not records:view_unpublished.
    publicRoleToken = await signIn('citizen', 'public');
  });

  afterEach(async () => {
    await cleanupAPITestContext(context);
  });

  const publishedPolicy = async (title: string) => {
    const created = await request(app())
      .post('/api/v1/records')
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ type: 'policy', title, content: `# ${title}\n\nPublic text.` });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    const published = await request(app())
      .post(`/api/v1/records/${id}/publish`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ status: 'published' });
    expect(published.status, JSON.stringify(published.body)).toBe(201);
    return id;
  };

  const saveDraftState = async (id: string, workflowState: string) => {
    const res = await request(app())
      .put(`/api/v1/records/${id}/draft`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ title: 'Staff rota', type: 'policy', workflowState });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  type Who = 'guest' | 'publicRole' | 'clerk';
  const get = (who: Who, url: string) => {
    const r = request(app()).get(url);
    if (who === 'publicRole')
      r.set('Authorization', `Bearer ${publicRoleToken}`);
    if (who === 'clerk') r.set('Authorization', `Bearer ${clerkToken}`);
    return r;
  };
  const listedIds = async (who: Who) =>
    (
      (await get(who, '/api/v1/records?limit=100')).body.data.records as any[]
    ).map((r) => r.id);

  it('marking a published record internal only (its draft, saved) hides it from the public at once', async () => {
    const id = await publishedPolicy('Staff rota');
    const other = await publishedPolicy('Parking bylaw');
    for (const who of ['guest', 'publicRole'] as Who[]) {
      expect((await get(who, `/api/v1/records/${id}`)).status).toBe(200);
    }
    const summaryBefore = (await get('guest', '/api/v1/records/summary')).body
      .data.total;

    await saveDraftState(id, 'internal_only');

    for (const who of ['guest', 'publicRole'] as Who[]) {
      expect((await get(who, `/api/v1/records/${id}`)).status, who).toBe(404);
      expect(
        (await get(who, `/api/v1/records/${id}/frontmatter`)).status,
        who
      ).toBe(404);
      // History needs a login (401 for a guest); without
      // records:view_unpublished it is the draft's 404.
      expect((await get(who, `/api/v1/diff/${id}/history`)).status, who).toBe(
        who === 'guest' ? 401 : 404
      );
      const listed = await listedIds(who);
      expect(listed).not.toContain(id);
      expect(listed).toContain(other);
    }
    expect(
      (await get('guest', '/api/v1/records/summary')).body.data.total
    ).toBe(summaryBefore - 1);
    const search = await get('guest', '/api/v1/search?q=Staff');
    expect(JSON.stringify(search.body)).not.toContain(id);

    // Staff still find it, read it, and see the mark.
    expect(await listedIds('clerk')).toContain(id);
    const staffRead = await get('clerk', `/api/v1/records/${id}`);
    expect(staffRead.status).toBe(200);
    const edit = await get('clerk', `/api/v1/records/${id}?edit=true`);
    expect(edit.body.data.workflowState).toBe('internal_only');
  });

  it('taking the mark off makes it public again', async () => {
    const id = await publishedPolicy('Staff rota');
    await saveDraftState(id, 'internal_only');
    expect((await get('guest', `/api/v1/records/${id}`)).status).toBe(404);

    await saveDraftState(id, 'draft');
    expect((await get('guest', `/api/v1/records/${id}`)).status).toBe(200);
    expect(await listedIds('guest')).toContain(id);
  });

  // The mark lives in the database, where the public gate reads it, AND in
  // the published file as `internal_only: true`: a database rebuilt from the
  // files must not put a hidden record back in public view.
  const recordFile = async (id: string) => {
    const row = await context.civic.getDatabaseService().getRecord(id);
    return join(context.civic.getDataDir(), row.path);
  };
  const rebuildFromFiles = () =>
    context.civic.getIndexingService().generateIndexes({
      syncDatabase: true,
      conflictResolution: 'file-wins',
    });

  it('the published file carries the mark, and loses it when the mark comes off', async () => {
    const id = await publishedPolicy('Staff rota');
    const file = await recordFile(id);
    expect(readFileSync(file, 'utf8')).not.toContain('internal_only');

    await saveDraftState(id, 'internal_only');
    expect(readFileSync(file, 'utf8')).toMatch(/^internal_only: true$/m);

    await saveDraftState(id, 'draft');
    expect(readFileSync(file, 'utf8')).not.toContain('internal_only');
    expect((await get('guest', `/api/v1/records/${id}`)).status).toBe(200);
  });

  it('the mark keeps the updated time and the list order; the commits say what changed and who', async () => {
    const alpha = await publishedPolicy('Alpha');
    await new Promise((r) => setTimeout(r, 1100));
    const beta = await publishedPolicy('Beta');
    const db = context.civic.getDatabaseService();
    const file = await recordFile(alpha);
    const updatedLine = (t: string) => t.match(/^updated: .*$/m)?.[0];
    const before = (await db.getRecord(alpha)).updated_at;
    const fileBefore = updatedLine(readFileSync(file, 'utf8'));
    await new Promise((r) => setTimeout(r, 1100));

    await saveDraftState(alpha, 'internal_only');
    expect(readFileSync(file, 'utf8')).toMatch(/^internal_only: true$/m);
    expect((await db.getRecord(alpha)).updated_at).toBe(before);
    expect(updatedLine(readFileSync(file, 'utf8'))).toBe(fileBefore);

    await saveDraftState(alpha, 'draft');
    expect((await db.getRecord(alpha)).updated_at).toBe(before);
    expect(updatedLine(readFileSync(file, 'utf8'))).toBe(fileBefore);

    const order = (
      (await get('guest', '/api/v1/records?sort=updated_desc&limit=100')).body
        .data.records as any[]
    ).map((r) => r.id);
    expect(order.indexOf(beta)).toBeLessThan(order.indexOf(alpha));

    const subjects = execFileSync(
      'git',
      [
        'log',
        '-2',
        '--format=%s',
        '--',
        file.slice(context.civic.getDataDir().length + 1),
      ],
      { cwd: context.civic.getDataDir(), encoding: 'utf8' }
    )
      .trim()
      .split('\n');
    expect(subjects[0]).toMatch(
      /Remove Internal only \(public again\) by clerk: /
    );
    expect(subjects[1]).toMatch(
      /Mark Internal only \(hidden from the public\) by clerk: /
    );
  });

  it('a request body cannot set the commit message or keep the date', async () => {
    const id = await publishedPolicy('Staff rota');
    const res = await request(app())
      .put(`/api/v1/records/${id}`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({
        title: 'Staff rota 2',
        commitMessage: 'FORGED',
        keepUpdatedAt: true,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const subject = execFileSync('git', ['log', '-1', '--format=%s'], {
      cwd: context.civic.getDataDir(),
      encoding: 'utf8',
    });
    expect(subject).not.toContain('FORGED');
  });

  it('a database rebuilt from the files keeps the record hidden', async () => {
    const id = await publishedPolicy('Staff rota');
    await saveDraftState(id, 'internal_only');
    const db = context.civic.getDatabaseService();
    await db.deleteRecord(id);
    expect(await db.getRecord(id)).toBeFalsy();

    await rebuildFromFiles();

    expect((await db.getRecord(id))?.workflow_state).toBe('internal_only');
    expect((await get('guest', `/api/v1/records/${id}`)).status).toBe(404);
    expect((await get('publicRole', `/api/v1/records/${id}`)).status).toBe(404);
    expect(await listedIds('guest')).not.toContain(id);
    expect((await get('clerk', `/api/v1/records/${id}`)).status).toBe(200);
  });

  it('a file without the line (older than the mark) never un-hides a record', async () => {
    const id = await publishedPolicy('Staff rota');
    await saveDraftState(id, 'internal_only');
    const file = await recordFile(id);
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(/^internal_only: true\n/m, '')
    );
    expect(readFileSync(file, 'utf8')).not.toContain('internal_only');

    await rebuildFromFiles();

    expect((await get('guest', `/api/v1/records/${id}`)).status).toBe(404);
  });

  it('PUT /records/:id with workflowState internal_only hides it too', async () => {
    const id = await publishedPolicy('Staff rota');
    const res = await request(app())
      .put(`/api/v1/records/${id}`)
      .set('Authorization', `Bearer ${clerkToken}`)
      .send({ workflowState: 'internal_only' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await get('guest', `/api/v1/records/${id}`)).status).toBe(404);
    expect((await get('publicRole', `/api/v1/records/${id}`)).status).toBe(404);
    expect((await get('clerk', `/api/v1/records/${id}`)).status).toBe(200);
  });
});
