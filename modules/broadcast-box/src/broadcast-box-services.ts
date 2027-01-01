import { runMigrationFile } from './storage/migration-runner.js';
import { resolveSystemDataDir } from '@civicpress/core';
/**
 * Broadcast Box Module Service Registration
 *
 * Registers all broadcast-box services in the DI container
 */

import path from 'path';
import { fileURLToPath } from 'url';
import type {
  ServiceContainer,
  CivicPressConfig,
  Logger,
  DatabaseService,
  SecretsManager,
  RecordManager,
  HookSystem,
  WorkflowEngine,
} from '@civicpress/core';
import type { RoomManager, RealtimeServer } from '@civicpress/realtime';
// @ts-ignore - @civicpress/storage may not be available in all environments
import type { CloudUuidStorageService } from '@civicpress/storage';
import { createDeviceRoomFactory } from './rooms/device-room.js';
import { createDeviceRoomHandler } from './realtime/device-room-handler.js';
import { DeviceManager } from './services/device-manager.js';
import { DeviceAuthService } from './services/device-auth.js';
import { EnrollmentCleanupService } from './services/enrollment-cleanup.js';
import { EnrollmentCodeModel } from './models/enrollment-code.js';
import { DeviceTokenDenylist } from './services/device-token-denylist.js';
import { ControlPageWatch } from './services/control-page-watch.js';
import { DeviceConnectionTracker } from './services/device-connection-tracker.js';
import { DeviceCommandService } from './services/device-command-service.js';
import { SessionController } from './services/session-controller.js';
import { UploadProcessor } from './services/upload-processor.js';
import { TempSweeper, type SweeperStorage } from './services/temp-sweeper.js';
import { UploadJobModel } from './models/upload-job.js';
import { RedactionWorker } from './services/redaction-worker.js';
import { PublishedClosedPartsSweep } from './services/published-closed-parts.js';
import { FfmpegMediaProcessor } from './services/redaction-ffmpeg.js';
import { MediaJobQueue } from './services/media-jobs.js';
import { DeviceEventModel } from './models/device-event.js';
import { BroadcastSessionModel } from './models/broadcast-session.js';
import {
  RecordingStatusService,
  lazyRecordingStatusNotifier,
  type RecordingStatusNotifier,
} from './services/recording-status.js';
import { DisplaySettingsModel } from './models/display-settings.js';
import { DisplayImageStore } from './services/display-image.js';
import { DisplayService } from './services/display-service.js';
import { ProtocolHandler } from './websocket/protocol.js';
import {
  BroadcastBoxAlerts,
  type AlertNotifier,
} from './services/operator-alerts.js';
import { BroadcastBoxWorkflowTriggers } from './workflows/triggers.js';
import {
  RecordingLinkReconciler,
  linkReconcileEnabled,
} from './services/link-reconciler.js';
import { BroadcastBoxWorkflowActions } from './workflows/actions.js';

/**
 * Register broadcast-box services in the DI container
 *
 * Follows the same pattern as storage and realtime modules
 */
