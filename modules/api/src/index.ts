import express from 'express';
import { HttpError } from './utils/http-error.js';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import {
  CivicPress,
  Logger,
  CentralConfigManager,
  GeographyManager,
  AuthMaintenanceScheduler,
  getInstanceContext,
  resolveSystemDataDir,
} from '@civicpress/core';

const logger = new Logger();

// Import routes
import authRouter from './routes/auth.js';
import { createHealthRouter } from './routes/health.js';
import { HealthMonitor, databaseWriteProbe } from './health-monitor.js';
import {
  armRunMarker,
  clearRunMarker,
  reportUncleanBoot,
} from './run-marker.js';
import { createRecordsRouter } from './routes/records.js';
import { RecordsService } from './services/records-service.js';
import { searchRouter } from './routes/search.js';
import { exportRouter } from './routes/export.js';
import { importRouter } from './routes/import.js';
import { hooksRouter } from './routes/hooks.js';
import { templatesRouter } from './routes/templates.js';
import { workflowsRouter } from './routes/workflows.js';
import {
  installProcessSafetyNet,
  installSignalShutdown,
  shutdownOnce,
  watchParent,
} from './process-safety.js';
import { createIndexingRouter } from './routes/indexing.js';
import { createHistoryRouter } from './routes/history.js';
import { createStatusRouter } from './routes/status.js';
import { createAdminNotificationsRouter } from './routes/admin-notifications.js';
import { createDiagnoseRouter } from './routes/diagnose.js';
import docsRouter from './routes/docs.js';
import { createValidationRouter } from './routes/validation.js';
import { createDiffRouter } from './routes/diff.js';
import { createAuditRouter } from './routes/audit.js';
import notificationsRouter from './routes/notifications.js';
import uuidStorageRouter from './routes/uuid-storage.js';
import {
  router as usersRouter,
  registrationRouter,
  authenticationRouter,
  publicRouter,
  emailVerificationRouter,
} from './routes/users.js';
import infoRouter from './routes/info.js';
import configRouter from './routes/config.js';
import systemRouter from './routes/system.js';
import { createGeographyRouter } from './routes/geography.js';
import { createCacheRouter } from './routes/cache.js';
import { apiPath } from './constants.js';
import {
  cameraPreviewLimit,
  isCameraFrameRequest,
} from './middleware/camera-preview-limit.js';

// Import middleware
import {
  errorHandler,
  requestIdMiddleware,
} from './middleware/error-handler.js';
import { notFoundHandler } from './middleware/not-found.js';
import { requireHttpsMiddleware } from './middleware/require-https.js';
import {
  apiLoggingMiddleware,
  authLoggingMiddleware,
  performanceMonitoringMiddleware,
  requestContextMiddleware,
  createDatabaseContextMiddleware,
} from './middleware/logging.js';
import {
  authMiddleware,
  optionalAuth,
  requirePermission,
} from './middleware/auth.js';
import { csrfMiddleware } from './middleware/csrf.js';
import {
  startInProcessRealtime,
  type RealtimeServerLike,
} from './realtime-bootstrap.js';
import type { RealtimeServer } from '@civicpress/realtime';
import { startInProcessTranscription } from './transcription-bootstrap.js';
import type { TranscriptionWorker } from '@civicpress/transcription';
import {
  startInProcessBroadcastBox,
  type BroadcastBoxStartResult,
} from './broadcast-box-bootstrap.js';

