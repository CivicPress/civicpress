import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

vi.mock('@civicpress/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  userCan: vi.fn(async () => true),
}));

import { WorkflowConfigManager } from '@civicpress/core';
import {
  RecordsFrontmatterAndPublish,
  type RecordsFrontmatterAndPublishDeps,
} from '../frontmatter-and-publish.js';

/**
 * S2 (2026-12-29) — the from-status publish checks against must agree with
 * GET /:id/transitions, which lists a never-published draft's moves from the
 * DRAFT's own status. On a workflow with approved -> published but no
 * draft -> published, an approved draft is offered Published; publishing used
 * to judge it from the initial status only and refuse.
 */
describe('publishDraft from-status (S2)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-from-status-'));
    mkdirSync(join(dir, '.civic'), { recursive: true });
    writeFileSync(
      join(dir, '.civic', 'workflows.yml'),
      yaml.dump({
        statuses: ['draft', 'proposed', 'approved', 'published', 'archived'],
        transitions: {
          draft: ['proposed'],
          proposed: ['approved'],
          approved: ['published'],
          published: ['archived'],
        },
        roles: {
          clerk: {
            can_transition: {
              draft: ['proposed'],
              proposed: ['approved'],
              approved: ['published'],
            },
          },
        },
      })
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function service(draftStatus: string) {
    const publishDraft = vi.fn(async () => ({
      id: 'r1',
      title: 'T',
      type: 'policy',
      status: 'published',
    }));
    const deps = {
      db: {
        getDraft: vi.fn(async () => ({
          id: 'r1',
          type: 'policy',
          status: draftStatus,
        })),
      },
      workflowManager: new WorkflowConfigManager(dir, {
        publicStatuses: () => ['published', 'archived', 'expired'],
      }),
      recordManager: { publishDraft },
      civicPress: { getIndexingService: () => null },
      getRecord: vi.fn(async () => null),
    } as unknown as RecordsFrontmatterAndPublishDeps;
    return { svc: new RecordsFrontmatterAndPublish(deps), publishDraft };
  }

  const clerk = { id: 1, username: 'c', role: 'clerk' } as never;

  it('publishes an approved draft to published (as /transitions offers)', async () => {
    const { svc, publishDraft } = service('approved');
    await svc.publishDraft('r1', clerk, 'published');
    expect(publishDraft).toHaveBeenCalledTimes(1);
  });

  it('still refuses a plain draft straight to published', async () => {
    const { svc, publishDraft } = service('draft');
    await expect(
      svc.publishDraft('r1', clerk, 'published')
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(publishDraft).not.toHaveBeenCalled();
  });

  it('does not take the draft status when it already IS the target', async () => {
    // A draft stored at `published` before the gate existed must not publish
    // at it: "no change" passes the guard unchecked.
    const { svc, publishDraft } = service('published');
    await expect(
      svc.publishDraft('r1', clerk, 'published')
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.publishDraft('r1', clerk)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(publishDraft).not.toHaveBeenCalled();
  });
});