export async function registerBroadcastBoxServices(
  container: ServiceContainer,
  config: CivicPressConfig
): Promise<void> {
  const logger = container.resolve<Logger>('logger');

  // Get room manager from realtime module to register device room type
  // This is optional - if realtime module isn't available, we skip room registration
  try {
    const roomManager = container.resolve<RoomManager>('realtimeRoomManager');
    if (roomManager) {
      try {
        const realtimeServer = container.resolve<any>('realtimeServer');
        if (realtimeServer) {
          // Register device room type factory
          const deviceRoomFactory = createDeviceRoomFactory(
            logger,
            realtimeServer
          );
          roomManager.registerRoomType('device', deviceRoomFactory);

          logger.info('Broadcast box device room type registered', {
            operation: 'broadcast-box:services:registered',
          });
        } else {
          logger.warn(
            'RealtimeServer not found, device room type not registered',
            {
              operation: 'broadcast-box:services:warning',
            }
          );
        }
      } catch (e: any) {
        logger.warn(
          'RealtimeServer not available, device room type not registered',
          {
            operation: 'broadcast-box:services:warning',
          }
        );
      }
    }
  } catch (e: any) {
    // RoomManager not available - that's okay, realtime module is optional
    logger.warn('RoomManager not available, device room type not registered', {
      operation: 'broadcast-box:services:warning',
    });
  }

  // Run database migrations first
  const db = container.resolve<DatabaseService>('database');
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);

  // Try multiple paths: dist (production), src (development), or project root
  const fs = await import('fs');

  // Determine if we're in dist or src based on __dirname
  // If __dirname contains 'dist', we're running from compiled code
  // If __dirname contains 'src', we're running from source (tsx/ts-node)
  const isDist = __dirname.includes('dist');

  // Get migrations directory path
  let migrationsDir: string | null = null;

  if (isDist) {
    // Running from dist/broadcast-box-services.js
    // dist/ -> src/storage/migrations/
    const srcPath = path.join(__dirname, '..', 'src', 'storage', 'migrations');
    if (fs.existsSync(srcPath)) {
      migrationsDir = srcPath;
    }
  } else {
    // Running from src (development with tsx/ts-node)
    // src/ -> src/storage/migrations/
    const srcPath = path.join(__dirname, 'storage', 'migrations');
    if (fs.existsSync(srcPath)) {
      migrationsDir = srcPath;
    }
  }

  // Fallback: try project root relative path
  if (!migrationsDir) {
    const projectRootPath = path.join(
      process.cwd(),
      'modules',
      'broadcast-box',
      'src',
      'storage',
      'migrations'
    );
    if (fs.existsSync(projectRootPath)) {
      migrationsDir = projectRootPath;
    }
  }

  // Helper function to execute a migration file (storage/migration-runner)
  const executeMigration = (
    migrationPath: string,
    migrationName: string
  ): Promise<void> =>
    runMigrationFile(db, migrationPath, migrationName, logger);

  // Run migrations in order
  try {
    if (!migrationsDir) {
      logger.warn(
        `Broadcast Box migrations directory not found. __dirname: ${__dirname}, isDist: ${isDist}, cwd: ${process.cwd()}`
      );
    } else {
      // Migration 001: Initial schema
      const migration001 = path.join(migrationsDir, '001_initial_schema.sql');
      await executeMigration(migration001, '001_initial_schema');

      // Migration 002: Enrollment codes
      const migration002 = path.join(migrationsDir, '002_enrollment_codes.sql');
      await executeMigration(migration002, '002_enrollment_codes');

      // Migration 003: Active sources and PiP configuration
      const migration003 = path.join(
        migrationsDir,
        '003_add_active_sources_pip.sql'
      );
      await executeMigration(migration003, '003_add_active_sources_pip');

      // Migration 004: Device manifest-signing public key (FA-BB-001)
      const migration004 = path.join(
        migrationsDir,
        '004_add_device_public_key.sql'
      );
      await executeMigration(migration004, '004_add_device_public_key');

      // Migration 005: Device-token revocation denylist (FA-BB-006)
      const migration005 = path.join(
        migrationsDir,
        '005_revoked_device_tokens.sql'
      );
      await executeMigration(migration005, '005_revoked_device_tokens');

      // Migration 006: Scrub historical RTMP stream keys (FA-BB-009)
      const migration006 = path.join(
        migrationsDir,
        '006_redact_persisted_stream_keys.sql'
      );
      await executeMigration(migration006, '006_redact_persisted_stream_keys');

      // Migration 007: resumable uploads, finalize lease (resilience P1-A)
      await executeMigration(
        path.join(migrationsDir, '007_upload_resume.sql'),
        '007_upload_resume'
      );

      // Migration 008: Durable media-job queue (resilience P1-C)
      await executeMigration(
        path.join(migrationsDir, '008_media_jobs.sql'),
        '008_media_jobs'
      );

      // Migration 009: declared chunk layout + running byte total (P2)
      await executeMigration(
        path.join(migrationsDir, '009_chunk_layout.sql'),
        '009_chunk_layout'
      );

      // Migration 010: room screen settings
      await executeMigration(
        path.join(migrationsDir, '010_display_settings.sql'),
        '010_display_settings'
      );

      // Migration 011: what a device last said of its control page
      await executeMigration(
        path.join(migrationsDir, '011_last_control.sql'),
        '011_last_control'
      );

      logger.info('Broadcast Box database migrations completed');
    }
  } catch (migrationError: any) {
    logger.warn(
      `Failed to run Broadcast Box migrations: ${migrationError?.message || 'unknown'}`
    );
    // Continue anyway - tables might already exist
  }

  // Register DeviceManager as singleton
  container.singleton('broadcastBoxDeviceManager', (c: ServiceContainer) => {
    const logger = c.resolve<Logger>('logger');
    const db = c.resolve<DatabaseService>('database');
    return new DeviceManager(db, logger);
  });

  // Register DeviceAuthService as singleton
  container.singleton('broadcastBoxDeviceAuth', (c: ServiceContainer) => {
    const logger = c.resolve<Logger>('logger');
    const secretsManager = c.resolve<SecretsManager>('secretsManager');
    const db = c.resolve<DatabaseService>('database');
    // FA-BB-006: token-level revocation (jti denylist).
    const denylist = new DeviceTokenDenylist(db, logger);
    return new DeviceAuthService(logger, secretsManager, denylist);
  });

  // Register DeviceConnectionTracker as singleton
  container.singleton(
    'broadcastBoxConnectionTracker',
    (c: ServiceContainer) => {
      const logger = c.resolve<Logger>('logger');
      const db = c.resolve<DatabaseService>('database');
      const deviceManager = c.resolve<DeviceManager>(
        'broadcastBoxDeviceManager'
      );
      const deviceEventModel = new DeviceEventModel(db, logger);
      const tracker = new DeviceConnectionTracker(
        deviceManager,
        deviceEventModel,
        logger
      );
      const controlPages = new ControlPageWatch(deviceManager, () =>
        c.resolve<BroadcastBoxAlerts>('broadcastBoxAlerts')
      );
      tracker.setControlListener(
        (deviceId, control) => void controlPages.note(deviceId, control)
      );
      // P2 contract section 4: a revoked device's open sockets are closed
      // (4003 TOKEN_REVOKED) at once; the reaper's sweep catches the rest.
      if (typeof deviceManager.onDeviceRevoked === 'function') {
        deviceManager.onDeviceRevoked((device) => {
          tracker.closeRevokedDevice(device.id, 'TOKEN_REVOKED');
        });
      }
      return tracker;
    }
  );

  // Start the connection tracker's health monitor + stale-connection reaper.
  // The singleton is lazy, so resolve it here to bring it (and its timers)
  // to life; without this a device that dropped uncleanly stayed
  // connected=true and blocked new sessions. stopBroadcastBox() stops it.
  try {
    const tracker = container.resolve<DeviceConnectionTracker>(
      'broadcastBoxConnectionTracker'
    );
    tracker.start();
    logger.info('Device connection tracker started (health monitor + reaper)', {
      operation: 'broadcast-box:connection:tracker:started',
    });
  } catch (error) {
    logger.warn('Failed to start device connection tracker', {
      operation: 'broadcast-box:connection:tracker:start',
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Register ProtocolHandler as singleton
  container.singleton('broadcastBoxProtocol', (c: ServiceContainer) => {
    const logger = c.resolve<Logger>('logger');
    return new ProtocolHandler(logger);
  });

  // Register DeviceCommandService as singleton
  // Note: RoomManager resolution is lazy - resolved on first use, not during registration
  // This allows realtime server to initialize after broadcast-box services are registered
  container.singleton(
    'broadcastBoxDeviceCommandService',
    (c: ServiceContainer) => {
      const logger = c.resolve<Logger>('logger');
      const protocol = c.resolve<ProtocolHandler>('broadcastBoxProtocol');
      const connectionTracker = c.resolve<DeviceConnectionTracker>(
        'broadcastBoxConnectionTracker'
      );
      const deviceManager = c.resolve<DeviceManager>(
        'broadcastBoxDeviceManager'
      );
      // Get database service to create DeviceEventModel
      const db = c.resolve<DatabaseService>('database');
      const deviceEventModel = new DeviceEventModel(db, logger);

      // RoomManager will be resolved lazily on first use via container
      // This allows realtime server to initialize after service registration
      // Note: RoomManager may not be available during registration, which is expected
      // It will be resolved when DeviceCommandService.executeCommand() is first called
      const containerRef = c;

      return new DeviceCommandService(
        protocol,
        connectionTracker,
        deviceEventModel,
        deviceManager,
        logger,
        containerRef, // Pass container for lazy resolution
        new BroadcastSessionModel(db, logger)
      );
    }
  );

  // Room screen: settings, background images, and sending them to the boxes.
  container.singleton('broadcastBoxDisplay', (c: ServiceContainer) => {
    return new DisplayService({
      settings: new DisplaySettingsModel(
        c.resolve<DatabaseService>('database')
      ),
      images: new DisplayImageStore(
        path.join(
          resolveSystemDataDir(config),
          'broadcast-box',
          'display-images'
        )
      ),
      devices: c.resolve<DeviceManager>('broadcastBoxDeviceManager'),
      tracker: c.resolve<DeviceConnectionTracker>(
        'broadcastBoxConnectionTracker'
      ),
      commands: c.resolve<DeviceCommandService>(
        'broadcastBoxDeviceCommandService'
      ),
    });
  });

  // Operator inbox alerts for the recording path (P0-E). The notifier is
  // resolved on each alert, so registration order cannot switch alerts off.
  container.singleton('broadcastBoxAlerts', (c: ServiceContainer) => {
    let warned = false;
    return new BroadcastBoxAlerts(() => {
      try {
        return c.resolve<AlertNotifier>('operatorNotifier');
      } catch {
        if (!warned) {
          warned = true;
          c.resolve<Logger>('logger').warn(
            'Operator notifier unavailable: broadcast-box alerts are off',
            { operation: 'broadcast-box:alerts:no-notifier' }
          );
        }
        return null;
      }
    });
  });

  // Register SessionController as singleton
  container.singleton(
    'broadcastBoxSessionController',
    (c: ServiceContainer) => {
      const logger = c.resolve<Logger>('logger');
      const deviceManager = c.resolve<DeviceManager>(
        'broadcastBoxDeviceManager'
      );
      const connectionTracker = c.resolve<DeviceConnectionTracker>(
        'broadcastBoxConnectionTracker'
      );
      // RoomManager is optional - try to resolve it, but allow it to be null
      let roomManager: RoomManager | null = null;
      try {
        roomManager = c.resolve<RoomManager>('realtimeRoomManager');
      } catch (e: any) {
        // RoomManager not available - that's okay, realtime module is optional
        logger.warn(
          'RoomManager not available for SessionController, continuing without it'
        );
      }
      const protocol = c.resolve<ProtocolHandler>('broadcastBoxProtocol');
      const recordManager = c.resolve<RecordManager>('recordManager');
      const db = c.resolve<DatabaseService>('database');
      // FA-BB-008: ack-gate start_session through the command service so the
      // session only reaches 'recording' once the device confirms it.
      const deviceCommandService = c.resolve<DeviceCommandService>(
        'broadcastBoxDeviceCommandService'
      );
      return new SessionController(
        deviceManager,
        connectionTracker,
        roomManager,
        protocol,
        recordManager,
        db,
        logger,
        deviceCommandService,
        c.resolve<BroadcastBoxAlerts>('broadcastBoxAlerts')
      );
    }
  );

  // Recording delivery status (P0-D): device `protocol` flags, outbox
  // `recording.status`, `upload.failed`, and the "recording not confirmed"
  // operator alerts.
  container.singleton('broadcastBoxRecordingStatus', (c: ServiceContainer) => {
    const logger = c.resolve<Logger>('logger');
    const db = c.resolve<DatabaseService>('database');
    // Resolved on use (and re-tried until it succeeds), so registration
    // order or one transient miss cannot switch alerts off.
    const notifier = lazyRecordingStatusNotifier(
      () => c.resolve<RecordingStatusNotifier>('operatorNotifier'),
      () =>
        logger.warn(
          'Operator notifier unavailable: recording delivery alert not written (will retry)',
          { operation: 'broadcast-box:recording-status:no-notifier' }
        )
    );
    return new RecordingStatusService({
      sessions: new BroadcastSessionModel(db, logger),
      devices: c.resolve<DeviceManager>('broadcastBoxDeviceManager'),
      tracker: c.resolve<DeviceConnectionTracker>(
        'broadcastBoxConnectionTracker'
      ),
      notifier,
      events: new DeviceEventModel(db, logger),
      logger,
    });
  });

  // Register UploadProcessor as singleton
  container.singleton('broadcastBoxUploadProcessor', (c: ServiceContainer) => {
    const logger = c.resolve<Logger>('logger');
    const db = c.resolve<DatabaseService>('database');
    const storageService = c.resolve<CloudUuidStorageService>('storage');

    // Determine system data directory
    const systemDataDir = resolveSystemDataDir(config);

    // Hooks drive upload→record linking; may not be registered yet — optional.
    let hookSystem: HookSystem | undefined;
    try {
      hookSystem = c.resolve<HookSystem>('hooks');
    } catch {
      // Hooks unavailable; finalizeUpload skips the recording-complete emit.
    }

    const processor = new UploadProcessor(
      db,
      storageService,
      systemDataDir,
      logger,
      hookSystem,
      c.resolve<BroadcastBoxAlerts>('broadcastBoxAlerts'),
      // P1-G: track links only when the reconciler that retries them runs.
      { trackLinks: linkReconcileEnabled() }
    );

    // Initialize uploads directory
    processor.initialize().catch((error) => {
      logger.warn('Failed to initialize upload processor', {
        operation: 'broadcast-box:upload-processor:init-warning',
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return processor;
  });

  // P1-A: re-run finalizes a crash left `processing` with an expired lease
  // (shortly after boot, then every minute). Unref'd timers.
  if (process.env.BROADCAST_BOX_UPLOAD_RECOVERY_ENABLED !== 'false') {
    try {
      const processor = container.resolve<UploadProcessor>(
        'broadcastBoxUploadProcessor'
      );
      processor.startRecovery();
      container.registerInstance('broadcastBoxUploadRecovery', {
        stop: () => processor.stopRecovery(),
      });
    } catch (error) {
      logger.warn('Failed to start upload finalize recovery', {
        operation: 'broadcast-box:upload:recovery-start-failed',
        error,
      });
    }
  }

  // Boot + hourly sweep of stale scratch files (failed/abandoned upload dirs,
  // redaction/transcription work dirs a crash left, interrupted storage
  // temp writes) and a daily DRY-RUN storage orphan report. Before this nothing
  // ever reclaimed them, so each failure made the next ENOSPC more likely.
  if (process.env.BROADCAST_BOX_TEMP_SWEEP_ENABLED !== 'false') {
    try {
      let storage: CloudUuidStorageService | null = null;
      try {
        storage = container.resolve<CloudUuidStorageService>('storage');
      } catch {
        // storage unavailable: no storage-temp sweep / orphan report
      }
      const sweeper = new TempSweeper({
        uploadsDir: path.join(resolveSystemDataDir(config), 'tmp', 'uploads'),
        uploads: new UploadJobModel(db, logger),
        storage: storage as unknown as SweeperStorage | null,
      });
      sweeper.start();
      container.registerInstance('broadcastBoxTempSweeper', sweeper);
    } catch (error) {
      logger.warn('Failed to start the temp sweeper', {
        operation: 'broadcast-box:temp-sweeper:start-failed',
        error,
      });
    }
  }

  // Sweep for stopped recordings still not confirmed (warn 1 h, critical
  // 24 h). Unref'd timers; stopped with the other background services.
  if (process.env.BROADCAST_BOX_RECORDING_SWEEP_ENABLED !== 'false') {
    try {
      const recordingStatus = container.resolve<RecordingStatusService>(
        'broadcastBoxRecordingStatus'
      );
      recordingStatus.start();
    } catch (error) {
      logger.warn('Failed to start the unconfirmed-recording sweep', {
        operation: 'broadcast-box:recording-status:start-failed',
        error,
      });
    }
  }

  // Sweep for `stopping` sessions of cmd_dedupe devices with no device report
  // for 6 h (P0 contract section 7): one operator alert each, then the
  // operator may abandon them. Unref'd timers.
  if (process.env.BROADCAST_BOX_STOPPING_SWEEP_ENABLED !== 'false') {
    try {
      const controller = container.resolve<SessionController>(
        'broadcastBoxSessionController'
      );
      controller.startStuckStoppingSweep();
      container.registerInstance('broadcastBoxStoppingSweep', {
        stop: () => controller.stopStuckStoppingSweep(),
      });
    } catch (error) {
      logger.warn('Failed to start the stuck-stopping sweep', {
        operation: 'broadcast-box:session:stuck-sweep-start-failed',
        error,
      });
    }
  }

  // Broadcasts of closed sessions not proven ended before a restart. The rows
  // are read now; its timers are unref'd.
  try {
    const controller = container.resolve<SessionController>(
      'broadcastBoxSessionController'
    );
    controller.startBroadcastWatch();
    container.registerInstance('broadcastBoxBroadcastWatch', {
      stop: () => controller.stopBroadcastWatch(),
    });
  } catch (error) {
    logger.warn('Failed to watch for broadcasts that are still ending', {
      operation: 'broadcast-box:session:broadcast-watch-start-failed',
      error,
    });
  }

  // Manually published recordings with a declared closed part: taken offline
  // and made again. Runs whether or not the redaction worker does.
  try {
    const storage = container.resolve<CloudUuidStorageService>('storage');
    container
      .resolve<SessionController>('broadcastBoxSessionController')
      .setPublicFiles(storage as any);
    const closedParts = new PublishedClosedPartsSweep({
      records: container.resolve<RecordManager>('recordManager') as any,
      storage: storage as any,
      alerts: container.resolve<BroadcastBoxAlerts>('broadcastBoxAlerts'),
    });
    closedParts.start();
    container.registerInstance('broadcastBoxClosedPartsSweep', closedParts);
  } catch (error) {
    logger.warn('Failed to start the check of published closed parts', {
      operation: 'broadcast-box:closed-parts:start-failed',
      error,
    });
  }

  // P1-C: the media-job queue exists whenever the module mounts, so the
  // transcription worker gets the slot/back-off even with redaction off.
  const mediaJobs = resolveMediaJobs(container, logger);
  try {
    container
      .resolve<SessionController>('broadcastBoxSessionController')
      .setMediaJobs(mediaJobs);
  } catch {
    // no SessionController: the staff transcription Retry is unavailable
  }

  // P2 section 5 (review L2): a device-reported resume the server did not
  // see acked still raises bb:recording-resumed.
  try {
    const controller = container.resolve<SessionController>(
      'broadcastBoxSessionController'
    );
    container
      .resolve<RecordingStatusService>('broadcastBoxRecordingStatus')
      .setResumedListener((deviceId, sessionId, entry) =>
        controller.noteDeviceResumed(deviceId, sessionId, entry)
      );
  } catch {
    // either service missing: the ack path still raises it
  }

  // Register + start the FA-BB-002 redaction worker: the only path that makes
  // a recording publicly visible (verified blanked variant → public_file).
  // Gated by env (default on wherever broadcast-box mounts); ffmpeg-missing
  // just idles the worker, so registration is safe on any host.
  if (process.env.BROADCAST_BOX_REDACTION_ENABLED !== 'false') {
    try {
      const recordManager = container.resolve<RecordManager>('recordManager');
      const storageService =
        container.resolve<CloudUuidStorageService>('storage');
      const pollMsRaw = Number(process.env.BROADCAST_BOX_REDACTION_POLL_MS);
      const pollIntervalMs =
        Number.isFinite(pollMsRaw) && pollMsRaw > 0 ? pollMsRaw : 15_000;

      const redactionWorker = new RedactionWorker({
        records: recordManager as any,
        storage: storageService as any,
        media: new FfmpegMediaProcessor({ logger }),
        logger,
        alerts: container.resolve<BroadcastBoxAlerts>('broadcastBoxAlerts'),
        jobs: resolveMediaJobs(container, logger) ?? undefined,
      });
      void redactionWorker.start(pollIntervalMs).catch((error) => {
        logger.error('Redaction worker loop terminated unexpectedly', {
          operation: 'broadcast-box:redaction:loop-terminated',
          error: error instanceof Error ? error.message : String(error),
        });
      });
      // Expose the running instance so the host can stop it on shutdown.
      container.registerInstance(
        'broadcastBoxRedactionWorker',
        redactionWorker
      );
      logger.info('Redaction worker registered and started', {
        operation: 'broadcast-box:redaction:registered',
        pollIntervalMs,
      });
    } catch (e: any) {
      // Storage/records unavailable → no uploads can land either; log + skip.
      logger.warn(
        'Failed to start redaction worker (recordings will not be published)',
        {
          operation: 'broadcast-box:redaction:registration-failed',
          error: e?.message || 'unknown',
        }
      );
    }
  }

  // Register EnrollmentCleanupService and start it
  try {
    const enrollmentCodeModel = new EnrollmentCodeModel(db, logger);
    const cleanupService = new EnrollmentCleanupService(
      enrollmentCodeModel,
      logger,
      60 * 60 * 1000 // Run cleanup every hour
    );

    // Start cleanup service
    cleanupService.start();

    // Expose the running instance so the host (e.g. the API bootstrap) can stop
    // its interval on shutdown — the timer is not unref'd, so without this it
    // would keep the event loop alive.
    container.registerInstance('broadcastBoxEnrollmentCleanup', cleanupService);

    logger.info('Enrollment cleanup service registered and started', {
      operation: 'broadcast-box:cleanup:registered',
    });
  } catch (e: any) {
    // Log warning but don't fail service registration - cleanup is non-critical
    logger.warn(
      'Failed to register enrollment cleanup service (non-critical)',
      {
        operation: 'broadcast-box:cleanup:registration-failed',
        error: e?.message || 'unknown',
        note: 'Enrollment codes will not be automatically cleaned up. Manual cleanup may be needed.',
      }
    );
  }

  // Register workflow triggers and actions
  // Note: These are registered directly after services are available
  // We use try-catch since these services might not be available yet
  try {
    const hookSystem = container.resolve<HookSystem>('hooks');
    const sessionController = container.resolve<SessionController>(
      'broadcastBoxSessionController'
    );
    const deviceManager = container.resolve<DeviceManager>(
      'broadcastBoxDeviceManager'
    );
    const uploadProcessor = container.resolve<UploadProcessor>(
      'broadcastBoxUploadProcessor'
    );

    // P1-G: links stored recordings with retry (hook first, then a boot
    // pass and a periodic sweep), completing the session only once linked.
    const alerts = container.resolve<BroadcastBoxAlerts>('broadcastBoxAlerts');
    const linkReconciler = new RecordingLinkReconciler(
      new UploadJobModel(
        container.resolve<DatabaseService>('database'),
        logger
      ),
      sessionController,
      logger,
      alerts
    );
    // Switched off: the hook links the pre-P1 way (alert at once, session
    // completed) instead of leaving a pending link nothing retries.
    const reconcile = linkReconcileEnabled();
    const triggers = new BroadcastBoxWorkflowTriggers(
      hookSystem,
      sessionController,
      deviceManager,
      uploadProcessor,
      logger,
      alerts,
      reconcile ? linkReconciler : undefined
    );
    triggers.registerTriggers();
    if (reconcile) {
      linkReconciler.start();
      container.registerInstance('broadcastBoxLinkReconciler', linkReconciler);
    }
  } catch (e: any) {
    logger.warn(
      'Failed to register Broadcast Box workflow triggers (hooks may not be available yet)',
      {
        operation: 'broadcast-box:workflows:triggers',
        error: e?.message || 'unknown',
      }
    );
  }

  try {
    const workflowEngine = container.resolve<WorkflowEngine>('workflow');
    const sessionController = container.resolve<SessionController>(
      'broadcastBoxSessionController'
    );
    const deviceManager = container.resolve<DeviceManager>(
      'broadcastBoxDeviceManager'
    );
    const uploadProcessor = container.resolve<UploadProcessor>(
      'broadcastBoxUploadProcessor'
    );

    const actions = new BroadcastBoxWorkflowActions(
      sessionController,
      deviceManager,
      uploadProcessor,
      logger
    );
    actions.registerActions(workflowEngine);
  } catch (e: any) {
    logger.warn(
      'Failed to register Broadcast Box workflow actions (workflow engine may not be available yet)',
      {
        operation: 'broadcast-box:workflows:actions',
        error: e?.message || 'unknown',
      }
    );
  }

  // Register device room handler with realtime server's handler registry
  // This is the new architecture - external modules register handlers instead of injecting services
  try {
    const realtimeServer = container.resolve<RealtimeServer>('realtimeServer');
    if (
      realtimeServer &&
      typeof realtimeServer.getHandlerRegistry === 'function'
    ) {
      const deviceAuth = container.resolve<DeviceAuthService>(
        'broadcastBoxDeviceAuth'
      );
      const deviceManager = container.resolve<DeviceManager>(
        'broadcastBoxDeviceManager'
      );
      const connectionTracker = container.resolve<DeviceConnectionTracker>(
        'broadcastBoxConnectionTracker'
      );
      const deviceCommandService = container.resolve<DeviceCommandService>(
        'broadcastBoxDeviceCommandService'
      );
      const authService = container.resolve<any>('authService');
      const db = container.resolve<DatabaseService>('database');
      const deviceEventModel = new DeviceEventModel(db, logger);

      const sessionController = container.resolve<SessionController>(
        'broadcastBoxSessionController'
      );

      let recordingStatus: RecordingStatusService | undefined;
      try {
        recordingStatus = container.resolve<RecordingStatusService>(
          'broadcastBoxRecordingStatus'
        );
      } catch {
        // without it the outbox events are logged and dropped
      }

      const deviceRoomHandler = createDeviceRoomHandler({
        deviceAuthService: deviceAuth,
        deviceManager,
        connectionTracker,
        deviceCommandService,
        deviceEventModel,
        authService,
        sessionController,
        recordingStatus,
        displayService: container.resolve<DisplayService>(
          'broadcastBoxDisplay'
        ),
        logger,
      });

      realtimeServer.registerRoomTypeHandler(deviceRoomHandler);

      // Revocation closes go through the realtime server's teardown (P2).
      if (typeof realtimeServer.revokeDeviceConnections === 'function') {
        connectionTracker.setConnectionCloser((deviceId, errorCode) =>
          realtimeServer.revokeDeviceConnections(deviceId, errorCode)
        );
      }

      logger.info('Device room handler registered with realtime server', {
        operation: 'broadcast-box:services:handler:registered',
        roomType: 'device',
      });
    }
  } catch (e: any) {
    // Handler registration failed — the realtime module may not be loaded.
    logger.debug(
      'Device room handler not registered (handler registry may not be available)',
      {
        operation: 'broadcast-box:services:handler:not-registered',
        error: e?.message || 'unknown',
      }
    );
  }
}

/**
 * The durable media-job queue (P1-C): one per process, registered as
 * `broadcastBoxMediaJobs` so the transcription worker (started by the API)
 * shares the same heavy-job slot. Boot recovery releases leases left by a
 * crashed process. Null when the database is unusable (workers then run
 * without the queue, as before).
 */
function resolveMediaJobs(
  container: ServiceContainer,
  logger: Logger
): MediaJobQueue | null {
  try {
    if (container.isRegistered('broadcastBoxMediaJobs')) {
      return container.resolve<MediaJobQueue>('broadcastBoxMediaJobs');
    }
    const queue = new MediaJobQueue(
      container.resolve<DatabaseService>('database'),
      { logger }
    );
    container.registerInstance('broadcastBoxMediaJobs', queue);
    void queue.recoverOnBoot().catch((error) => {
      logger.warn('Media-job boot recovery failed', {
        operation: 'broadcast-box:media-jobs:recover-failed',
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return queue;
  } catch (error) {
    logger.warn('Media-job queue unavailable; heavy jobs run unqueued', {
      operation: 'broadcast-box:media-jobs:unavailable',
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
