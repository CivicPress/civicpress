/**
 * S2 (2026-12-29) — status writes and GET /:id/transitions must agree on every
 * workflow config, fail-closed.
 *
 * The write paths used to gate only transition DESTINATIONS. On the
 * workflows.yml shipped before 2026-09-30 `published` is no destination, so it
 * passed unchecked: the editor's Status field offered Published, any
 * records:edit role could set it and publish, and the review chain was
 * skipped — while /transitions (and the publish dialog) said the record could
 * not be made public. `expired` is the same hole on the shipped file.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  WorkflowConfigManager,
  DEFAULT_PUBLIC_RECORD_STATUSES,
  computePublicReachability,
  describeMissingPublicTransitions,
  type WorkflowConfig,
} from '../config/workflow-config.js';

const here = dirname(fileURLToPath(import.meta.url));
const LEGACY = readFileSync(
  join(here, '../../../tests/fixtures/legacy-workflows-2026-09.yml'),
  'utf-8'
);
const SHIPPED = readFileSync(join(here, '../defaults/workflows.yml'), 'utf-8');
const PUBLIC = ['published', 'archived', 'expired'];

describe('WorkflowConfigManager public-status gate (S2)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wf-public-gate-'));
    mkdirSync(join(dir, '.civic'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function manager(
    file: string | null,
    publicStatuses: () => string[] = () => PUBLIC
  ) {
    if (file !== null) {
      writeFileSync(join(dir, '.civic', 'workflows.yml'), file);
    }
    return new WorkflowConfigManager(dir, { publicStatuses });
  }

  describe('isGatedStatus', () => {
    it('gates every public status on the legacy file, reached or not', async () => {
      const mgr = manager(LEGACY);
      expect(await mgr.isGatedStatus('published')).toBe(true);
      expect(await mgr.isGatedStatus('expired')).toBe(true);
      expect(await mgr.isGatedStatus('archived')).toBe(true);
      expect(await mgr.isGatedStatus('proposed')).toBe(true);
      // never a destination and not public
      expect(await mgr.isGatedStatus('draft')).toBe(false);
    });

    it('fails closed when the public-status lookup throws', async () => {
      const mgr = manager(LEGACY, () => {
        throw new Error('config.yml not found');
      });
      expect(mgr.getPublicStatuses()).toEqual([
        ...DEFAULT_PUBLIC_RECORD_STATUSES,
      ]);
      expect(await mgr.isGatedStatus('published')).toBe(true);
      expect(await mgr.isGatedStatus('expired')).toBe(true);
    });

    it('the shipped public set is published, archived and expired', () => {
      expect([...DEFAULT_PUBLIC_RECORD_STATUSES].sort()).toEqual(
        [...PUBLIC].sort()
      );
    });
  });

  describe('getPublicReachability', () => {
    it('reports published unreachable on the legacy file', async () => {
      const [global] = await manager(LEGACY).getPublicReachability();
      expect(global.scope).toBe('global');
      expect(global.reachable).toEqual(['archived']);
      expect(global.unreachable).toEqual(['published', 'expired']);
      expect(describeMissingPublicTransitions([global])).toHaveLength(1);
    });

    it('reports published reachable on the shipped file (expired is not)', async () => {
      const [global] = await manager(SHIPPED).getPublicReachability();
      expect(global.reachable).toEqual(['published', 'archived']);
      expect(global.unreachable).toEqual(['expired']);
      expect(describeMissingPublicTransitions([global])).toEqual([]);
    });

    it('judges each record type that declares its own graph', () => {
      const config = yaml.load(SHIPPED) as WorkflowConfig;
      config.recordTypes = {
        minutes: { transitions: { draft: ['archived'] } },
      };
      const result = computePublicReachability(config, PUBLIC);
      expect(result.map((r) => r.scope)).toEqual(['global', 'minutes']);
      const messages = describeMissingPublicTransitions(result);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('recordTypes.minutes');
    });

    it('returns the warning only when a graph has no way into a public status', async () => {
      const legacy = manager(LEGACY);
      expect(await legacy.warnIfNoPublicTransition()).toHaveLength(1);
      expect(
        await new WorkflowConfigManager(dir, {
          publicStatuses: () => PUBLIC,
        }).warnIfNoPublicTransition()
      ).toHaveLength(1);
      writeFileSync(join(dir, '.civic', 'workflows.yml'), SHIPPED);
      expect(
        await new WorkflowConfigManager(dir, {
          publicStatuses: () => PUBLIC,
        }).warnIfNoPublicTransition()
      ).toEqual([]);
    });
  });

  describe('getRoleTransitionGaps', () => {
    it('finds no gap in the shipped or legacy file', async () => {
      expect(await manager(SHIPPED).getRoleTransitionGaps()).toEqual([]);
      const legacy = new WorkflowConfigManager(dir, {
        publicStatuses: () => PUBLIC,
      });
      writeFileSync(join(dir, '.civic', 'workflows.yml'), LEGACY);
      expect(await legacy.getRoleTransitionGaps()).toEqual([]);
    });

    it('reports a grant whose edge the graph lacks', async () => {
      const config = yaml.load(LEGACY) as WorkflowConfig;
      (config.roles.clerk.can_transition as Record<string, unknown>).draft = [
        'proposed',
        'published',
      ];
      const gaps = await manager(yaml.dump(config)).getRoleTransitionGaps();
      expect(gaps).toEqual([
        { scope: 'global', role: 'clerk', from: 'draft', to: 'published' },
      ]);
    });
  });

  describe('getAvailableTransitions role fallback', () => {
    it('a role with no grant from a status is offered nothing', async () => {
      // clerk has can_transition only for draft: it used to be shown every
      // graph transition from `proposed`, each of which the server refused.
      const mgr = manager(LEGACY);
      expect(await mgr.getAvailableTransitions('proposed', 'clerk')).toEqual(
        []
      );
    });
  });

  /**
   * The property the whole fix is for: what /transitions lists is exactly
   * what validateTransition accepts, for every role and status pair.
   */
  describe.each([
    ['legacy', LEGACY],
    ['shipped', SHIPPED],
    ['inline default', null],
  ])('listing agrees with validation (%s)', (_name, file) => {
    it('for every role x from x to', async () => {
      const mgr = manager(file);
      const config = await mgr.loadConfig();
      const statuses = await mgr.getAvailableStatuses();
      const roles = Object.keys(config.roles);
      const all = [...new Set([...statuses, ...PUBLIC])];
      const disagreements: string[] = [];
      for (const role of roles) {
        for (const from of all) {
          const listed = await mgr.getAvailableTransitions(from, role);
          for (const to of all) {
            const { valid } = await mgr.validateTransition(from, to, role);
            if (listed.includes(to) !== valid) {
              disagreements.push(`${role}: ${from} -> ${to}`);
            }
          }
        }
      }
      expect(disagreements).toEqual([]);
    });
  });

  it('logs the warning through the core logger', async () => {
    const { getLogger } = await import('../utils/logger.js');
    const spy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    try {
      await manager(LEGACY).warnIfNoPublicTransition();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain("'published'");
    } finally {
      spy.mockRestore();
    }
  });
});
