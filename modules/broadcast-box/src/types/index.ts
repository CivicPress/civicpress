/**
 * TypeScript Type Definitions for CivicPress Broadcast Box Module
 */

// Export error codes
export * from './errors.js';

// ============================================================================
// Device Types
// ============================================================================

export interface BroadcastDevice {
  id: string; // UUID
  organizationId: string;
  deviceUuid: string; // From Broadcast Box enrollment
  name: string;
  roomLocation?: string;
  status: DeviceStatus;
  capabilities: DeviceCapabilities;
  config: DeviceConfig;
  /**
   * Ed25519 public key (PEM/SPKI) registered at enrollment (FA-BB-001).
   * When present, the device's `session.manifest` MUST be signed by the
   * matching private key or it is dropped.
   */
  publicKey?: string;
  activeSources?: ActiveSources; // Currently active sources from status messages
  pipConfig?: PiPConfiguration; // Current PiP configuration from status messages
  /** What it last said of its control page, while that has a PIN. */
  lastControl?: LastControl;
  lastSeenAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** Kept of a device's reports about its control page. */
export interface LastControl {
  running: boolean;
  port: number;
  addresses: string[];
  /** The operators were told of these two. */
  wrongPins: boolean;
  notOpen: boolean;
}

export type DeviceStatus =
  | 'enrolled'
  | 'active'
  | 'suspended'
  | 'revoked'
  | 'decommissioned';

/**
 * Capture state of a device.
 * Maps to spec: idle, previewing, recording, previewing_and_recording.
 */
export type CaptureState =
  | 'idle'
  | 'previewing'
  | 'recording'
  | 'previewing_and_recording';

/**
 * Source information from status message protocol
 * Matches the protocol's active_sources structure
 */
export interface SourceInfo {
  id: number; // Numeric source ID (0, 1, 2, ...)
  identifier: string; // String identifier ("hdmi1", "hdmi2", "usb_camera", etc.)
  name?: string; // Human-readable name
  path?: string; // Device path (e.g., "/dev/video0")
  resolution?: [number, number]; // [width, height] for video sources
  framerate?: number; // FPS for video sources
  available?: boolean; // Whether source is currently available
}

/**
 * Active sources from status message
 */
export interface ActiveSources {
  video: SourceInfo | null; // Currently active video source
  audio: SourceInfo | null; // Currently active audio source
}

/**
 * Video source device information (legacy, for capabilities)
 */
export interface VideoSource {
  id: number; // Numeric device ID (from protocol)
  path?: string; // Device path (e.g., "/dev/video0")
  name: string; // Human-readable device name
  resolution?: [number, number]; // [width, height]
  framerate?: number; // Frames per second
  available: boolean; // Is device plugged in and working?
}

/**
 * Audio source device information (legacy, for capabilities)
 */
export interface AudioSource {
  id: number; // Numeric device ID (from protocol)
  name: string; // Human-readable device name
  channels?: number; // Number of audio channels
  sampleRate?: number; // Sample rate in Hz
  available: boolean; // Is device plugged in and working?
}

export interface DeviceCapabilities {
  // Legacy: String arrays for backward compatibility
  videoSources: string[];
  audioSources: string[];

  // New: Detailed source objects (from protocol)
  // Use SourceInfo instead of VideoSource/AudioSource to support identifier field
  videoSourceObjects?: SourceInfo[];
  audioSourceObjects?: SourceInfo[];

  pipSupported: boolean;
  /**
   * Full PiP capability specification (from `device.connected` payload.capabilities.pip).
   * This is richer than `pipSupported` and should be used for UI constraints.
   */
  pipCapabilities?: PiPCapabilities;

  /**
   * Audio mixing capability specification (from `device.connected` payload.capabilities.audio_mixing).
   */
  audioMixingCapabilities?: AudioMixingCapabilities;

  /**
   * Hardware encoding capability specification (from `device.connected` payload.capabilities.hardware_encoding).
   */
  hardwareEncodingCapabilities?: HardwareEncodingCapabilities;

  /**
   * Quality presets and defaults (from `device.connected` payload.capabilities.quality).
   */
  quality?: QualityCapabilities;

  /**
   * Streaming capability (from `device.connected` payload.capabilities.streaming).
   */
  streamingCapabilities?: StreamingCapabilities;

