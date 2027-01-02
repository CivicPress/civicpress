import { CentralConfigManager } from './config/central-config.js';
import { WorkflowEngine } from './workflows/workflow-engine.js';
import { GitEngine } from './git/git-engine.js';
import { HookSystem } from './hooks/hook-system.js';
import { DatabaseService } from './database/database-service.js';
import { AuthService } from './auth/auth-service.js';
import { RecordManager } from './records/record-manager.js';
import { TemplateEngine } from './utils/template-engine.js';
import { IndexingService } from './indexing/indexing-service.js';
import { Logger } from './utils/logger.js';
import {
  NotificationService,
  NotificationConfig,
  OperatorNotifier,
  PasswordRecoveryService,
} from './notifications/index.js';
import { UnifiedCacheManager } from './cache/unified-cache-manager.js';
import { Geography } from './types/geography.js';
import { ServiceContainer } from './di/container.js';
import { registerCivicPressServices } from './civic-core-services.js';
import { SecretsManager } from './security/secrets.js';

export interface CivicPressConfig {
  dataDir: string;
  /**
   * Absolute path to `.system-data/`, anchored to the project root. Populated
   * from CentralConfigManager when this config came from there; read via
   * `resolveSystemDataDir()`, which falls back to a `dataDir`-derived path only
   * for directly-constructed configs that never carried the anchor.
   */
  systemDataDir?: string;
  database?: {
    type: 'sqlite' | 'postgres';
    sqlite?: {
      file: string;
    };
    postgres?: {
      url: string;
    };
  };
  logger?: {
    json?: boolean;
    silent?: boolean;
    quiet?: boolean;
    verbose?: boolean;
    noColor?: boolean;
  };
}

export interface LinkedRecord {
  id: string;
  type: string;
  description: string;
  path?: string;
  category?: string;
}

export interface LinkedGeographyFile {
  id: string;
  name: string;
  description?: string;
}

export interface CreateRecordRequest {
  title: string;
  type: string;
  content?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: Record<string, any>;
  status?: string; // Legal status (stored in YAML + DB)
  // Internal editorial status (DB-only, never in YAML). Pass `null` to create a
  // record with no editorial state (e.g. publishing a draft straight to a
  // published record); omit/`undefined` defaults it to 'draft'.
  workflowState?: string | null;
  createdAt?: string;
  updatedAt?: string;
  relativePath?: string;
  skipSaga?: boolean; // Skip saga pattern (for sync operations that update DB only)
  skipFileGeneration?: boolean; // Skip file generation/updates
  skipAudit?: boolean; // Skip audit logging (for sync operations)
  skipHooks?: boolean; // Skip hook emissions (for sync operations)
  // Adopt `metadata.document_number` exactly as given: no assignment, no
  // format check, no uniqueness claim. For index-sync, which is re-reading
  // records that already exist on disk rather than creating new ones — there
  // the frontmatter is the source of truth, and a number assigned during sync
  // would live only in the database and vanish on the next re-index.
  skipDocumentNumbering?: boolean;
  geography?: Geography;
  attachedFiles?: Array<{
    id: string;
    path: string;
    original_name: string;
    description?: string;
    category?:
      | string
      | {
          label: string;
          value: string;
          description: string;
        };
  }>;
  linkedRecords?: LinkedRecord[];
  linkedGeographyFiles?: LinkedGeographyFile[];
  role?: string;

  // Authorship - support both formats
  authors?: Array<{
    name: string;
    username: string;
    role?: string;
    email?: string;
  }>;

  // Source & Origin - for imported/legacy documents
  source?: {
    reference: string;
    original_title?: string;
    original_filename?: string;
    url?: string;
    type?: 'legacy' | 'import' | 'external';
    imported_at?: string;
    imported_by?: string;
  };
}

export interface UpdateRecordRequest {
  title?: string;
  content?: string;
  status?: string; // Legal status (stored in YAML + DB)
  workflowState?: string | null; // Internal editorial status (DB-only; "Internal only" is also written to the file). null clears it
  /**
   * Keep the record's updated time (file `updated:` and the database): for a
   * change that is not an edit, such as the "Internal only" mark
   * (maintainer decision 2027-01-02). The git commit still dates it.
   */
  keepUpdatedAt?: boolean;
  /** The git commit message, when the default "Update record: <title>" would not say what changed. */
  commitMessage?: string;
  relativePath?: string;
  skipSaga?: boolean; // Skip saga pattern (for sync operations that update DB only)
  skipFileGeneration?: boolean; // Skip file generation/updates
  skipAudit?: boolean; // Skip audit logging (for sync operations)
  skipHooks?: boolean; // Skip hook emissions (for sync operations)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: Record<string, any>;
  geography?: Geography;
  attachedFiles?: Array<{
    id: string;
    path: string;
    original_name: string;
    description?: string;
    category?:
      | string
      | {
          label: string;
          value: string;
          description: string;
        };
  }>;
  linkedRecords?: LinkedRecord[];
  linkedGeographyFiles?: LinkedGeographyFile[];

