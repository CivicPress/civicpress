import { CentralConfigManager, RoleManager } from '@civicpress/core';
import type { EnvCheck } from './env-status.js';

/**
 * What the `clerk` role must be able to do for the recording workflow: start
 * a session, land on the (draft) record it creates, switch public / in
 * camera, and stop. The shipped role defaults grant all of these, but an
 * instance whose `roles.yml` was written before the BroadcastBox permissions
 * existed keeps its older `clerk` role — the clerk there gets "not found" on
 * the page a new session opens, with nothing saying why.
 */
export const CLERK_RECORDING_PERMISSIONS = [
  'records:view_unpublished',
  'broadcast-box:devices:view',
  'broadcast-box:sessions:view',
  'broadcast-box:sessions:create',
  'broadcast-box:sessions:manage',
] as const;

export interface RoleStatus {
  role: string;
  /** False when the instance has no such role at all (a custom role set). */
  exists: boolean;
  missing: string[];
}

/**
 * Which recording permissions the instance's `clerk` role lacks. Read
 * through RoleManager, so inherited roles and the `*` wildcard count as they
 * do at request time. `dataDir` defaults to the configured instance.
 */
export async function collectClerkRecordingStatus(
  dataDir?: string
): Promise<RoleStatus> {
  const roles = new RoleManager(dataDir ?? CentralConfigManager.getDataDir());
  const exists = await roles.isValidRole('clerk');
  if (!exists) return { role: 'clerk', exists, missing: [] };

  // The role's effective permissions (its own plus inherited), read once:
  // asking permission by permission logs a line per question.
  const clerk = { id: 0, username: 'doctor-check', role: 'clerk' } as never;
  const granted = await roles.getUserPermissions(clerk);
  const missing = granted.includes('*')
    ? []
    : CLERK_RECORDING_PERMISSIONS.filter((p) => !granted.includes(p));
  return { role: 'clerk', exists, missing };
}

/** The `civic doctor` line for it; nothing when BroadcastBox is not enabled. */
export function roleChecks(
  broadcastBox: boolean,
  status: RoleStatus | null
): EnvCheck[] {
  if (!broadcastBox || !status) return [];
  if (!status.exists) {
    return [
      {
        label: 'Recording permissions',
        status: 'ok',
        detail: 'no "clerk" role here (custom roles) — not checked',
      },
    ];
  }
  if (status.missing.length === 0) {
    return [
      {
        label: 'Recording permissions',
        status: 'ok',
        detail: 'clerk can start, open and control a recording session',
      },
    ];
  }
  return [
    {
      label: 'Recording permissions',
      status: 'warn',
      detail: `clerk role lacks: ${status.missing.join(', ')}`,
      hint: 'Add these to the clerk role in data/.civic/roles.yml (the roles file predates them), then restart the API. Without them a clerk cannot open the page a new recording session lands on.',
    },
  ];
}