export class CivicPressAPI {
  private app: express.Application;
  private civicPress: CivicPress | null = null;
  private port: number;
  private dataDir: string = '';
  // In-process realtime server (hosted in the SAME process as the API, but
  // listening on its own WS port). Null until start() wires it; null forever if
  // realtime is disabled or fails to start. The records router reaches it via
  // the narrow RealtimeServerLike contract for the snapshot endpoint.
  private realtimeServer: RealtimeServer | null = null;
  // True once the realtime WS server actually started listening. Used by the
  // snapshot provider so a constructed-but-not-listening server (e.g. port in
  // use) is treated as "not available" → graceful no-op snapshot.
  private realtimeStarted: boolean = false;
  // Test seam: lets tests inject a RealtimeServerLike stub WITHOUT starting the
  // real WS server (start() is not called in the API test harness).
  private realtimeServerOverride: RealtimeServerLike | null = null;
  // In-process transcription worker (BroadcastBox W2), hosted in the SAME
  // process as the API. Null until start() wires it; null forever if disabled /
  // engine unavailable / failed. Stopped on shutdown.
  private transcriptionWorker: TranscriptionWorker | null = null;
  // In-process broadcast-box mount (BroadcastBox Phase 5): device/session/upload
  // routes + services. Null until start() wires it; null forever if the module
  // is not in config `modules:` / disabled / failed. Its stop() halts the
  // enrollment-cleanup timer on shutdown.
  private broadcastBox: BroadcastBoxStartResult | null = null;
  // Periodic auth-table maintenance (expired sessions / email tokens / stale
  // login-throttle rows). Those sweeps existed but nothing called them, so the
  // tables grew for the life of the deployment. Null until start() wires it;
  // stopped on shutdown.
  private authMaintenance: AuthMaintenanceScheduler | null = null;
  // Dependency checks behind /health/detailed (P0-E): database writability,
  // free disk, worker heartbeats. Built with the routes; its disk-watermark
  // alert timer runs only once start() is called.
  private healthMonitor: HealthMonitor | null = null;

  constructor(port: number = 3000) {
    this.port = port;
    this.app = express();

    // Custom middleware to catch JSON parse errors (must be first, outside setupMiddleware)
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(
      (
        err: Error,
        req: express.Request,
        res: express.Response,
        next: express.NextFunction
      ) => {
        if (err instanceof SyntaxError && 'body' in err) {
          // Wrap the underlying SyntaxError in a typed HttpError so the
          // error handler can read statusCode without `as any`.
          return errorHandler(
            new HttpError(400, 'Malformed JSON', 'MALFORMED_JSON', {
              cause: err,
            }),
            req,
            res,
            next
          );
        }
        next(err);
      }
    );

    this.setupMiddleware();
  }