  // Authorship - support both formats
  authors?: Array<{
    name: string;
    username: string;
    role?: string;
    email?: string;
  }>;

  // Source & Origin - for imported/legacy documents
  source?: {
    reference: string;
    original_title?: string;
    original_filename?: string;
    url?: string;
    type?: 'legacy' | 'import' | 'external';
    imported_at?: string;
    imported_by?: string;
  };
}

export class CivicPress {
  private config: CivicPressConfig;
  private container: ServiceContainer;
  private logger: Logger;

  // Keep private properties for backward compatibility
  private _workflowEngine?: WorkflowEngine;
  private _gitEngine?: GitEngine;
  private _hookSystem?: HookSystem;
  private _databaseService?: DatabaseService;
  private _authService?: AuthService;
  private _recordManager?: RecordManager;
  private _templateEngine?: TemplateEngine;
  private _indexingService?: IndexingService;
  private _notificationService?: NotificationService;
  private _notificationConfig?: NotificationConfig;
  private _operatorNotifier?: OperatorNotifier;
  private _passwordRecovery?: PasswordRecoveryService;
  private _cacheManager?: UnifiedCacheManager;

  constructor(config: CivicPressConfig) {
    this.config = config;

    // Anchor `.system-data` from the config authority, but ONLY when this
    // config demonstrably came from it — i.e. its dataDir matches the one
    // CentralConfigManager resolved. That guard is deliberate: a raw config
    // built directly in a test has no `.civicrc` anchor, and blindly stamping
    // the static systemDataDir onto it would point its data somewhere the test
    // never set up. Those configs fall through to resolveSystemDataDir's
    // dataDir-derived fallback instead, preserving prior behavior.
    if (!this.config.systemDataDir) {
      try {
        if (CentralConfigManager.getDataDir() === this.config.dataDir) {
          this.config.systemDataDir = CentralConfigManager.getSystemDataDir();
        }
      } catch {
        // CentralConfigManager not initialized / no dataDir — leave unset.
      }
    }

    // Create dependency injection container
    this.container = new ServiceContainer();

    // Register all services
    registerCivicPressServices(this.container, this.config);

    // Get logger from container
    this.logger = this.container.resolve<Logger>('logger');

    // Debug: log the config being passed (only in verbose mode)
    if (this.logger.isVerbose()) {
      this.logger.info('CivicPress constructor - config:', config);
      this.logger.info(
        'CivicPress constructor - config.dataDir:',
        config.dataDir
      );
      this.logger.info(
        'CivicPress constructor - typeof config.dataDir:',
        typeof config.dataDir
      );
    }

    // Note: completeServiceInitialization is now async and will be called during initialize()

    // Initialize lazy-loaded service references for backward compatibility
    this.initializeServiceReferences();
  }

  /**
   * Initialize service references for backward compatibility
   * These are lazy-loaded from the container
   */
  private initializeServiceReferences(): void {
    // Services are resolved on-demand from container
    // This method ensures getters work correctly
  }

