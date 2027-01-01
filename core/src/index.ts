// Export main CivicPress class
export { CivicPress } from './civic-core.js';
export type { CivicPressConfig } from './civic-core.js';
export { CreateRecordRequest, UpdateRecordRequest } from './civic-core.js';

// Export diagnostic tools
export * from './diagnostics/index.js';

// Export record management
export { RecordManager, RecordData } from './records/record-manager.js';
export { RecordParser } from './records/record-parser.js';
// The only sanctioned way to read or write front matter — a bare `gray-matter`
// call will execute a block tagged `---js`. See utils/frontmatter.ts.
export { parseFrontmatter, stringifyFrontmatter } from './utils/frontmatter.js';
export type { ParsedFrontmatter } from './utils/frontmatter.js';
// Keeping a caller-supplied name inside the directory it belongs to.
export {
  isSafeSegment,
  resolveChild,
  resolveInside,
} from './utils/path-containment.js';
export { RecordValidator } from './records/record-validator.js';
export { RecordSchemaBuilder } from './records/record-schema-builder.js';
export { RecordSchemaValidator } from './records/record-schema-validator.js';
export {
  buildRecordRelativePath,
  buildArchiveRelativePath,
  ensureDirectoryForRecordPath,
  findRecordFileSync,
  getRecordYear,
  listRecordFilesSync,
  parseRecordRelativePath,
} from './utils/record-paths.js';
export type { ValidationResult } from './records/record-validator.js';
// Note: ValidationError is now exported from errors/index.ts

// Export geography types and utilities
export {
  validateGeography,
  normalizeGeography,
  isEmptyGeography,
  getGeographySummary,
  GEOGRAPHY_CONSTANTS,
} from './types/geography.js';
export type {
  Geography,
  GeographyPoint,
  GeographyBBox,
  GeographyAttachment,
  GeographyValidationResult,
} from './types/geography.js';

// Export new geography data system
export { GeographyManager } from './geography/geography-manager.js';
export { GeographyParser } from './geography/geography-parser.js';
export {
  validateColor,
  colorToHex,
  DEFAULT_COLOR_PALETTE,
  getDefaultColor,
} from './geography/geography-colors.js';
export {
  getGeographyPresets,
  getGeographyPreset,
  listGeographyPresets,
  applyGeographyPreset,
} from './geography/geography-presets.js';
export type {
  GeographyPreset,
  GeographyPresetsConfig,
} from './geography/geography-presets.js';
export type {
  GeographyFile,
  GeographyFileType,
  GeographyCategory,
  GeographyRelationshipType,
  SRID,
  BoundingBox,
  CenterCoordinates,
  GeographyMetadata,
  GeographyRelationship,
  LinkedGeography,
  RecordGeography,
  CreateGeographyRequest,
  UpdateGeographyRequest,
  GeographyValidationResult as NewGeographyValidationResult,
  ParsedGeographyData,
  GeographyFormData,
  GeographyFormErrors,
  GeographyPreviewData,
  ColorMapping,
  IconMapping,
  IconConfig,
} from './types/geography.js';
// Note: GeographyError, GeographyValidationError, GeographyNotFoundError
// are now exported from errors/domain-errors.ts (new unified error system)

// Export database services
export { DatabaseService } from './database/database-service.js';
export { newDraftVersion } from './database/stores/draft-store.js';
export type { DraftSaveGuard } from './database/stores/draft-store.js';
export {
  DatabaseAdapter,
  DatabaseConfig,
  createDatabaseAdapter,
} from './database/database-adapter.js';
export type {
  SqlParam,
  SqlRow,
  ExecuteResult,
  Transaction,
} from './database/database-adapter.js';
export type {
  UserRow,
  ApiKeyRow,
  ApiKeyWithUserRow,
  SessionRow,
  SessionWithUserRow,
  RecordRow,
  DraftRow,
  StorageFileRow,
  RecordLockRow,
  AuditLogRow,
  AuditLogWithUserRow,
  SearchIndexRow,
  EmailVerificationRow,
  PasswordResetTokenRow,
  OperatorNotificationRow,
  OperatorNotificationSeverity,
  OperatorNotificationStatus,
  TableInfoRow,
  IndexInfoRow,
  TriggerInfoRow,
  SqliteMasterNameRow,
  LastInsertIdRow,
  CountRow,
  TotalRow,
} from './database/types/row-types.js';
export type {
  CreateOperatorNotificationInput,
  ListOperatorNotificationsOptions,
} from './database/stores/operator-notification-store.js';