  maxResolution: string;
  maxFramerate?: number; // Maximum framerate supported
  encodingPresets?: EncodingPreset[]; // Available encoding presets
  hardwareEncoding?: boolean; // Hardware encoding support (from status messages)

  /**
   * Capability flags last advertised by the device (`payload.protocol` in
   * `device.connected` / status; P0 contract section 1), e.g.
   * `{ outbox: 1, cmd_dedupe: 1, capture_alert: 1 }`. Absent = legacy
   * firmware. Live gating should prefer the per-connection copy in the
   * connection tracker; this persisted copy serves offline checks.
   */
  protocol?: Record<string, number>;

  /**
   * Version of the room screen feature last advertised by the device
   * (`capabilities.display`). Absent or 0 = it has none.
   */
  display?: number;
}

export interface Size2D {
  width: number;
  height: number;
}

export interface PiPCapabilities {
  supported: boolean;
  maxSources?: number;
  supportedPositions?: Array<
    'top_left' | 'top_right' | 'bottom_left' | 'bottom_right' | 'center'
  >;
  minSize?: Size2D;
  maxSize?: Size2D;
}

export interface AudioMixingCapabilities {
  supported: boolean;
  maxInputs?: number;
}

export interface HardwareEncodingCapabilities {
  supported: boolean;
}

/**
 * Quality preset from device (capabilities.quality.presets).
 * Stored in camelCase for consistency with other capabilities.
 */
export interface QualityPreset {
  name: string;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
  resolution: [number, number];
  framerate: number;
}

/**
 * Default preset names per output type (capabilities.quality.defaults).
 */
export interface QualityDefaults {
  preview?: string;
  streaming?: string;
  recording?: string;
}

/**
 * Quality capability from device.connected (capabilities.quality).
 */
export interface QualityCapabilities {
  presets: QualityPreset[];
  defaults?: QualityDefaults;
}

/**
 * Streaming capability reported by device in device.connected capabilities.
 */
export interface StreamingCapabilities {
  supported: boolean;
  protocols?: string[];
  maxBitrateKbps?: number;
}

/**
 * Encoding preset configuration
 */
export interface EncodingPreset {
  name: 'low' | 'standard' | 'high';
  videoBitrate: number; // kbps
  audioBitrate: number; // kbps
  resolution: string; // e.g., "1920x1080"
  framerate: number; // FPS
}

export interface DeviceConfig {
  // Legacy: String source names
  defaultVideoSource?: string;
  defaultAudioSource?: string;

  // New: Numeric source IDs (from protocol)
  defaultVideoSourceId?: number;
  defaultAudioSourceId?: number;

  qualityPreset?: 'low' | 'standard' | 'high';
  autoStart?: boolean;

  // Advanced configuration options (from protocol)
  qualityPresets?: {
    low?: EncodingPresetConfig;
    standard?: EncodingPresetConfig;
    high?: EncodingPresetConfig;
  };
  network?: {
    bandwidthLimitMbps?: number;
    proxySupport?: boolean;
  };
  storage?: {
    bufferSizeLimit?: number;
    retentionRules?: any;
  };
  /** RTMP streaming destination (url/platform persisted after stream.configure; stream_key not stored) */
  streaming?: {
    url?: string;
    platform?: string;
  };
}

/**
 * Encoding preset configuration details
 */
export interface EncodingPresetConfig {
  videoBitrate: number; // kbps
  audioBitrate: number; // kbps
  resolution: string; // e.g., "1920x1080"
  framerate: number; // FPS
}

export interface DeviceConnection {
  deviceId: string;
  connected: boolean;
  endpoint?: 'cloud' | 'local';
  lastHeartbeat?: Date;
  state: DeviceState;
}

export interface DeviceState {
  status: 'idle' | 'recording' | 'encoding' | 'uploading';
  activeSessionId?: string;
  health: DeviceHealth;
}

export interface DeviceHealth {
  score: number; // 0-100
  status: 'healthy' | 'degraded' | 'unhealthy';
  metrics: {
    memoryPercent: number;
    cpuPercent: number;
    diskPercent: number;
  };
  networkConnected?: boolean; // Network connectivity status from status messages
}

// ============================================================================
// Session Types
// ============================================================================

export interface BroadcastSession {
  id: string; // UUID
  deviceId: string;
  civicpressSessionId: string; // Links to CivicPress session record
  status: SessionStatus;
  startedAt?: Date;
  stoppedAt?: Date;
  completedAt?: Date;
  error?: string;
  metadata: SessionMetadata;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Session status.
 *
 * Spec mapping:
 * - starting → pending (session requested, device preparing)
 * - capturing → recording (device is actively recording)
 * - stopping → stopping (stop command sent, device finalizing)
 * - encoding → encoding (device is encoding/transcoding)
 * - uploading → uploading (file upload in progress)
 * - complete → complete (session fully finished)
 * - failed → failed (unrecoverable error)
 */
export type SessionStatus =
  | 'pending'
  | 'recording'
  | 'stopping'
  | 'encoding'
  | 'uploading'
  | 'complete'
  | 'failed';

/** Device input identifiers chosen for one session (see sourceOverride). */
export interface SourceOverride {
  video?: string;
  audio?: string;
}

export interface SessionMetadata {
  /** The session's title, as given when it was started. */
  title?: string;

