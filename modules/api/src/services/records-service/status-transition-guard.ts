import { WorkflowConfigManager } from '@civicpress/core';
import { HttpError } from '../../utils/http-error.js';

/**
 * FA-API-008 (separation of duties). Enforce that `userRole` is allowed to land
 * a record of `type` at `toStatus` by moving FROM `fromStatus`.
 *
 * Every GATED status is checked (`WorkflowConfigManager.isGatedStatus`): each
 * transition destination of any graph, and each public status whether or not
 * a transition reaches it. Fail-closed: a public status no transition leads
 * into (`published` on a pre-2026-09-30 workflows.yml, `expired` on the
 * shipped one) is refused to every role. Before 2026-12-29 only graph targets
 * were checked, so on such a config any `records:edit` role could set Status =
 * Published on a draft and publish it, skipping the review chain, while GET
 * /:id/transitions (and so the editor's dialog) said it could not.
 *
 * Shared by every write path that can set a status directly — create, update,
 * the draft create/update paths, and publish. Throws HttpError(403,
 * INVALID_STATUS_TRANSITION) on a disallowed transition.
 */
export async function assertStatusWritableByRole(
  workflowManager: WorkflowConfigManager,
  params: {
    fromStatus: string;
    toStatus: string;
    type: string;
    userRole: string;
  }
): Promise<void> {
  const { fromStatus, toStatus, type, userRole } = params;
  if (fromStatus === toStatus) return;
  if (!(await workflowManager.isGatedStatus(toStatus))) return;
  // `type` was already being passed in and then dropped, so a record type with
  // its own workflow was judged against the global graph.
  const check = await workflowManager.validateTransition(
    fromStatus,
    toStatus,
    userRole,
    type
  );
  if (!check.valid) {
    let reason =
      check.reason ||
      `Invalid status transition from '${fromStatus}' to '${toStatus}' for role '${userRole}'`;
    // Say why when the instance's workflow simply has no way in: otherwise
    // "not allowed" reads as a permission problem the user could fix.
    if (
      workflowManager.getPublicStatuses().includes(toStatus) &&
      !(await workflowManager.isTransitionTarget(toStatus, type))
    ) {
      reason += ` workflows.yml has no transition into '${toStatus}'; run 'civic doctor'.`;
    }
    throw new HttpError(403, reason, 'INVALID_STATUS_TRANSITION');
  }
}