// Export auth services
export { AuthService, AuthUser, ApiKey, Session } from './auth/auth-service.js';
export {
  GitHubOAuthProvider,
  OAuthProviderManager,
} from './auth/oauth-provider.js';
export { AuthConfigManager } from './auth/auth-config.js';
export {
  LoginThrottle,
  AccountLockedError,
  parseDurationMs,
} from './auth/login-throttle.js';
export {
  AuthMaintenanceScheduler,
  DEFAULT_AUTH_MAINTENANCE_INTERVAL_MS,
  type AuthMaintenanceDeps,
} from './auth/auth-maintenance.js';
export { RoleManager } from './auth/role-manager.js';
export {
  EmailValidationService,
  EmailChangeRequest,
  EmailValidationResult,
} from './auth/email-validation-service.js';

// Export role-based authorization utilities
export {
  userCan,
  userHasRole,
  getUserPermissions,
  userCanCreate,
  userCanEdit,
  userCanDelete,
  userCanView,
  userIsAdmin,
  initializeRoleManager,
} from './auth/role-utils.js';
export {
  isSimulatedAuthEnabled,
  SIMULATED_AUTH_DISABLED_MESSAGE,
} from './auth/simulated-auth-policy.js';

// Export existing services
export { GitEngine } from './git/git-engine.js';
export type { GitCommit } from './git/git-engine.js';
export { HookSystem } from './hooks/hook-system.js';
export { WorkflowEngine } from './workflows/workflow-engine.js';
export {
  WorkflowConfigManager,
  DEFAULT_PUBLIC_RECORD_STATUSES,
  resolvePublicStatuses,
  computePublicReachability,
  describeMissingPublicTransitions,
} from './config/workflow-config.js';
export type {
  WorkflowConfig,
  WorkflowConfigManagerOptions,
  PublicReachability,
  RoleTransitionGap,
} from './config/workflow-config.js';
export { Logger } from './utils/logger.js';
export { TemplateEngine } from './utils/template-engine.js';
// Export unified cache system
export * from './cache/index.js';

// Export DI container (for module integration)
export { ServiceContainer } from './di/container.js';
export type { ServiceContainer as IServiceContainer } from './di/container.js';

// Module system (introduced Phase 2d W1-T2) — see docs/specs/module-contract.md
export { ModuleResolver } from './modules/module-resolver.js';
export type {
  ModuleManifest,
  LoadedModule,
  ModuleCapabilities,
  ModuleKind,
} from './modules/module-manifest.js';

export {
  TemplateService,
  TemplateCache,
  TemplateValidator,
} from './templates/index.js';
export type {
  TemplateResponse,
  TemplateId,
  TemplateFilters,
  TemplateListResponse,
  CreateTemplateRequest,
  UpdateTemplateRequest,
  TemplatePreviewResponse,
  ValidationResult as TemplateValidationResult,
  ITemplateService,
  TemplateServiceOptions,
  TemplateCacheOptions,
} from './templates/index.js';
export {
  coreSuccess,
  coreError,
  coreInfo,
  coreWarn,
  coreDebug,
  coreProgress,
  coreRaw,
  coreErrorRaw,
  coreStartOperation,
} from './utils/core-output.js';

// Export error handling system
export {
  CivicPressError,
  ValidationError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  DatabaseError,
  FileSystemError,
  InternalError,
  OptionalDependencyMissing,
} from './errors/index.js';

export {
  RecordNotFoundError,
  RecordValidationError,
  RecordConflictError,
  DraftConflictError,
  DraftInternalOnlyError,
  TemplateNotFoundError,
  TemplateExistsError,
  TemplateValidationError,
  TemplateInvalidError,
  TemplateSystemError,
  GeographyNotFoundError,
  GeographyValidationError,
  AuthenticationFailedError,
  AuthorizationFailedError,
  SessionExpiredError,
  GitError,
  GitConflictError,
  WorkflowError,
  WorkflowTransitionError,
} from './errors/domain-errors.js';

export {
  isCivicPressError,
  getErrorCode,
  getStatusCode,
  getCorrelationId,
  normalizeError,
  reportError,
} from './errors/utils.js';
export { AuditLogger } from './audit/audit-logger.js';
export {
  rowToActivityEntry,
  sqliteTimestampToIso,
  backfillAuditLogsFromActivityFile,
} from './audit/audit-entries.js';
export type { AuditLogFilters } from './database/database-service.js';
export { AuditChannel } from './audit/audit-channel.js';
export type { AuditEvent } from './audit/audit-channel.js';
export type {
  ActivityLogEntry,
  ActivityActor,
  ActivityTarget,
  ActivitySource,
  ActivityOutcome,
} from './audit/audit-logger.js';
export { DocumentNumberGenerator } from './utils/document-number-generator.js';
export { ComplianceFieldHelpers } from './utils/compliance-helpers.js';
export {
  BackupService,
  type BackupCreateOptions,
  type BackupCreateResult,
  type BackupRestoreOptions,
  type BackupRestoreResult,
  type BackupMetadata,
} from './backup/backup-service.js';