  // Legacy: String source names
  videoSource?: string;
  audioSource?: string;

  // New: Numeric source IDs (from protocol)
  videoSourceId?: number;
  audioSourceId?: number;

  quality?: string;
  pip?: PiPConfig;

  /**
   * A camera and/or microphone chosen for THIS session instead of the
   * device's saved ones (after a start refused with ERR_SOURCE_MISSING).
   * Sent as `source_override` on start_session and again on a resume.
   */
  sourceOverride?: SourceOverride;

  /**
   * Live visibility of a recording session, as last CONFIRMED by the device
   * (set only after the device acks `set_visibility`). Absent = the session
   * has been public since it started. This is the operator-facing live state;
   * the authoritative per-segment record is still the device's signed
   * `session.manifest` (`capture.segments`).
   */
  visibility?: SessionVisibilityState;

  /**
   * Set while the device's own status reports disagree with `visibility`
   * about whether the session is public or in camera (two reports in a row,
   * so a report that crossed a switch in flight does not count). The device
   * is what actually records, so the operator must be told; cleared when the
   * two agree again or a new switch is confirmed. `returnNotApplied`: both are
   * in camera, but a return to public was asked for and could not be applied.
   */
  visibilityMismatch?: {
    deviceReports: SessionVisibility;
    since: string;
    returnNotApplied?: true;
  };

  /**
   * Set on a `stopping` session when the device no longer holds it and
   * reports nothing queued or uploading: the recording has not arrived and is
   * not on its way. The session is not failed (the file may still be on the
   * device); cleared if the device starts sending again.
   */
  uploadMissing?: { since: string };

  /**
   * Set at start when the device reported recording from another input
   * than a configured one that is not connected (wrong camera or microphone).
   */
  sourceFallbacks?: SourceFallback[];

  /**
   * The device's latest word on this session's recording in its durable
   * outbox (`recording.status` event or the `outbox` list in a status
   * report). Only devices advertising `protocol.outbox` send it.
   */
  deviceRecording?: DeviceRecordingStatus;

  /**
   * A legacy device's `upload.failed`: it gave up uploading this recording
   * (the file is stranded on the device).
   */
  deviceUploadFailed?: {
    error: string;
    retryCount: number;
    at: string;
    /** When the operator was alerted about it. */
    alertedAt?: string;
  };

  /**
   * The highest "recording not confirmed" alert already raised for this
   * session, so each level is raised once even after the operator dismisses it.
   */
  unconfirmedAlert?: { level: 'warning' | 'critical'; at: string };

  /**
   * The device's `capture.alert` events for this session (P0 contract
   * section 3), newest last, at most MAX_CAPTURE_ALERTS.
   */
  captureAlerts?: CaptureAlertEntry[];

  /**
   * Stop reconciliation (P0 contract section 7, cmd_dedupe devices only):
   * how many times stop was re-sent because the device still reported the
   * session as capturing, and when. Count 0: the stop itself was not
   * acknowledged. `lastResult`: the answer to the last one sent.
   */
  stopResend?: { count: number; lastSentAt: string; lastResult?: string };

  /** The server marked this `failed` session `recording` again (contract 7). */
  adoptedAt?: string;

  /**
   * Set once a `stopping` session has had no device report for the stale
   * window and the operator was told (so a dismissed alert is not re-raised).
   */
  stuckStoppingAlert?: { at: string };

  /** The operator gave up on this session (sets `failed`, keeps any file). */
  abandoned?: { at: string; by: string; previousStatus: SessionStatus };