  private setupMiddleware(): void {
    // FA-API-006: helmet/rate-limit/compression were declared in package.json
    // but never wired — no security headers and no throttle on the
    // internet-exposed API.

    // Behind a reverse proxy, per-IP limits need the real client IP.
    if (process.env.TRUST_PROXY) {
      this.app.set(
        'trust proxy',
        process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY
      );
    }

    // Enforce security.requireHttps (default OFF, so a no-op unless an
    // operator deliberately enables it). Mounted before everything else so an
    // insecure request is refused before any handler touches it. Registered
    // after `trust proxy` above, which is what makes req.secure meaningful
    // behind a reverse proxy.
    this.app.use(requireHttpsMiddleware(apiPath('health')));

    // Security headers. CORP must allow cross-origin: the UI runs on a
    // different origin (dev :3030, prod its own host) and embeds API-served
    // media (<video src="/api/v1/storage/files/…">) — helmet's same-origin
    // default would break playback of the public recordings.
    this.app.use(
      helmet({
        crossOriginResourcePolicy: { policy: 'cross-origin' },
      })
    );

    // Rate limiting: a generous global ceiling plus a strict window on the
    // credential surface (login/register/password — FA-API-007's cheap
    // bcrypt-amplification + stuffing vector). Env-tunable; disabled under
    // NODE_ENV=test so in-process suites (hundreds of requests) don't trip it.
    const testEnv =
      process.env.NODE_ENV === 'test' &&
      process.env.RATE_LIMIT_ENFORCE !== 'true';
    if (!testEnv && process.env.RATE_LIMIT_DISABLED !== 'true') {
      this.app.use(
        rateLimit({
          windowMs: 15 * 60 * 1000,
          limit: Number(process.env.RATE_LIMIT_MAX) || 1000,
          standardHeaders: 'draft-7',
          legacyHeaders: false,
          skip: isCameraFrameRequest,
        })
      );
      this.app.use(cameraPreviewLimit());
      this.app.use(
        ['/api/v1/auth', '/api/v1/users/register'],
        rateLimit({
          windowMs: 15 * 60 * 1000,
          limit: Number(process.env.RATE_LIMIT_AUTH_MAX) || 30,
          standardHeaders: 'draft-7',
          legacyHeaders: false,
          // The strict window is for credential attempts, which are all
          // POSTs. The GETs under /auth (`me`, `csrf-token`, `providers`)
          // check no password and are fetched on EVERY page load — counted
          // here, about ten page loads in fifteen minutes locked a user (or,
          // behind a shared proxy, everyone) out of signing in. They stay
          // under the global ceiling above.
          skip: (req) => req.method === 'GET',
          message: {
            success: false,
            error: {
              message: 'Too many authentication attempts — try again later',
              code: 'RATE_LIMITED',
            },
          },
        })
      );
    }

    // Response compression (media/video types are non-compressible and pass
    // through untouched, so Range/206 streaming is unaffected).
    this.app.use(compression());

    // CORS (FA-API-013): never ship wildcard-origin + credentials by default.
    // Explicit CORS_ORIGIN (comma-separated) always wins. With none set we fail
    // closed in production — deny cross-origin reads rather than reflect '*' —
    // and default to the local Nuxt UI origin only in development/test.
    const corsOriginEnv = process.env.CORS_ORIGIN?.trim();
    const isDevOrTest =
      process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
    let corsOrigin: string[] | boolean;
    if (corsOriginEnv) {
      corsOrigin = corsOriginEnv.split(',').map((s) => s.trim());
    } else if (isDevOrTest) {
      // The Nuxt UI dev server runs on :3030 (modules/ui nuxt.config
      // devServer.port); :3000 covers same-origin / proxied setups.
      corsOrigin = ['http://localhost:3030', 'http://localhost:3000'];
    } else {
      corsOrigin = false; // production / unset NODE_ENV: no cross-origin allowlist
      logger.warn(
        'CORS_ORIGIN is not set — cross-origin requests are denied. Set CORS_ORIGIN (comma-separated) to allow browser clients.'
      );
    }
    this.app.use(
      cors({
        origin: corsOrigin,
        credentials: true,
      })
    );

    // Body parsing
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));

    // Enhanced request logging and tracing
    this.app.use(requestIdMiddleware);
    this.app.use(requestContextMiddleware);
    this.app.use(performanceMonitoringMiddleware);
    this.app.use(apiLoggingMiddleware);
    this.app.use(authLoggingMiddleware);
  }

  async initialize(dataDir: string): Promise<void> {
    try {
      logger.info('Initializing CivicPress API...');

      // Store dataDir for use in routes
      this.dataDir = dataDir;

      // No chdir. This used to `process.chdir(projectRoot)` so that the
      // cwd-relative database path would resolve correctly — a process-wide
      // side effect from a library's initialize(), which also silently moved
      // every OTHER relative path in the host process. Paths now derive from
      // the resolved instance context rather than the working directory, so
      // the reason for it is gone.
      const projectRoot = this.findProjectRoot();
      if (projectRoot) {
        logger.debug(`Serving instance at: ${projectRoot}`);
      }

      // Load database config from central config
      logger.info('Loading database config...');
      const dbConfig = CentralConfigManager.getDatabaseConfig();
      logger.info('Database config loaded');

      // Initialize CivicPress core
      logger.info('Creating CivicPress instance...');
      this.civicPress = new CivicPress({
        dataDir,
        database: dbConfig,
      });

      logger.info('Initializing CivicPress core...');
      await this.civicPress.initialize();
      // Core initialization message logged at core level (civic-core.ts)

      // Auto-index records on startup (optional)
      const enableAutoIndexing = process.env.ENABLE_AUTO_INDEXING === 'true';
      if (enableAutoIndexing) {
        logger.info('Auto-indexing records on startup...');
        try {
          const indexingService = this.civicPress.getIndexingService();
          if (indexingService) {
            await indexingService.generateIndexes({
              syncDatabase: true,
              conflictResolution: 'file-wins',
            });
            logger.info('Auto-indexing completed');
          } else {
            logger.warn('IndexingService not available for auto-indexing');
          }
        } catch (error) {
          logger.warn('Auto-indexing failed, continuing without sync:', error);
        }
      } else {
        logger.info(
          'Auto-indexing disabled on startup (use ENABLE_AUTO_INDEXING=true to enable)'
        );
      }

      // Setup routes after CivicPress is initialized
      logger.info('Setting up routes...');
      this.setupRoutes();

      // Load auth configuration
      logger.info('Loading auth configuration...');
      const { AuthConfigManager } = await import('@civicpress/core');
      await AuthConfigManager.getInstance().loadConfig();
      logger.info('Auth configuration loaded');

      // NOTE: the 404 (notFoundHandler) + errorHandler are registered at the END
      // of start(), AFTER the post-listen module mounts (realtime / transcription /
      // broadcast-box). Registering them here (before those mounts) made the
      // catch-all 404 shadow every late-added broadcast-box router.

      logger.info('CivicPress API initialized');
    } catch (error) {
      logger.error('Failed to initialize CivicPress API:', error);
      throw error;
    }
  }

  /**
   * The instance root the API is serving.
   *
   * This was a fourth hand-rolled upward search for `.civicrc`. It now reads
   * the resolved instance context, so the API can never disagree with core
   * about which instance it is running — and returns null (as before) when
   * there is no `.civicrc` at all, which is what the caller branches on.
   */
  private findProjectRoot(): string | null {
    const { configPath, root } = getInstanceContext();
    return configPath ? root : null;
  }

  private setupRoutes(): void {
    if (!this.civicPress) {
      throw new Error('CivicPress not initialized');
    }

    // Create service instances
    const recordsService = new RecordsService(this.civicPress);
    const geographyManager = new GeographyManager(
      this.dataDir,
      this.civicPress.getDatabaseService()
    );

    // Health check (no auth required)
    this.healthMonitor = this.createHealthMonitor();
    this.app.use(
      apiPath('health'),
      createHealthRouter(() => this.healthMonitor)
    );

    // Every router can reach the core instance. Until 2026-10-02 it was
    // injected router by router and the ones without it — records, users,
    // templates, indexing, audit — wrote their audit entries to a private
    // file-only logger instead of the unified channel.
    this.app.use((req, _res, next) => {
      req.civicPress = this.civicPress;
      next();
    });

    // Documentation (no auth required)
    this.app.use(apiPath('docs'), docsRouter);

    // Info endpoint (no auth required; uses optional token validation
    // via the injected civicPress — see api-001 fix in info.ts)
    this.app.use(
      apiPath('info'),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      infoRouter
    );

    // Auth routes (no auth required) - these need CivicPress instance
    this.app.use(
      apiPath('auth'),
      (req, res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      authRouter
    );

    // Public user registration endpoint (no auth required) - must come before general API middleware
    this.app.use(
      apiPath('users/register'),
      createDatabaseContextMiddleware(this.civicPress, this.dataDir),
      registrationRouter
    );

    // Public authentication endpoint (no auth required) - must come before general API middleware
    this.app.use(
      apiPath('users/auth'),
      (req, res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      authenticationRouter
    );

    // Public routes that should be accessible to guests
    // Records router handles auth internally, but CSRF applies to browser requests.
    // The realtime server is passed as a LAZY provider: routes are wired here (in
    // initialize()) but realtime starts later (in start()), so the snapshot route
    // resolves it per-request via resolveRealtimeServer().
    this.app.use(
      apiPath('records'),
      csrfMiddleware(this.civicPress),
      createRecordsRouter(recordsService, () => this.resolveRealtimeServer())
    );
    this.app.use(
      apiPath('geography'),
      optionalAuth(this.civicPress),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      createGeographyRouter(geographyManager, recordsService)
    );
    this.app.use(
      apiPath('search'),
      optionalAuth(this.civicPress),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      searchRouter
    );
    // Status routes (api-003 fix: inject civicPress; previously the
    // mount had no injection, so every status endpoint threw 500
    // outside of test fixtures.)
    // FA-API-004: /status, /status/git, /status/records leak git file paths +
    // commit messages/authors, draft/pending/rejected record ids & filenames,
    // the .civic config listing, and process.memoryUsage()/NODE_ENV. These are
    // admin DIAGNOSTICS, not a public surface — gate behind auth + system:admin
    // (liveness lives at the unauthenticated /health).
    this.app.use(
      apiPath('status'),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      authMiddleware(this.civicPress),
      requirePermission('system:admin'),
      createStatusRouter()
    );

    // Cache metrics (operational diagnostics — admin only, FA-API-010)
    this.app.use(
      apiPath('cache'),
      authMiddleware(this.civicPress),
      requirePermission('system:admin'),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      createCacheRouter(this.civicPress.getCacheManager())
    );

    // Operator notification center (the "inbox") — admin only. The read/ack
    // surface over OperatorNotifier; producers write to it from core.
    this.app.use(
      apiPath('admin/notifications'),
      authMiddleware(this.civicPress),
      requirePermission('system:admin'),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      createAdminNotificationsRouter()
    );

    this.app.use(
      apiPath('diagnose'),
      authMiddleware(this.civicPress),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      createDiagnoseRouter()
    );
    // Validation routes (api-002 fix: add authMiddleware + civicPress
    // injection. Every route inside uses requirePermission('records:view')
    // which needs req.user populated by authMiddleware. Previously the
    // mount had neither, so all endpoints returned 401 in production.)
    this.app.use(
      apiPath('validation'),
      authMiddleware(this.civicPress),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      createValidationRouter()
    );
    this.app.use(
      apiPath('config'),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      // Config router has its own auth middleware, CSRF applies to browser requests
      csrfMiddleware(this.civicPress),
      configRouter
    );
    this.app.use(apiPath('system'), systemRouter);

    // Activity log (admin-only; behind auth middleware)
    this.app.use(
      apiPath('audit'),
      authMiddleware(this.civicPress),
      createAuditRouter()
    );

    // Notifications (admin-only; behind auth middleware)
    this.app.use(
      apiPath('notifications'),
      authMiddleware(this.civicPress),
      notificationsRouter
    );

    // Serve brand assets (logos, favicons, etc.)
    this.app.use(
      apiPath('brand-assets'),
      express.static(path.join(this.dataDir, '.civic', 'brand-assets'))
    );

    // Protected routes that require authentication
    this.app.use(
      apiPath('export'),
      authMiddleware(this.civicPress),
      exportRouter
    );
    this.app.use(
      apiPath('import'),
      authMiddleware(this.civicPress),
      importRouter
    );
    this.app.use(
      apiPath('hooks'),
      authMiddleware(this.civicPress),
      hooksRouter
    );
    this.app.use(
      apiPath('templates'),
      authMiddleware(this.civicPress),
      templatesRouter
    );
    this.app.use(
      apiPath('workflows'),
      authMiddleware(this.civicPress),
      workflowsRouter
    );
    this.app.use(
      apiPath('indexing'),
      authMiddleware(this.civicPress),
      createIndexingRouter()
    );
    this.app.use(
      apiPath('history'),
      authMiddleware(this.civicPress),
      createHistoryRouter()
    );
    this.app.use(
      apiPath('diff'),
      authMiddleware(this.civicPress),
      createDiffRouter()
    );
    // UUID-based storage API (for file attachments)
    this.app.use(
      apiPath('storage'),
      optionalAuth(this.civicPress),
      createDatabaseContextMiddleware(this.civicPress, this.dataDir),
      (req, _res, next) => {
        req.civicPress = this.civicPress;
        next();
      },
      uuidStorageRouter
    );
    this.app.use(
      apiPath('users/verify-email-change'),
      createDatabaseContextMiddleware(this.civicPress, this.dataDir),
      publicRouter
    ); // Public endpoints (no auth required)
    this.app.use(
      apiPath('users/verify-current-email'),
      createDatabaseContextMiddleware(this.civicPress, this.dataDir),
      emailVerificationRouter
    ); // Public endpoints (no auth required)
    this.app.use(
      apiPath('users'),
      authMiddleware(this.civicPress),
      csrfMiddleware(this.civicPress),
      usersRouter
    );

    logger.info('Routes registered');
  }

  async start(): Promise<void> {
    // 1. Start the API HTTP listener (the only thing whose failure should reject
    //    start() — a missing API port is fatal).
    await new Promise<void>((resolve, reject) => {
      const server = this.app.listen(this.port, () => {
        logger.info(`CivicPress API server running on port ${this.port}`);
        resolve();
      });

      server.on('error', (error) => {
        logger.error('Failed to start API server:', error);
        reject(error);
      });
    });

    // 2. Start the in-process realtime server (own WS port) AFTER core init +
    //    HTTP listener. It is config-gated (RealtimeConfig.enabled, plus the
    //    REALTIME_ENABLED env opt-out) and crash-safe: a realtime startup
    //    failure (e.g. port in use) is logged and swallowed so it never takes
    //    down the API. If it doesn't start, the snapshot endpoint degrades
    //    gracefully (no in-memory room → snapshotCreated false).
    await this.startRealtime();

    // 3. Start the in-process transcription worker (BroadcastBox W2) AFTER core
    //    init + HTTP listener. Config-gated (transcription.enabled + the
    //    TRANSCRIPTION_ENABLED env opt-out) + engine-availability-gated, and
    //    crash-safe: a failure here is logged and swallowed so it never takes
    //    down the API (the recording is unaffected).
    await this.startTranscription();

    // 4. Mount the broadcast-box module (device/session/upload endpoints) AFTER
    //    core init + HTTP listener. Config-gated (config `modules:` includes
    //    `broadcast-box`, plus the BROADCAST_BOX_ENABLED env opt-out) and
    //    crash-safe: a mount failure is logged and swallowed. Routers added
    //    after listen() still serve subsequent requests.
    await this.startBroadcastBox();

    // 5. Start periodic auth-table maintenance. The three sweeps it drives all
    //    existed already but had no caller, so `sessions`, `email_verifications`
    //    and `login_attempts` accumulated dead rows — including expired
    //    credentials and a permanent record of attempted usernames — forever.
    //    Best-effort: a maintenance failure must never affect serving.
    this.startAuthMaintenance();

    // 6. Health: register the background loops' heartbeats and start the
    //    disk-watermark alert (P0-E). Best-effort.
    this.startHealthMonitor();

    // 7. Error-handling middleware — registered LAST, after EVERY router
    //    (including the post-listen broadcast-box mount) so the catch-all 404
    //    never shadows a late-added route. Express matches middleware in
    //    registration order, so these must come after startBroadcastBox().
    this.app.use(notFoundHandler);
    this.app.use(errorHandler);
  }

  /**
   * Construct + start the in-process realtime server from the core services.
   * Idempotent-ish: only starts when core is initialized and no server is set.
   * Never throws — failures are logged and leave realtime unavailable.
   */
  private async startRealtime(): Promise<void> {
    if (!this.civicPress) {
      logger.warn('Cannot start realtime: CivicPress core not initialized');
      return;
    }
    if (this.realtimeServer) {
      return;
    }

    // Env opt-out: REALTIME_ENABLED=false hard-disables (skips construction).
    // Anything else leaves the decision to RealtimeConfig.enabled (default ON).
    const enabled = process.env.REALTIME_ENABLED !== 'false';

    const { server, started } = await startInProcessRealtime(
      this.civicPress,
      logger,
      enabled
    );
    this.realtimeServer = server;
    this.realtimeStarted = started;
  }

  /**
   * Start the in-process transcription worker from the core services. Reads the
   * `transcription:` config block; honors a TRANSCRIPTION_ENABLED=false env
   * opt-out. Never throws — failures leave the worker unstarted (A/V still public).
   */
  private async startTranscription(): Promise<void> {
    if (!this.civicPress) {
      logger.warn(
        'Cannot start transcription: CivicPress core not initialized'
      );
      return;
    }
    if (this.transcriptionWorker) {
      return;
    }
    const enabled = process.env.TRANSCRIPTION_ENABLED !== 'false';
    const rawConfig = CentralConfigManager.getTranscriptionConfig();
    const { worker } = await startInProcessTranscription(
      this.civicPress,
      rawConfig,
      logger,
      { enabled }
    );
    this.transcriptionWorker = worker;
  }

  /**
   * Mount the broadcast-box module onto the API's Express app from the core
   * services. Gated on the config `modules:` list (+ the BROADCAST_BOX_ENABLED
   * env opt-out). Never throws — a mount failure leaves the device endpoints
   * absent and the rest of the API unaffected.
   */
  private async startBroadcastBox(): Promise<void> {
    if (!this.civicPress) {
      logger.warn(
        'Cannot mount broadcast-box: CivicPress core not initialized'
      );
      return;
    }
    if (this.broadcastBox) {
      return;
    }
    const enabled = process.env.BROADCAST_BOX_ENABLED !== 'false';
    this.broadcastBox = await startInProcessBroadcastBox(
      this.civicPress,
      this.app,
      logger,
      // Pass the in-process realtime server (started in step 2) so the device
      // WS handler is wired; null/undefined if realtime is disabled → HTTP only.
      { enabled, realtimeServer: this.realtimeServer ?? undefined }
    );
  }

  /** The /health/detailed checks for this instance. Never throws. */
  private createHealthMonitor(): HealthMonitor | null {
    const civicPress = this.civicPress;
    if (!civicPress) return null;
    try {
      const db = civicPress.getDatabaseService();
      const dataDir = this.dataDir || civicPress.getDataDir();
      let systemDataDir: string | null = null;
      try {
        systemDataDir = resolveSystemDataDir(
          civicPress.getService<{ dataDir: string; systemDataDir?: string }>(
            'config'
          )
        );
      } catch {
        systemDataDir = null;
      }
      return new HealthMonitor({
        dbWrite: databaseWriteProbe(db),
        diskPaths: () => [
          ...(dataDir ? [{ label: 'data', path: dataDir }] : []),
          ...(systemDataDir ? [{ label: 'system', path: systemDataDir }] : []),
        ],
        notifier: () => civicPress.getOperatorNotifier(),
      });
    } catch (error) {
      logger.warn('Health checks unavailable:', error);
      return null;
    }
  }

  /** Register worker heartbeats and start the disk alert. Never throws. */
  private startHealthMonitor(): void {
    const monitor = this.healthMonitor;
    if (!monitor || !this.civicPress) return;
    try {
      monitor.registerHeartbeat(
        'transcription',
        () => this.transcriptionWorker?.heartbeat?.() ?? null
      );
      const container = this.civicPress.getContainer();
      monitor.registerHeartbeat('redaction', () => {
        if (!container.isRegistered('broadcastBoxRedactionWorker')) return null;
        const worker = container.resolve<{
          heartbeat?: () => {
            running: boolean;
            busy: boolean;
            lastBeatAt: number | null;
            pollIntervalMs: number | null;
          };
        }>('broadcastBoxRedactionWorker');
        return worker.heartbeat?.() ?? null;
      });
      monitor.start();
    } catch (error) {
      logger.warn('Could not start health monitoring:', error);
    }
  }

  /**
   * The marker that tells the next boot whether this one shut down cleanly
   * (P0-E unclean-boot alert). Under the instance's system data directory.
   */
  getRunMarkerPath(): string | null {
    if (!this.civicPress) return null;
    try {
      return path.join(
        resolveSystemDataDir(
          this.civicPress.getService<{
            dataDir: string;
            systemDataDir?: string;
          }>('config')
        ),
        'run',
        'api.marker'
      );
    } catch {
      return null;
    }
  }

  /**
   * Arm the run marker, and tell the operator if the previous run left one
   * behind (it did not shut down cleanly). Never throws.
   */
  async armUncleanBootCheck(): Promise<boolean> {
    const markerPath = this.getRunMarkerPath();
    if (!markerPath || !this.civicPress) return false;
    const { unclean } = await armRunMarker(markerPath);
    if (!unclean) return false;
    logger.warn('Previous API process did not shut down cleanly', {
      operation: 'api:unclean-boot',
      previousPid: unclean.pid,
      previousStartedAt: unclean.startedAt,
    });
    await reportUncleanBoot(this.civicPress.getOperatorNotifier(), unclean);
    return true;
  }

  /**
   * Wire the periodic auth-table maintenance sweeps.
   *
   * Never throws — maintenance is best-effort background hygiene, so a failure
   * here must not take down (or block) the API, exactly like the realtime and
   * broadcast-box starts above.
   */
  private startAuthMaintenance(): void {
    if (!this.civicPress || this.authMaintenance) {
      return;
    }
    try {
      const authService = this.civicPress.getAuthService();
      this.authMaintenance = new AuthMaintenanceScheduler({
        cleanupExpiredSessions: () => authService.cleanupExpiredSessions(),
        cleanupExpiredEmailTokens: () =>
          authService.cleanupExpiredEmailTokens(),
        cleanupStaleLoginAttempts: () =>
          authService.cleanupStaleLoginAttempts(),
        logger,
      });
      this.authMaintenance.start();
      logger.info('Auth maintenance sweeps scheduled');
    } catch (error) {
      logger.warn('Could not start auth maintenance sweeps:', error);
      this.authMaintenance = null;
    }
  }

  /**
   * Resolve the realtime server for the records router's snapshot route.
   *
   * Returns (in priority order): the test override, else the real in-process
   * server IF it actually started listening, else null. A constructed-but-not-
   * listening server (e.g. failed on a port clash) resolves to null so the
   * endpoint reports a graceful no-op instead of touching a dead server.
   */
  private resolveRealtimeServer(): RealtimeServerLike | null {
    if (this.realtimeServerOverride) {
      return this.realtimeServerOverride;
    }
    if (this.realtimeServer && this.realtimeStarted) {
      return this.realtimeServer;
    }
    return null;
  }

  /**
   * Inject a RealtimeServerLike stub for tests (the API test harness calls
   * initialize() but not start(), so the real WS server never runs). Passing
   * null clears the override.
   */
  setRealtimeServerForTesting(server: RealtimeServerLike | null): void {
    this.realtimeServerOverride = server;
  }

  async shutdown(): Promise<void> {
    // Stop realtime first (close WS connections, flush final snapshots) so it
    // can persist using core services before core's database closes. A realtime
    // shutdown error must not block core shutdown.
    if (this.realtimeServer) {
      try {
        await this.realtimeServer.shutdown();
      } catch (error) {
        logger.warn('Error shutting down realtime server:', error);
      }
      this.realtimeServer = null;
      this.realtimeStarted = false;
    }

    // Stop the transcription worker's poll loop before core's database closes.
    if (this.transcriptionWorker) {
      try {
        this.transcriptionWorker.stop();
      } catch (error) {
        logger.warn('Error stopping transcription worker:', error);
      }
      this.transcriptionWorker = null;
    }

    // Stop broadcast-box background work (the enrollment-cleanup timer) before
    // core's database closes.
    if (this.broadcastBox) {
      try {
        this.broadcastBox.stop();
      } catch (error) {
        logger.warn('Error stopping broadcast-box:', error);
      }
      this.broadcastBox = null;
    }

    if (this.healthMonitor) {
      this.healthMonitor.stop();
    }

    // Stop the auth maintenance interval before core's database closes, so a
    // sweep can never fire against a closed connection.
    if (this.authMaintenance) {
      try {
        this.authMaintenance.stop();
      } catch (error) {
        logger.warn('Error stopping auth maintenance:', error);
      }
      this.authMaintenance = null;
    }

    if (this.civicPress) {
      await this.civicPress.shutdown();
    }
    logger.info('CivicPress API server shutdown complete');
  }

  getApp(): express.Application {
    return this.app;
  }

  // Expose CivicPress core instance for testing
  getCivicPress(): CivicPress | null {
    return this.civicPress;
  }
}

// Start server if this file is run directly
// ES module equivalent of require.main === module
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
// Check if this file is being run directly (not imported)
// Compare normalized paths to handle different path formats
const isMainModule =
  process.argv[1] &&
  fileURLToPath(import.meta.url) ===
    fileURLToPath(
      process.argv[1].startsWith('file://')
        ? process.argv[1]
        : `file://${process.argv[1]}`
    );

if (isMainModule) {
  // Use CentralConfigManager to get both data directory and database config
  // CentralConfigManager is already imported at the top of the file
  const dataDir = CentralConfigManager.getDataDir();
  const port = parseInt(process.env.PORT || '3000');

  const api = new CivicPressAPI(port);

  // Log-and-survive unhandled rejections; log-and-exit (supervisor restarts)
  // on an uncaught exception. Without this one floating promise killed the
  // whole server. See process-safety.ts.
  const stop = shutdownOnce(() => api.shutdown());
  installProcessSafetyNet({ logger, shutdown: stop });

  // Graceful shutdown handlers. Clearing the run marker is what tells the next
  // boot this one ended cleanly (P0-E unclean-boot alert); every other way out
  // (uncaught exception, failed shutdown, kill -9, OOM, power cut) leaves it
  // behind. The process always exits, even when shutdown throws or hangs.
  installSignalShutdown({
    logger,
    shutdown: stop,
    onClean: () => {
      const marker = api.getRunMarkerPath();
      if (marker) clearRunMarker(marker);
    },
  });

  // Under `civic serve`: stop with the supervisor (an orphan would keep the
  // port and serve an old build). See watchParent.
  const servePid = parseInt(process.env.CIVIC_SERVE_PARENT_PID || '', 10);
  if (Number.isInteger(servePid) && servePid > 1) {
    watchParent({ parentPid: servePid, logger });
  }

  api
    .initialize(dataDir)
    .then(() => api.armUncleanBootCheck())
    .then(() => api.start())
    .then(() => {
      logger.info('CivicPress API server started');
    })
    .catch((error) => {
      logger.error('Failed to start CivicPress API server:', error);
      process.exit(1);
    });
}
// Test comment for watch
