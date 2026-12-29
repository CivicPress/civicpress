/**
 * FA-API-008 — getControlledStatuses returns exactly the transition-graph
 * destinations. That is NOT the set the write paths gate: `isGatedStatus` adds
 * every public status, so `published` is gated even on a graph that never
 * leads into it (S2, 2026-12-29). Before that, such a `published` passed every
 * write path unchecked.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { WorkflowConfigManager } from '../config/workflow-config.js';

describe('WorkflowConfigManager.getControlledStatuses (FA-API-008)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wf-controlled-'));
    mkdirSync(join(dir, '.civic'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeWorkflow(config: unknown) {
    writeFileSync(join(dir, '.civic', 'workflows.yml'), yaml.dump(config));
  }

  it('collects every transition destination and excludes non-target statuses', async () => {
    writeWorkflow({
      statuses: [
        'draft',
        'proposed',
        'reviewed',
        'approved',
        'archived',
        'published',
      ],
      transitions: {
        draft: ['proposed'],
        proposed: ['reviewed', 'archived'],
        reviewed: ['approved', 'archived'],
        approved: ['archived'],
        archived: [],
      },
    });
    const mgr = new WorkflowConfigManager(dir, {
      publicStatuses: () => ['published', 'archived', 'expired'],
    });
    const controlled = await mgr.getControlledStatuses();

    for (const s of ['proposed', 'reviewed', 'approved', 'archived']) {
      expect(controlled.has(s)).toBe(true);
    }
    // Neither the initial status (never a destination here) nor `published`
    // (no edge into it) is a graph destination...
    expect(controlled.has('draft')).toBe(false);
    expect(controlled.has('published')).toBe(false);
    // ...but `published` is public, so a write into it is still gated.
    expect(await mgr.isGatedStatus('published')).toBe(true);
    expect(await mgr.isGatedStatus('draft')).toBe(false);
  });

  it('handles the metadata {value: [...]} transition format', async () => {
    writeWorkflow({
      statuses: { value: ['draft', 'proposed'] },
      transitions: {
        draft: { value: ['proposed'] },
      },
    });
    const mgr = new WorkflowConfigManager(dir);
    const controlled = await mgr.getControlledStatuses();
    expect(controlled.has('proposed')).toBe(true);
    expect(controlled.has('draft')).toBe(false);
  });
});