  /**
   * P2 section 5 (review M3): a visibility switch asked for while the device
   * held the session after a restart. Sent with the resume, then cleared.
   */
  visibilityPendingResume?: {
    visibility: SessionVisibility;
    at: string;
    userId?: number;
    /** With `in_camera`: record the closed part privately. */
    recordPrivate?: boolean;
    /** The device's switch number the page showed at the press. */
    seenSeq?: number;
    /** When a return was sent after all, without an answer to the resume. */
    sentAt?: string;
  };

  /**
   * The device holds the session after a restart: when it stopped capturing.
   * Removed once it captures into the session again.
   */
  interruptedAt?: string;

  /**
   * P2 contract section 5: the device restarted during the meeting and
   * capture was resumed into this session (newest last, capped).
   */
  resumes?: Array<{
    at: string;
    interruptedAt: string | null;
    gapSeconds: number | null;
  }>;
  /**
   * Resumes recorded so far, uncapped (`resumes` keeps only the newest).
   * Numbers each resume's inbox entry, so a second gap gets its own.
   */
  resumeCount?: number;

  /**
   * The session is in camera (or was asked to be) and its live broadcast has
   * not been proven ended: the ack said `broadcast: "stopping"`, or a status
   * says that it is on. Removed only on proof: `streaming.rtmp.stopped`, or a
   * newer status saying it is not streaming, from a device that advertises
   * `protocol.broadcast_proof`. `deviceAckAt`: the ack, by the device's clock.
   */
  broadcastEnding?: { since: string; deviceAckAt?: string; alertedAt?: string };

  /**
   * Switches to in camera the device did not confirm (offline, timeout),
   * oldest first. `at`: when the operator pressed. `confirmedAt`: a later
   * confirmation. `until`: the confirmed return to public. The recording is
   * treated as closed from `at` until `until` (closed-time.ts).
   */
  unconfirmedCloses?: UnconfirmedClose[];

  /**
   * What the device says it records, against what was asked. Absent for a
   * device that does not report it.
   */
  recordingState?: SessionRecordingState;

  /** The newest switch number (`switch.seq`) taken over from the device. */
  switchSeq?: number;

  /**
   * The closed periods of this session, from its manifest. The record's
   * `capture.gaps` is built from those of all its sessions.
   */
  closedGaps?: ClosedGap[];

