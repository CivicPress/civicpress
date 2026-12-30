/**
 * In-process transcription bootstrap (BroadcastBox W2).
 *
 * The optional transcription worker runs IN-PROCESS with the API — the same
 * pattern as the realtime server (see realtime-bootstrap.ts) — started by
 * CivicPressAPI.start() after the HTTP listener. It is:
 *   - config-gated: `transcription.enabled` (plus a TRANSCRIPTION_ENABLED env opt-out);
 *   - availability-gated: the engine's `available()` must pass (else idle);
 *   - crash-safe: any failure is logged and swallowed so it NEVER takes down the
 *     API, and the recording is unaffected (graceful degradation).
 *
 * This module is the single place the API takes a runtime dependency on
 * `@civicpress/transcription` (mirrors realtime-bootstrap.ts for @civicpress/realtime).
 *
 * NOTE: a first-class `civic start` CLI command is deferred to the deployment /
 * easy-install phase; today "civic start" = the API server boot, so starting the
 * worker here IS the civic-start launcher.
 */

import * as path from 'node:path';
import { resolveSystemDataDir, type CivicPress, type Logger } from '@civicpress/core';
import {
  CloudUuidStorageService,
  initializeStorageService,
} from '@civicpress/storage';
import {
  CoreRecordsGateway,
  FileTranscriptCheckpointStore,
  TranscriptionWorker,
  createEngine,
  normalizeTranscriptionConfig,
  type BlobStore,
  type RecordStore,
  type TranscriptionEngine,
  type TranscriptionAlertNotifier,
  type MediaJobsPort,
  type TranscriptCheckpointStore,
} from '@civicpress/transcription';

/** Outcome of attempting to start the in-process transcription worker. */
export interface TranscriptionStartResult {
  /** The running worker, or null if disabled / engine unavailable / failed. */
  worker: TranscriptionWorker | null;
  /** True when the worker poll loop was started. */
  started: boolean;
}

export interface TranscriptionStartOptions {
  /** Hard on/off (env opt-out). When false, the worker is not started. */
  enabled?: boolean;
  /** Test override: inject an engine instead of building one from config. */
  engine?: TranscriptionEngine;
  /** Test override: inject a blob store instead of resolving the storage service. */
  storage?: BlobStore;
}

/**
 * Construct + start the in-process transcription worker from the API's existing
 * core services. Never throws — every failure path returns
 * `{ worker: null, started: false }` and logs.
 */
export async function startInProcessTranscription(
  civicPress: CivicPress,
  rawConfig: Record<string, unknown> | undefined,
  logger: Logger,
  options: TranscriptionStartOptions = {}
): Promise<TranscriptionStartResult> {
  const config = normalizeTranscriptionConfig(rawConfig);
  const enabled = (options.enabled ?? true) && config.enabled;
  if (!enabled) {
    logger.info(
      'Transcription worker disabled (config/env); skipping in-process start'
    );
    return { worker: null, started: false };
  }

  // Engine availability gate — graceful degradation: if the engine (e.g.
  // whisper.cpp binary/model) is unavailable, the worker stays idle and the A/V
  // remains public.
  const engine = options.engine ?? createEngine(config, logger);
  let available = false;
  try {
    available = await engine.available();
  } catch (error) {
    logger.error(
      'Transcription: engine availability probe threw; skipping:',
      error
    );
    return { worker: null, started: false };
  }
  if (!available) {
    logger.warn(
      `Transcription engine '${engine.name}' unavailable; worker idle (recording unaffected)`
    );
    return { worker: null, started: false };
  }

  // Storage (A/V fetch) + records gateway, from the core services the API holds.
  let storage: BlobStore;
  try {
    if (options.storage) {
      storage = options.storage;
    } else {
      const service =
        civicPress.getService<CloudUuidStorageService>('storage');
      await initializeStorageService(service);
      storage = service;
    }
  } catch (error) {
    logger.error('Transcription: storage service unavailable; skipping:', error);
    return { worker: null, started: false };
  }

  const gateway = new CoreRecordsGateway({
    // The real RecordManager satisfies RecordStore structurally; the service
    // package stays @civicpress/core-free, so cast at this wiring boundary.
    records: civicPress.getRecordManager() as unknown as RecordStore,
    storage,
    logger,
  });
  const worker = new TranscriptionWorker({
    records: gateway,
    engine,
    logger,
    language: config.language,
    leadPadS: config.leadPadS,
    trailPadS: config.trailPadS,
    // P0-E: a session that keeps failing is raised in the operator inbox.
    notifier: resolveOperatorNotifier(civicPress, logger),
    // P1-C: the shared heavy-job slot + back-off (broadcast-box registers
    // the queue after this worker starts, so it is resolved per cycle),
    // and the transcript checkpoint that survives a failed write-back.
    jobs: () => resolveMediaJobs(civicPress),
    checkpoints: resolveCheckpointStore(civicPress, logger),
  });

  // Fire-and-forget the poll loop; a loop error must not reject start().
  void worker.start(config.pollIntervalMs).catch((error) => {
    logger.error('Transcription worker loop terminated unexpectedly:', error);
  });
  logger.info(
    `In-process transcription worker started (engine=${engine.name}, language=${config.language}, poll=${config.pollIntervalMs}ms)`
  );
  return { worker, started: true };
}

/** The operator inbox, or null (alerts off) when core has none. */
function resolveOperatorNotifier(
  civicPress: CivicPress,
  logger: Logger
): TranscriptionAlertNotifier | null {
  try {
    const notifier = civicPress.getOperatorNotifier?.();
    return notifier ?? null;
  } catch (error) {
    logger.warn(
      'Transcription: operator notifier unavailable; failure alerts are off:',
      error
    );
    return null;
  }
}

/**
 * The broadcast-box media-job queue as the worker's port, or null when the
 * module is not mounted (the worker then runs as before).
 */
function resolveMediaJobs(civicPress: CivicPress): MediaJobsPort | null {
  const container = civicPress.getContainer();
  if (!container.isRegistered('broadcastBoxMediaJobs')) return null;
  const queue = container.resolve<MediaJobsPort>('broadcastBoxMediaJobs');
  return {
    claim: (kind, recordId, subject, options) =>
      queue.claim(kind, recordId, subject, options),
    rearm: (recordId, kind) =>
      queue.rearm ? queue.rearm(recordId, kind) : Promise.resolve(0),
    redactionEnabled: () =>
      container.isRegistered('broadcastBoxRedactionWorker'),
  };
}

/**
 * Checkpoints live under the instance's system data dir, outside the `tmp/`
 * tree the temp sweeper empties. Null (no checkpoints) when it cannot be
 * resolved.
 */
function resolveCheckpointStore(
  civicPress: CivicPress,
  logger: Logger
): TranscriptCheckpointStore | null {
  try {
    const config = civicPress.getService<{
      dataDir: string;
      systemDataDir?: string;
    }>('config');
    return new FileTranscriptCheckpointStore(
      path.join(resolveSystemDataDir(config), 'media-jobs', 'transcripts')
    );
  } catch (error) {
    logger.warn('Transcription: no checkpoint directory; write-back failures recompute:', error);
    return null;
  }
}
