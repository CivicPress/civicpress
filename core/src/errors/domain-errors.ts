/**
 * Domain-Specific Errors
 *
 * Errors specific to CivicPress domains (records, templates, geography, etc.)
 * These extend the base error classes to provide domain-specific context.
 */

import {
  CivicPressError,
  ValidationError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
} from './index.js';

/**
 * Record Domain Errors
 */

export class RecordNotFoundError extends NotFoundError {
  override code = 'RECORD_NOT_FOUND';

  constructor(recordId: string) {
    super(`Record '${recordId}' not found`, recordId);
  }
}

export class RecordValidationError extends ValidationError {
  override code = 'RECORD_VALIDATION_ERROR';

  constructor(message: string, details: unknown) {
    super(message, details);
  }
}

export class RecordConflictError extends ConflictError {
  override code = 'RECORD_CONFLICT';

  constructor(message: string, recordId?: string) {
    super(message, recordId);
  }
}

/**
 * A draft save was based on an outdated copy of the draft, so nothing was
 * written (optimistic concurrency on `record_drafts.version`).
 * `currentVersion` is the draft's version at the time of the refusal, or null
 * when the draft no longer exists (published or deleted since it was loaded).
 */
export class DraftConflictError extends ConflictError {
  override code = 'DRAFT_CONFLICT';
  readonly currentVersion: number | null;

  constructor(draftId: string, currentVersion: number | null) {
    super(
      currentVersion === null
        ? `Draft '${draftId}' no longer exists`
        : `Draft '${draftId}' has a newer saved version`,
      draftId
    );
    this.currentVersion = currentVersion;
    this.context = { resourceId: draftId, details: { currentVersion } };
  }
}

/**
 * The draft is marked "Internal only" (workflow state `internal_only`): it is
 * not published. Publishing it used to clear the mark and publish anyway.
 */
export class DraftInternalOnlyError extends ConflictError {
  override code = 'DRAFT_INTERNAL_ONLY';

  constructor(draftId: string) {
    super(
      `Draft '${draftId}' is marked internal only: change its editorial state before publishing`,
      draftId
    );
  }
}

/**
 * Template Domain Errors
 */

export class TemplateNotFoundError extends NotFoundError {
  override code = 'TEMPLATE_NOT_FOUND';

  constructor(templateId: string) {
    super(`Template '${templateId}' not found`, templateId);
  }
}

export class TemplateExistsError extends ConflictError {
  override code = 'TEMPLATE_EXISTS';

  constructor(templateId: string) {
    super(`Template '${templateId}' already exists`, templateId);
  }
}

export class TemplateValidationError extends ValidationError {
  override code = 'TEMPLATE_VALIDATION_ERROR';

  constructor(message: string, details: unknown) {
    super(message, details);
  }
}

export class TemplateInvalidError extends ValidationError {
  override code = 'TEMPLATE_INVALID';

  constructor(message: string, details?: unknown) {
    super(message, details);
  }
}

export class TemplateSystemError extends ForbiddenError {
  override code = 'TEMPLATE_SYSTEM_ERROR';

  constructor(templateId: string) {
    super(
      `Template '${templateId}' is a system template and cannot be modified`,
      templateId
    );
  }
}

/**
 * Geography Domain Errors
 */

export class GeographyNotFoundError extends NotFoundError {
  override code = 'GEOGRAPHY_NOT_FOUND';

  constructor(geographyId: string) {
    super(`Geography '${geographyId}' not found`, geographyId);
  }
}

export class GeographyValidationError extends ValidationError {
  override code = 'GEOGRAPHY_VALIDATION_ERROR';

  constructor(message: string, validationResult?: unknown) {
    super(message, validationResult);
  }
}

/**
 * Authentication Domain Errors
 */

export class AuthenticationFailedError extends UnauthorizedError {
  override code = 'AUTHENTICATION_FAILED';

  constructor(message: string = 'Authentication failed', username?: string) {
    super(message);
    if (username) {
      this.context = { username };
    }
  }
}

export class AuthorizationFailedError extends ForbiddenError {
  override code = 'AUTHORIZATION_FAILED';

  constructor(
    message: string = 'Insufficient permissions',
    resource?: string,
    requiredPermission?: string
  ) {
    super(message, resource);
    if (requiredPermission) {
      this.context = {
        ...this.context,
        requiredPermission,
      };
    }
  }
}

export class SessionExpiredError extends UnauthorizedError {
  override code = 'SESSION_EXPIRED';

  constructor(message: string = 'Session has expired') {
    super(message);
  }
}

/**
 * Git Domain Errors
 */

export class GitError extends CivicPressError {
  code = 'GIT_ERROR';
  statusCode = 500;

  constructor(message: string, operation?: string, details?: unknown) {
    super(message, {
      operation,
      ...(details && typeof details === 'object' && details !== null
        ? { details }
        : {}),
    });
  }
}

export class GitConflictError extends ConflictError {
  override code = 'GIT_CONFLICT';

  constructor(message: string, filePath?: string) {
    super(message);
    if (filePath) {
      this.context = {
        ...this.context,
        filePath,
      };
    }
  }
}

/**
 * Workflow Domain Errors
 */

export class WorkflowError extends CivicPressError {
  code = 'WORKFLOW_ERROR';
  statusCode = 400;

  constructor(message: string, workflowId?: string, details?: unknown) {
    super(message, {
      ...(workflowId && { workflowId }),
      ...(details && typeof details === 'object' && details !== null
        ? { details }
        : {}),
    });
  }
}

export class WorkflowTransitionError extends ValidationError {
  override code = 'WORKFLOW_TRANSITION_ERROR';

  constructor(message: string, currentStatus?: string, targetStatus?: string) {
    super(message, {
      currentStatus,
      targetStatus,
    });
  }
}

/**
 * Module System Errors (introduced 2026-05-19, Phase 2d W1-T2)
 *
 * Raised by ModuleResolver during manifest discovery and validation.
 * See docs/specs/module-contract.md for the manifest contract.
 */

export class ModuleManifestInvalid extends ValidationError {
  override code = 'MODULE_MANIFEST_INVALID';

  constructor(
    message: string,
    manifestPath?: string,
    validationErrors?: unknown
  ) {
    super(message, {
      ...(manifestPath && { manifestPath }),
      ...(validationErrors !== undefined && validationErrors !== null
        ? { validationErrors }
        : {}),
    });
  }
}

export class ModuleDependencyCycle extends CivicPressError {
  code = 'MODULE_DEPENDENCY_CYCLE';
  statusCode = 500;

  constructor(message: string, cycle?: string[]) {
    super(message, cycle ? { cycle } : undefined);
  }
}