  /** The device says that the whole session was closed and not recorded. */
  nothingRecorded?: { at: string };
}

export interface UnconfirmedClose {
  at: string;
  confirmedAt?: string;
  until?: string;
  /** Record the closed part privately, as chosen at the latest press. */
  recordPrivate?: boolean;
  /** The device's switch number the page showed at the press. */
  seenSeq?: number;
  /** The latest press, when it was pressed again. */
  lastPressAt?: string;
  /** A return to public asked for since, and not confirmed. */
  returnAskedAt?: string;
  /** When the operator was told that the device never closed. */
  lostAlertedAt?: string;
}

/** `recording` as a device reports it (protocol `recordingState`). */
export type DeviceRecordingActivity =
  | 'on'
  | 'starting'
  | 'private'
  | 'stopping'
  | 'off';

export interface SessionRecordingState {
  reported: DeviceRecordingActivity;
  since: string;
  expected: 'off' | 'private' | 'on';
  alertedAt?: string;
  /** With `alertedAt`: no report had come since. */
  unheard?: boolean;
}

/** One closed period, as stored on the session and on the record. */
export interface ClosedGap {
  /** Position in the recording in seconds, when known. */
  at?: number;
  wall_start: string;
  wall_end: string;
  reason: 'closed';
  /** true = recorded privately, false = not recorded. */
  recorded: boolean;
}

/** A closed period as the device's manifest declares it. */
export interface DeviceGap extends ClosedGap {
  /** The device knew the server's time at both ends. */
  clock_sure: boolean;
}

/** Kinds of `capture.alert` (P0 contract section 3, P1 section 8). */
export type CaptureAlertKind =
  | 'process_exited'
  | 'device_lost'
  | 'disk_low'
  /** P2: at start, the free disk may not last the meeting (a warning). */
  | 'disk_forecast_low'
  /** P2 section 5: capture resumed after a device restart (info). */
  | 'resumed'
  | 'start_failed'
  | 'recovered'
  | 'join_failed'
  | 'manifest_rejected';

export interface CaptureAlertEntry {
  kind: CaptureAlertKind;
  detail: string;
  part: number | null;
  /** The device's timestamp. */
  at: string;
  /** When CivicPress received it. */
  receivedAt: string;
}

/** Outbox states a device reports for a recording (P0 contract section 2). */
export type DeviceRecordingState =
  | 'recorded'
  | 'uploading'
  | 'finalized'
  | 'confirmed'
  | 'needs_attention';

export interface DeviceRecordingStatus {
  /** The device's session id (the broadcast session id we sent it). */
  deviceSessionId: string;
  state: DeviceRecordingState;
  attempts: number;
  /** Short error text, '' when none. */
  lastError: string;
  /** ISO time of the next attempt, '' when none is scheduled. */
  nextAttemptAt: string;
  fileSize: number;
  /** The device's own ISO timestamp for this state. */
  updatedAt: string;
  /** When CivicPress first heard of this recording from the device. */
  firstReportedAt: string;
  /** When CivicPress last stored a change. */
  receivedAt: string;
  /** When the device first reported `confirmed`. */
  confirmedAt?: string;
  /** When the operator was told about the current `needs_attention` episode. */
  attentionAlertedAt?: string;
}

export interface SourceFallback {
  kind: 'video' | 'audio';
  /** Identifier of the source that was configured and is not connected. */
  configured: string;
  /** Identifier of the input actually in use, when the device said. */
  using: string | null;
}

export type SessionVisibility = 'public' | 'in_camera';

export interface SessionVisibilityState {
  current: SessionVisibility;
  /** ISO timestamp of the last device-confirmed change. */
  changedAt: string;
  /** When the operator asked for it; absent when nobody did (a resume). */
  requestedAt?: string;
  /** Every device-confirmed change, oldest first. */
  transitions: Array<{
    visibility: SessionVisibility;
    at: string;
    recordPrivate?: boolean;
  }>;
  /** While in camera: a person chose to record this part privately. */
  recordPrivate?: boolean;
  /** The latest change was made on the device's own page. */
  by?: 'box';
}

/**
 * Picture-in-Picture configuration from status message protocol
 * Matches the protocol's pip structure
 */
export interface PiPConfiguration {
  /**
   * Whether PiP is supported on this device right now (from status `sources.pip.supported`).
   * If missing (older devices), treat as supported.
   */
  supported?: boolean;
  /**
   * Whether the user has run pip.configure and main/pip sources are set.
   * PiP is *active* (in use) when active video source is "pip".
   */
  configured: boolean;
  /** @deprecated Use configured. Kept for backward compat when reading from API/DB. */
  enabled?: boolean;
  pipSource: SourceInfo | null; // PiP source (null if not configured)
  mainSource: SourceInfo | null; // Main source (null if no active video source)
  position:
    | 'top_left'
    | 'top_right'
    | 'bottom_left'
    | 'bottom_right'
    | 'center';
  /**
   * Inset size as a fraction of the frame, as the box reports it and as
   * set_pip takes it (`pipSize`, 0.1-0.9). Not pixels.
   */
  size: number;
}

/**
 * Legacy PiP config (for session metadata)
 */
export interface PiPConfig {
  enabled: boolean;
  main: string;
  pip: string;
  position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
}

// ============================================================================
// Upload Types
// ============================================================================

export interface UploadJob {
  id: string;
  sessionId: string;
  deviceId: string;
  filePath: string; // On device
  fileName: string;
  fileSize: number;
  fileHash: string; // SHA256
  mimeType: string;
  status: UploadStatus;
  progressPercent: number;
  storageLocation?: string; // Final location in Storage Manager
  error?: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  /** Finalize lease (P1-A): a `processing` row past this is re-run. */
  leaseUntil?: Date;
  /** Which finalize run holds the lease (CAS key for its writes). */
  leaseOwner?: string;
  /** Code of the last failure (GET `lastError.code`). */
  lastErrorCode?: string;
  /** e.g. `{ recovered: true }` (P1 contract section 2). */
  metadata?: Record<string, unknown>;
  /**
   * P1-G: has the stored file been linked to its session record? Set to
   * `pending` when the upload completes; null on rows completed before P1.
   */
  linkStatus?: LinkStatus;
  linkAttempts?: number;
  /** When the link reconciler may try again. */
  linkNextAt?: Date;
  linkError?: string;
  /**
   * P2 contract section 2: chunk layout declared at create (both or
   * neither). When stored, every chunk must be `chunkSize` bytes (the last
   * one the exact remainder) and `chunkNumber < declaredTotalChunks`.
   */
  chunkSize?: number;
  declaredTotalChunks?: number;
  /**
   * Running byte total of the stored chunks (migration 009): a cache of the
   * chunk files on disk, which stay the source of truth. Null / undefined =
   * unknown (a pre-009 row, or a chunk write interrupted between its file
   * write and its DB update): the next chunk rescans the directory once.
   * Internal — never on the wire.
   */
  receivedBytes?: number | null;
}

export type LinkStatus = 'pending' | 'linked' | 'failed';

export type UploadStatus =
  | 'pending'
  | 'uploading'
  | 'processing'
  | 'complete'
  | 'failed';

// ============================================================================
// WebSocket Protocol Types
// ============================================================================

export interface BaseMessage {
  type: string;
  id: string; // UUID
  timestamp: string; // ISO 8601
  payload?: any;
}

// Commands (CivicPress → Broadcast Box)
export interface CommandMessage extends BaseMessage {
  type: 'command';
  action: string;
  payload: CommandPayload;
}

export interface CommandPayload {
  sessionId?: string;
  civicpressSessionId?: string; // For start_session
  config?: DeviceConfig;
  sourceType?: 'video' | 'audio' | 'pip'; // For switch_source
  sourceId?: number; // For switch_source (numeric ID from protocol)
  videoSource?: string | number; // String name or numeric ID
  audioSource?: string | number; // String name or numeric ID
  [key: string]: any;
}

// Events (Broadcast Box → CivicPress)
export interface EventMessage extends BaseMessage {
  type: 'event';
  event: string;
  payload: EventPayload;
}

export interface EventPayload {
  // Protocol format: nested event_type and event_data
  eventType?: string;
  eventData?: any;