// Export utility functions for CLI use
export async function loadConfig() {
  const { CentralConfigManager } = await import('./config/central-config.js');
  const config = CentralConfigManager.getConfig();
  return {
    configPath: '.civicrc',
    dataDir: config.dataDir,
  };
}

// Export central configuration
export {
  CentralConfigManager,
  resolveSystemDataDir,
  resolveProjectRoot,
} from './config/central-config.js';
export type { CentralConfig } from './config/central-config.js';

// Export the instance context — the single-root resolver every module reads
// layout from (data root vs code root; see config/instance-context.ts).
export {
  resolveInstanceContext,
  getInstanceContext,
  setInstanceContext,
  resetInstanceContext,
  resolveCodeRoot,
  findConfigFile,
} from './config/instance-context.js';
export type {
  InstanceContext,
  InstanceConfigInput,
  ResolveInstanceContextOptions,
} from './config/instance-context.js';

// Export record types configuration
export {
  DEFAULT_RECORD_TYPES,
  validateRecordTypeConfig,
  mergeRecordTypes,
  getRecordTypesWithMetadata,
} from './config/record-types.js';
export type {
  RecordTypeConfig,
  RecordTypesConfig,
  RecordTypeMetadata,
} from './config/record-types.js';

// Export record statuses configuration
export {
  DEFAULT_RECORD_STATUSES,
  validateRecordStatusConfig,
  mergeRecordStatuses,
  getRecordStatusesWithMetadata,
} from './config/record-statuses.js';
export type {
  RecordStatusConfig,
  RecordStatusesConfig,
  RecordStatusMetadata,
} from './config/record-statuses.js';

// Export document number format types
export type {
  DocumentNumberFormat,
  DocumentNumberFormats,
} from './config/central-config.js';

// Export indexing services
export { IndexingService } from './indexing/indexing-service.js';
export type {
  CivicIndex,
  CivicIndexEntry,
  IndexingOptions,
} from './indexing/indexing-service.js';

// Export security services
export {
  SecretsManager,
  isSecretAutoGenerationAllowed,
} from './security/secrets.js';
export { AtRestCodec, AT_REST_MARKER } from './security/at-rest-codec.js';
export { UNREADABLE_PLACEHOLDER } from './database/stores/operator-notification-store.js';
export { CsrfProtection } from './security/csrf.js';
export type { CsrfToken } from './security/csrf.js';

// Export notification services
export {
  NotificationService,
  NotificationConfig,
  NotificationChannel,
  NotificationTemplate,
  NotificationAudit,
  NotificationSecurity,
  redactPii,
  redactPiiFromString,
  REDACTED,
  PII_PATTERNS,
  protectOperatorInbox,
  NotificationRateLimiter,
  NotificationLogger,
  AuthTemplate,
  EmailChannel,
  emailChannelOptionsFromConfig,
  resolveEmailProvider,
  UnknownEmailProviderError,
  EMAIL_PROVIDERS,
  authTemplateFromConfig,
  resolveAuthTemplateText,
  AUTH_TEMPLATE_CONTRACTS,
  AUTH_TEMPLATE_NAMES,
  ConsoleChannel,
  isConsoleChannelEnabled,
  OperatorNotifier,
  PasswordRecoveryService,
  defaultOutboxDir,
} from './notifications/index.js';
export type {
  NotificationRequest,
  NotificationResponse,
  ChannelRequest,
  EmailProvider,
  EmailChannelConfigLike,
  AuthTemplateName,
  AuthTemplateText,
  ChannelResponse,
  ChannelConfig,
  TemplateData,
  ProcessedTemplate,
  AuditEntry,
  RateLimitConfig,
  RateLimitResult,
  SecurityValidationResult,
  LogEntry,
  EmailMessage,
  EmailChannelOptions,
  EmailSendResult,
  SmtpOptions,
  SendGridOptions,
  OperatorNotificationType,
  OperatorNotificationView,
  ConsoleChannelOptions,
  ResetTokenIssuer,
  PasswordResetOutcome,
  PasswordResetChannel,
  PasswordRecoveryDeps,
} from './notifications/index.js';

// System / update checking
export {
  UpdateChecker,
  isNewerVersion,
  fetchLatestReleaseTag,
} from './system/update-checker.js';
export type {
  UpdateCheckResult,
  UpdateNotifierSink,
} from './system/update-checker.js';

// Configuration Management
export {
  configurationService,
  ConfigurationService,
} from './config/configuration-service.js';
export type {
  ConfigurationServiceOptions,
  ConfigurationMetadata,
  ConfigurationFile,
} from './config/configuration-service.js';
