import * as fs from 'fs';
import * as path from 'path';
import {
  CentralConfigManager,
  WorkflowConfigManager,
  describeMissingPublicTransitions,
  type PublicReachability,
  type RoleTransitionGap,
} from '@civicpress/core';
import type { EnvCheck } from './env-status.js';

/**
 * S2 (2026-12-29): every write into a public status is gated by the
 * transition graph, so a `workflows.yml` with no edge into one leaves records
 * that can never be made public through the editor. That is exactly the file
 * `civic init` shipped before 2026-09-30, and an instance keeps its copy.
 */
export interface WorkflowStatus {
  /** False when the instance has no workflows.yml (the built-in default governs). */
  hasFile: boolean;
  reachability: PublicReachability[];
  /** One line per graph with no way into a public status (archived aside). */
  missingPublic: string[];
  roleGaps: RoleTransitionGap[];
}

/**
 * Read the instance's workflow the way the API does, through
 * WorkflowConfigManager. `dataDir` defaults to the configured instance;
 * `publicStatuses` to its record status config (tests pass a fixed list).
 */
export async function collectWorkflowStatus(
  dataDir?: string,
  publicStatuses?: string[]
): Promise<WorkflowStatus> {
  const dir = dataDir ?? CentralConfigManager.getDataDir();
  const manager = new WorkflowConfigManager(
    dir,
    publicStatuses ? { publicStatuses: () => publicStatuses } : {}
  );
  const reachability = await manager.getPublicReachability();
  return {
    hasFile: fs.existsSync(path.join(dir, '.civic', 'workflows.yml')),
    reachability,
    missingPublic: describeMissingPublicTransitions(reachability),
    roleGaps: await manager.getRoleTransitionGaps(),
  };
}

const SHIPPED_EDGES =
  'transitions: draft -> published and approved -> published (plus published -> archived); can_transition: admin draft/approved -> published, clerk draft -> published';

/** The `civic doctor` lines for the workflow. */
export function workflowChecks(status: WorkflowStatus | null): EnvCheck[] {
  if (!status) return [];
  const checks: EnvCheck[] = [];

  if (status.missingPublic.length > 0) {
    const scopes = status.reachability
      .filter((r) => r.reachable.filter((s) => s !== 'archived').length === 0)
      .map((r) => (r.scope === 'global' ? 'the global graph' : r.scope));
    const missing = [
      ...new Set(
        status.reachability.flatMap((r) =>
          r.unreachable.filter((s) => s !== 'archived')
        )
      ),
    ];
    checks.push({
      label: 'Publishing workflow',
      status: 'warn',
      detail: `workflows.yml has no transition into ${missing.map((s) => `'${s}'`).join(', ')} (${scopes.join(', ')}): records cannot be made public`,
      hint: `Add the edges the shipped file has — ${SHIPPED_EDGES} — or, if the file was never edited, run 'civic config:reset workflows' (diff it first). Restart the API afterwards.`,
    });
  } else {
    const unreached = [
      ...new Set(
        status.reachability.flatMap((r) =>
          r.unreachable.filter((s) => s !== 'archived')
        )
      ),
    ];
    checks.push({
      label: 'Publishing workflow',
      status: 'ok',
      detail:
        (status.hasFile
          ? 'a transition leads into a public status'
          : 'no workflows.yml; the built-in default publishes') +
        (unreached.length
          ? ` (none into ${unreached.map((s) => `'${s}'`).join(', ')}, which therefore cannot be set by hand)`
          : ''),
    });
  }

  if (status.roleGaps.length > 0) {
    const shown = status.roleGaps
      .slice(0, 5)
      .map(
        (g) =>
          `${g.role}: ${g.from} -> ${g.to}${g.scope === 'global' ? '' : ` (${g.scope})`}`
      );
    if (status.roleGaps.length > 5) {
      shown.push(`+${status.roleGaps.length - 5} more`);
    }
    checks.push({
      label: 'Workflow role grants',
      status: 'warn',
      detail: `can_transition grants a move the graph lacks: ${shown.join('; ')}`,
      hint: 'A grant does nothing without the matching edge under transitions in data/.civic/workflows.yml. Add the edge, or drop the grant.',
    });
  }

  return checks;
}