  // Current format: flat fields
  sessionId?: string;
  status?: string;
  health?: DeviceHealth;
  progress?: number;
  error?: string;

  // device.connected event data
  deviceId?: string;
  version?: string;
  protocolVersion?: string;
  sources?: {
    video?: VideoSource[];
    audio?: AudioSource[];
  };
  capabilities?: DeviceCapabilities;
  configuration?: any;

  // status event data
  session?: {
    state?: string;
    sessionId?: string | null;
    metadata?: any;
  };
  resources?: {
    cpuPercent?: number;
    memoryPercent?: number;
    diskPercent?: number;
    healthy?: boolean;
  };
  storage?: {
    totalSizeMb?: number;
    sessionCount?: number;
  };
  upload?: {
    queueSize?: number;
    activeUploads?: number;
    totalCompleted?: number;
    totalFailed?: number;
  };
  connection?: {
    connected?: boolean;
    state?: string;
    endpoint?: string;
  };

  [key: string]: any;
}

// Acknowledgments
export interface AckMessage extends BaseMessage {
  type: 'ack';
  commandId: string;
  success: boolean;
  error?: string;
  errorCode?: string;
  errorType?: string;
  errorDetails?: Record<string, unknown>;
  payload?: any;
}

// ============================================================================
// API Types
// ============================================================================

export interface CreateDeviceRequest {
  deviceUuid: string;
  name: string;
  roomLocation?: string;
  capabilities: DeviceCapabilities;
  config?: DeviceConfig;
  /** Ed25519 public key (PEM/SPKI) for manifest signing (FA-BB-001). */
  publicKey?: string;
}

export interface UpdateDeviceRequest {
  name?: string;
  roomLocation?: string;
  config?: DeviceConfig;
  capabilities?: Partial<DeviceCapabilities>; // Merged over the stored ones (e.g., from device.connected event)
  activeSources?: ActiveSources; // Update active sources from status messages
  pipConfig?: PiPConfiguration; // Update PiP configuration from status messages
  status?: DeviceStatus;
}

export interface StartSessionRequest {
  deviceId: string;
  civicpressSessionId: string;
  metadata: SessionMetadata;
}

export interface CreateUploadRequest {
  sessionId: string;
  fileName: string;
  fileSize: number;
  fileHash: string;
  mimeType: string;
  /** The recording was recovered after a device crash (P1-F). */
  recovered?: boolean;
  /** P2 contract section 2: declared chunk layout (both or neither). */
  chunkSize?: number;
  totalChunks?: number;
}