  async initialize(): Promise<void> {
    try {
      this.logger.debug('Initializing CivicPress...');

      // Initialize database first
      const db = this.container.resolve<DatabaseService>('database');
      await db.initialize();
      this.logger.debug('Database initialized');

      // FA-CORE-001: recover sagas orphaned by a prior crash BEFORE any new
      // work starts — release their held resource locks and surface any
      // SQLite/git divergence. Non-fatal: a recovery failure must not block
      // boot.
      try {
        const { SagaStateStore } = await import('./saga/saga-state-store.js');
        const { ResourceLockManager } = await import('./saga/resource-lock.js');
        const { SagaRecoveryService } = await import('./saga/saga-recovery.js');
        const recovery = new SagaRecoveryService(
          new SagaStateStore(db),
          new ResourceLockManager(db)
        );
        const summary = await recovery.recover();
        if (summary.scanned > 0) {
          this.logger.warn('Saga crash-recovery ran at startup', summary);
        }
      } catch (error) {
        this.logger.warn('Saga crash-recovery skipped (non-fatal):', error);
      }

      // Complete service initialization (cache registration, etc.)
      const { completeServiceInitialization } =
        await import('./civic-core-services.js');
      await completeServiceInitialization(this.container, this);

      // Initialize other services
      const workflow = this.container.resolve<WorkflowEngine>('workflow');
      await workflow.initialize();

      const git = this.container.resolve<GitEngine>('git');
      await git.initialize();

      const hooks = this.container.resolve<HookSystem>('hooks');
      await hooks.initialize();

      this.logger.debug('CivicPress initialized');
    } catch (error) {
      this.logger.error('Failed to initialize CivicPress:', error);
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    try {
      this.logger.info('Shutting down CivicPress...');

      // Shutdown cache manager first (closes file watchers)
      const cacheManager = this.getCacheManager();
      if (cacheManager) {
        try {
          await cacheManager.shutdown();
        } catch (error) {
          this.logger.warn('Error shutting down cache manager:', error);
        }
      }

      // Close database connection
      const db = this.container.resolve<DatabaseService>('database');
      await db.close();

      this.logger.info('CivicPress shutdown complete');
    } catch (error) {
      this.logger.error('Error during shutdown:', error);
      throw error;
    }
  }

  /**
   * The DI container. Exposed so the API layer can mount optional modules whose
   * registration hooks are container-based (e.g. broadcast-box's
   * `registerBroadcastBoxServices`), mirroring how core itself wires the storage
   * module. Prefer the typed `get*Service()` accessors for core services.
   */
  getContainer(): ServiceContainer {
    return this.container;
  }

  // Database and Auth services
  getDatabaseService(): DatabaseService {
    if (!this._databaseService) {
      this._databaseService =
        this.container.resolve<DatabaseService>('database');
    }
    return this._databaseService;
  }

  getAuthService(): AuthService {
    if (!this._authService) {
      this._authService = this.container.resolve<AuthService>('auth');
      // Wire the hook bus so revoking sessions is broadcast to listeners — the
      // realtime server subscribes and closes sockets that were authenticated
      // before the revocation (a WS validates its session only at upgrade).
      // Done here rather than in the container factory because AuthService is
      // resolved lazily; this is the first point where both certainly exist.
      // Best-effort: no hook bus simply means no broadcast, never a failure to
      // authenticate.
      try {
        this._authService.initializeHooks(this.getHookSystem());
      } catch {
        // No hook system configured — revocation still happens in the DB.
      }
    }
    return this._authService;
  }

  getRecordManager(): RecordManager {
    if (!this._recordManager) {
      this._recordManager =
        this.container.resolve<RecordManager>('recordManager');
    }
    return this._recordManager;
  }

  getIndexingService(): IndexingService {
    // Always resolve from container to get the latest instance
    // (in case it was replaced during initialization)
    const service = this.container.resolve<IndexingService>('indexing');
    // Cache it for backward compatibility
    this._indexingService = service;
    return service;
  }

  // Existing services
  getWorkflowEngine(): WorkflowEngine {
    if (!this._workflowEngine) {
      this._workflowEngine = this.container.resolve<WorkflowEngine>('workflow');
    }
    return this._workflowEngine;
  }

  getGitEngine(): GitEngine {
    if (!this._gitEngine) {
      this._gitEngine = this.container.resolve<GitEngine>('git');
    }
    return this._gitEngine;
  }

  getHookSystem(): HookSystem {
    if (!this._hookSystem) {
      this._hookSystem = this.container.resolve<HookSystem>('hooks');
    }
    return this._hookSystem;
  }

  getTemplateEngine(): TemplateEngine {
    if (!this._templateEngine) {
      this._templateEngine = this.container.resolve<TemplateEngine>('template');
    }
    return this._templateEngine;
  }

  getNotificationService(): NotificationService {
    if (!this._notificationService) {
      this._notificationService =
        this.container.resolve<NotificationService>('notification');
    }
    return this._notificationService;
  }

  getNotificationConfig(): NotificationConfig {
    if (!this._notificationConfig) {
      this._notificationConfig =
        this.container.resolve<NotificationConfig>('notificationConfig');
    }
    return this._notificationConfig;
  }

  getOperatorNotifier(): OperatorNotifier {
    if (!this._operatorNotifier) {
      this._operatorNotifier =
        this.container.resolve<OperatorNotifier>('operatorNotifier');
    }
    return this._operatorNotifier;
  }

  getPasswordRecoveryService(): PasswordRecoveryService {
    if (!this._passwordRecovery) {
      this._passwordRecovery =
        this.container.resolve<PasswordRecoveryService>('passwordRecovery');
    }
    return this._passwordRecovery;
  }

  getCacheManager(): UnifiedCacheManager {
    if (!this._cacheManager) {
      this._cacheManager =
        this.container.resolve<UnifiedCacheManager>('cacheManager');
    }
    return this._cacheManager;
  }

  getSecretsManager(): SecretsManager {
    return this.container.resolve<SecretsManager>('secretsManager');
  }

  /**
   * Get a service directly from the container
   * This is the new preferred way to access services
   *
   * @param key - Service key (string or class constructor)
   * @returns Service instance
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getService<T>(key: string | any): T {
    return this.container.resolve<T>(key);
  }

  getDataDir(): string {
    return this.config.dataDir;
  }

  // Health check
  async healthCheck(): Promise<{
    status: 'healthy' | 'unhealthy';
    database: boolean;
  }> {
    const db = this.container.resolve<DatabaseService>('database');
    const dbHealthy = await db.healthCheck();
    const status = dbHealthy ? 'healthy' : 'unhealthy';

    return {
      status,
      database: dbHealthy,
    };
  }
}
