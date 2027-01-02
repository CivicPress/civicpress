import type { Ref } from 'vue';
import type { ApiResponse } from '~/utils/api-response';

/**
 * Broadcast-box operator API client.
 *
 * ⚠️ The broadcast-box endpoints return their payload TOP-LEVEL
 * (`{ success, devices }`, `{ success, enrollment }`, …) — NOT the core
 * `{ success, data }` envelope. Redaction status is the exception: it lives on
 * the CivicPress `session` record, read via the records API (which DOES use
 * `{ success, data }`).
 */

/** A camera or microphone the appliance can capture from. */
export interface CaptureSource {
  identifier: string;
  name?: string;
  /** False when the appliance knows of it but it is not connected. */
  available?: boolean;
  /** `virtual` for composed sources such as picture-in-picture. */
  type?: string;
}

export interface BroadcastDevice {
  id: string; // DB id (a UUID) — the identifier used by device + session routes
  deviceUuid: string; // the appliance's own UUID (NOT for session start)
  name: string;
  roomLocation?: string;
  status: 'enrolled' | 'active' | 'suspended' | 'revoked' | 'decommissioned';
  lastSeenAt?: string;
  createdAt: string;
  updatedAt: string;
  /** What the appliance last reported it can capture from. */
  capabilities?: {
    videoSourceObjects?: CaptureSource[];
    audioSourceObjects?: CaptureSource[];
    pipSupported?: boolean;
    /** Protocol features the appliance advertised (`outbox`, `cmd_dedupe`, …). */
    protocol?: Record<string, number>;
    /** 1 or more: the appliance can drive a room screen. */
    display?: number;
  };
  /**
   * The picture-in-picture layout the appliance last reported. The server
   * stores each camera as a source object; right after a save this page holds
   * the identifiers it sent. Read a camera with `pipCameraId`.
   */
  pipConfig?: {
    configured?: boolean;
    mainSource?: string | CaptureSource | null;
    pipSource?: string | CaptureSource | null;
    position?: PipPosition;
    /** Inset width as a fraction of the picture, as the appliance reports it. */
    size?: number;
  };
  /** What it is set to record from, as last reported by the appliance. */
  activeSources?: {
    video?: CaptureSource | null;
    audio?: CaptureSource | null;
  };
  /**
   * Whether the camera and microphone chosen for it are connected. Absent
   * when that is not known: it is offline, or too old to say.
   */
  sourceReadiness?: {
    ready: boolean;
    checkedAt: string;
    missing: MissingSource[];
  };
  /**
   * The control page the appliance serves itself. Absent when that is not
   * known: it is offline, or has no such page.
   */
  control?: ControlPage;
  /** Where that page was open at its last report, while `control` is absent. */
  lastControl?: ControlPageAddress;
}

export interface ControlPageAddress {
  /** The page is open. */
  running: boolean;
  port: number;
  addresses: string[];
}

/** What an appliance reports about its own control page. */
export interface ControlPage extends ControlPageAddress {
  /** Somebody created a PIN for it. */
  enabled: boolean;
  /** SHA-256 of its certificate, lower-case hex. */
  fingerprint: string | null;
  /** Many wrong PINs were tried during the last hour. */
  wrong_pins: boolean;
  error: string | null;
}

/** The web addresses of an appliance's control page, while it is open. */
export function controlPageUrls(
  control: ControlPageAddress | undefined
): string[] {
  if (!control?.running || !control.port) return [];
  return control.addresses.map((a) =>
    a.includes(':')
      ? `https://[${a}]:${control.port}/`
      : `https://${a}:${control.port}/`
  );
}

/** Does the appliance advertise this protocol feature? */
export const hasFeature = (
  device: BroadcastDevice | null | undefined,
  name: string
): boolean => (device?.capabilities?.protocol?.[name] ?? 0) >= 1;

/** A chosen camera or microphone that is not connected. */
export interface MissingSource {
  kind: 'video' | 'audio';
  /** Which camera of a picture-in-picture layout. */
  role?: 'main' | 'pip' | null;
  configured: string;
}

/** Why a start or a return to public was refused, and what is connected instead. */
export interface SourceMissing {
  missing: MissingSource[];
  available: { video: CaptureSource[]; audio: CaptureSource[] };
}

/** Another camera or microphone, for one recording only. */
export interface SourceOverride {
  video?: string;
  audio?: string;
}

/** The error code of a failed `$civicApi` call, when the server gave one. */
export function apiErrorCode(err: unknown): string | undefined {
  return (err as { data?: { error?: { code?: string } } } | null)?.data?.error
    ?.code;
}

/**
 * The draft a refused quick-start left behind: a retry records into it, so
 * that one meeting never gets two drafts.
 */
export function refusedRecordOf(err: unknown): string | undefined {
  return (err as { data?: { error?: { civicpressSessionId?: string } } } | null)
    ?.data?.error?.civicpressSessionId;
}

/** The refusal of a start or return because a chosen source is missing, else null. */
export function sourceMissingOf(err: unknown): SourceMissing | null {
  if (apiErrorCode(err) !== 'ERR_SOURCE_MISSING') return null;
  const details = (
    err as { data: { error: { details?: Partial<SourceMissing> } } }
  ).data.error.details;
  if (!details?.missing?.length) return null;
  return {
    missing: details.missing,
    available: {
      video: details.available?.video ?? [],
      audio: details.available?.audio ?? [],
    },
  };
}

/** The appliance's own names end with a colon ("Webcam (usb-…):"). */
export const cleanSourceName = (src: CaptureSource | null | undefined) =>
  (src?.name || src?.identifier || '').replace(/:\s*$/, '');

/** The name of a source, also of one that is no longer connected. */
export function sourceNameOf(
  device: BroadcastDevice | null | undefined,
  kind: 'video' | 'audio',
  identifier: string
): string {
  const layout = [device?.pipConfig?.mainSource, device?.pipConfig?.pipSource];
  const known = [
    ...((kind === 'video'
      ? device?.capabilities?.videoSourceObjects
      : device?.capabilities?.audioSourceObjects) ?? []),
    device?.activeSources?.[kind],
    ...(kind === 'video' ? layout : []),
  ];
  return cleanSourceName(
    known.find(
      (s): s is CaptureSource =>
        !!s && typeof s === 'object' && s.identifier === identifier && !!s.name
    ) ?? { identifier }
  );
}

/** The connected cameras themselves, without composed sources, each once. */
export function realCameras(
  device: BroadcastDevice | null | undefined
): CaptureSource[] {
  const list = device?.capabilities?.videoSourceObjects ?? [];
  return list.filter(
    (s, i) =>
      s.available !== false &&
      s.identifier !== 'pip' &&
      s.type !== 'virtual' &&
      list.findIndex((x) => x.identifier === s.identifier) === i
  );
}

/** One picture setting of a camera, as the camera reports it. */
export interface CameraControl {
  name: string;
  type: 'int' | 'bool' | 'menu';
  min: number;
  max: number;
  step: number;
  default: number;
  value: number;
  /** Decided by the camera now, because an automatic setting is on. */
  inactive: boolean;
  options?: Array<{ value: number; label: string }>;
}

export interface CameraControls {
  camera: string;
  name: string;
  connected: boolean;
  /** Put back at every connect; null when nothing is saved. */
  saved: Record<string, number> | null;
  controls: CameraControl[];
}

/** The identifier of one camera of a stored picture-in-picture layout. */
export function pipCameraId(
  camera: string | CaptureSource | null | undefined
): string | undefined {
  if (typeof camera === 'string') return camera || undefined;
  const id = camera?.identifier;
  return typeof id === 'string' && id ? id : undefined;
}

export type PipPosition =
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right';

/** A picture-in-picture layout: one camera full frame, another inset. */
export interface PipLayout {
  mainSource: string;
  pipSource: string;
  position: PipPosition;
  /** Inset width as a fraction of the picture (0.1 – 0.9). */
  size: number;
}

/** Whether an appliance is reachable right now, and what it last reported. */
export interface DeviceLiveState {
  connected: boolean;
  /** `unknown` until the appliance has reported since the server started. */
  health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  metrics?: { cpuPercent: number; memoryPercent: number; diskPercent: number };
}

export type DisplayImageFit = 'fill' | 'fit';
export type DisplayWidget =
  | 'clock'
  | 'status'
  | 'next_meeting'
  | 'title'
  | 'elapsed';

/** How the room screen looks: the town default, or replaced by one box. */
export interface DisplayAppearance {
  image_fit: DisplayImageFit;
  widgets: Record<DisplayWidget, boolean>;
  /** Shown after a meeting; empty = the screen's own text. */
  ended_text: string;
  ended_seconds: number;
}

/** Only the values given. */
export type DisplayAppearanceChange = Partial<
  Omit<DisplayAppearance, 'widgets'>
> & { widgets?: Partial<DisplayAppearance['widgets']> };

export interface DisplayImageInfo {
  sha256: string;
  size: number;
  content_type: string;
}

/** What the town chose for all its room screens. */
export interface DisplayDefaults {
  settings: DisplayAppearance & { language: 'en' | 'fr' };
  image: DisplayImageInfo | null;
}

/** One appliance's room screen. */
export interface DeviceDisplay {
  /** False: this appliance has no room screen feature. */
  supported: boolean;
  connected: boolean;
  enabled: boolean;
  /** What this appliance replaces; empty = all as the town default. */
  overrides: DisplayAppearanceChange;
  /** Its own image; null = the town's. */
  image: DisplayImageInfo | null;
  effective: {
    settings: DisplayAppearance & { enabled: boolean };
    image: DisplayImageInfo | null;
  };
  /** The appliance confirmed the current settings. */
  applied: boolean;
  /** Its last report since it connected. */
  status: {
    connected: boolean;
    resolution: string | null;
    state: string | null;
    error: string | null;
  } | null;
}

/** What became of a saved change: only `applied` is on the screen already. */
export type DisplayDelivery = 'applied' | 'not_connected' | 'not_confirmed';

export interface EnrollmentResult {
  deviceUuid: string;
  enrollmentCode: string;
  expiresAt: string;
}

export type SessionVisibility = 'public' | 'in_camera';

/** Live visibility as last CONFIRMED by the device. Absent = public since start. */
export interface SessionVisibilityState {
  current: SessionVisibility;
  changedAt: string;
  transitions: Array<{ visibility: SessionVisibility; at: string }>;
  /** In camera: recorded privately. Absent on an older appliance. */
  recordPrivate?: boolean;
  /** The latest change was made on the appliance's own page. */
  by?: 'box';
}

/** What the appliance records, as it reports it, against what was asked. */
export interface SessionRecordingState {
  reported: 'on' | 'starting' | 'private' | 'stopping' | 'off';
  since: string;
  expected: 'off' | 'private' | 'on';
  /** No proof in time: the operators were alerted. */
  alertedAt?: string;
  /** With `alertedAt`: the appliance had sent no report since. */
  unheard?: boolean;
}

/** What goes with a switch of `setSessionVisibility`. */
export interface SwitchOptions {
  /** Going in camera: record the closed part privately. */
  recordPrivate?: boolean;
  /** Back to public: the switch number the page showed at the press. */
  afterSeq?: number;
  /** Back to public: other inputs, after a refusal. */
  sourceOverride?: SourceOverride;
}

/** Where the device says a recording's delivery stands (its durable outbox). */
export type DeviceRecordingState =
  | 'recorded'
  | 'uploading'
  | 'finalized'
  | 'confirmed'
  | 'needs_attention';

export interface DeviceRecordingStatus {
  deviceSessionId: string;
  state: DeviceRecordingState;
  attempts: number;
  lastError: string;
  nextAttemptAt: string;
  fileSize: number;
  updatedAt: string;
  receivedAt?: string;
  confirmedAt?: string;
}

export interface CaptureAlertEntry {
  kind:
    | 'process_exited'
    | 'device_lost'
    | 'disk_low'
    | 'disk_forecast_low'
    | 'resumed'
    | 'start_failed'
    | 'recovered'
    | 'join_failed'
    | 'manifest_rejected';
  detail: string;
  part: number | null;
  at: string;
  receivedAt: string;
}

/**
 * The redaction part of a session record's capture block. `awaiting_visibility`
 * = held for review (which parts are public is unknown); `needs_attention` =
 * producing the public video kept failing. Both wait for a person: Retry, or
 * Publish when the whole recording is public.
 */
export interface RedactionState {
  status?: string;
  holdReason?: 'visibility_unknown' | 'attempts_exhausted' | string;
  lastError?: string;
  attempts?: number;
}

/** A media job of a session record (P1-C), as staff see it. */
export interface MediaJobState {
  kind: 'redaction' | 'transcription' | string;
  state: 'queued' | 'running' | 'done' | 'needs_attention' | string;
  attempts: number;
}

/** Redaction statuses that wait for an operator (Retry / Publish). */
export const REDACTION_HELD_STATUSES = [
  'awaiting_visibility',
  'needs_attention',
];

export interface BroadcastSession {
  id: string;
  deviceId: string;
  civicpressSessionId: string;
  status:
    | 'pending'
    | 'recording'
    | 'stopping'
    | 'encoding'
    | 'uploading'
    | 'complete'
    | 'failed';
  startedAt?: string;
  stoppedAt?: string;
  /** Why the session failed, when `status` is `failed`. */
  error?: string;
  metadata?: Record<string, unknown> & {
    visibility?: SessionVisibilityState;
    /** Asked for while the device held the session after a restart (P2). */
    visibilityPendingResume?: {
      visibility: SessionVisibility;
      at: string;
      userId?: number;
      recordPrivate?: boolean;
    };
    /** Absent on an appliance that does not report what it records. */
    recordingState?: SessionRecordingState;
    /** The number of the appliance's latest known switch. */
    switchSeq?: number;
    /** The appliance restarted and holds the session since. */
    interruptedAt?: string;
    /** The device keeps reporting a different state than `visibility`. */
    visibilityMismatch?: {
      deviceReports: SessionVisibility;
      since: string;
      /** A return to public failed after a restart; still in camera. */
      returnNotApplied?: true;
    };
    /** In camera, and no proof yet that the live broadcast has ended. */
    broadcastEnding?: { since: string; alertedAt?: string };
    /** Switches to in camera that were not confirmed; closed from `at`. */
    unconfirmedCloses?: Array<{
      at: string;
      confirmedAt?: string;
      until?: string;
      /** Set once it is known that the appliance never closed. */
      lostAlertedAt?: string;
    }>;
    /** Stopped, and the device has no recording left to send for it. */
    uploadMissing?: { since: string };
    /** Recording from another input than a configured, unplugged one. */
    sourceFallbacks?: Array<{
      kind: 'video' | 'audio';
      configured: string;
      using: string | null;
    }>;
    /** The device's latest word on this recording's delivery. */
    deviceRecording?: DeviceRecordingStatus;
    /** An older appliance gave up uploading this recording. */
    deviceUploadFailed?: { error: string; retryCount: number; at: string };
    /** Capture problems the device reported during this session. */
    captureAlerts?: CaptureAlertEntry[];
    /** Stop was sent again because the device kept recording. */
    stopResend?: { count: number; lastSentAt: string; lastResult?: string };
    /** Stopped, and no word from the device for hours. */
    stuckStoppingAlert?: { at: string };
    /** An operator gave up on the recording (kept if it still arrives). */
    abandoned?: { at: string; by: string; previousStatus: string };
  };
  createdAt: string;
  updatedAt: string;
}

/** Record statuses a meeting is over in (the server refuses to record them). */
export const FINAL_SESSION_STATUSES = ['archived', 'expired', 'rejected'];

interface RecordableCandidate {
  id: string;
  title?: string;
  type?: string;
  status?: string;
  metadata?: { capture?: { av_file?: string | null } } | null;
}

/**
 * Can a recording be started into this session record? Not when it already
 * has one (recording again would replace it) or its status is final — the
 * same rules the server applies.
 */
export function isRecordable(record: RecordableCandidate): boolean {
  return (
    !record.metadata?.capture?.av_file &&
    !FINAL_SESSION_STATUSES.includes(record.status || 'draft')
  );
}

/** Why the server refuses a manual publish (409; nothing was changed). */
const PUBLISH_REFUSALS: Record<string, string> = {
  NOTHING_PUBLIC: 'records.attachments.staff.publishNothingPublic',
  SEGMENTS_UNREADABLE: 'records.attachments.staff.publishUnreadable',
  CLOSED_PART_UNKNOWN: 'records.attachments.staff.publishClosedPartUnknown',
};

/** The text to show for a failed redaction Retry / Publish. */
export function redactionErrorText(
  err: unknown,
  t: (key: string) => string
): string {
  const e = err as { errorCode?: string; message?: string } | null | undefined;
  const key = e?.errorCode ? PUBLISH_REFUSALS[e.errorCode] : undefined;
  return key ? t(key) : e?.message || t('records.attachments.staff.failed');
}

export function useBroadcastBox() {
  const { $civicApi } = useNuxtApp();
  const base = '/api/v1/broadcast-box';
  // For a caller that explains a refusal itself: no generic toast.
  const quiet = { suppressErrorToast: true } as const;

  async function listDevices(
    options: { suppressErrorToast?: boolean } = {}
  ): Promise<BroadcastDevice[]> {
    const res = (await $civicApi(`${base}/devices`, options)) as {
      success: boolean;
      devices?: BroadcastDevice[];
    };
    return res.devices ?? [];
  }

  async function enrollDevice(body: {
    name: string;
    roomLocation?: string;
  }): Promise<EnrollmentResult> {
    const res = (await $civicApi(`${base}/devices/enroll`, {
      method: 'POST',
      body,
    })) as { success: boolean; enrollment: EnrollmentResult };
    return res.enrollment;
  }

  async function listSessions(): Promise<BroadcastSession[]> {
    const res = (await $civicApi(`${base}/sessions`)) as {
      success: boolean;
      sessions?: BroadcastSession[];
    };
    return res.sessions ?? [];
  }

  /** The broadcast sessions recorded against one CivicPress session record. */
  async function listSessionsForRecord(
    civicpressSessionId: string,
    options: { suppressErrorToast?: boolean } = {}
  ): Promise<BroadcastSession[]> {
    const res = (await $civicApi(`${base}/sessions`, {
      query: { civicpressSessionId },
      ...options,
    })) as { success: boolean; sessions?: BroadcastSession[] };
    return res.sessions ?? [];
  }

  /** The caller shows a refusal (see `sourceMissingOf`): no generic toast. */
  async function quickStartSession(body: {
    deviceId: string;
    title?: string;
    meetingId?: string;
    sourceOverride?: SourceOverride;
  }): Promise<{ session: BroadcastSession; civicpressSessionId: string }> {
    const res = (await $civicApi(`${base}/sessions/quick-start`, {
      method: 'POST',
      body,
      ...quiet,
    })) as {
      success: boolean;
      session: BroadcastSession;
      civicpressSessionId: string;
    };
    return {
      session: res.session,
      civicpressSessionId: res.civicpressSessionId,
    };
  }

  /**
   * Start recording into a session record that already exists — published,
   * or a draft (the agenda written before the meeting). The server refuses a
   * record that already has a recording or is being recorded. The caller
   * shows a refusal: no generic toast.
   */
  async function startSessionOnRecord(body: {
    deviceId: string;
    civicpressSessionId: string;
    sourceOverride?: SourceOverride;
  }): Promise<BroadcastSession> {
    const res = (await $civicApi(`${base}/sessions`, {
      method: 'POST',
      body,
      ...quiet,
    })) as { success: boolean; session: BroadcastSession };
    return res.session;
  }

  /**
   * Session drafts that can be recorded into: no recording yet, status not
   * final. Never throws: a list that cannot be read is empty.
   */
  async function listRecordableSessionDrafts(): Promise<
    Array<{ id: string; title: string }>
  > {
    try {
      const res = (await $civicApi('/api/v1/records/drafts', {
        query: { type: 'session' },
      })) as ApiResponse<{ drafts?: RecordableCandidate[] }>;
      return (res?.data?.drafts ?? [])
        .filter((d) => d.type === 'session' && isRecordable(d))
        .map((d) => ({ id: d.id, title: d.title || d.id }));
    } catch {
      return [];
    }
  }

  async function stopSession(id: string): Promise<BroadcastSession> {
    const res = (await $civicApi(`${base}/sessions/${id}/stop`, {
      method: 'POST',
    })) as { success: boolean; session: BroadcastSession };
    return res.session;
  }

  /**
   * Switch a recording session between public and in-camera. Resolves only
   * once the DEVICE has confirmed the change; it rejects (502) when the device
   * did not confirm, and with 409 and a code when it refuses a return, in
   * which case nothing changed. The caller shows it: no generic toast.
   */
  async function setSessionVisibility(
    id: string,
    visibility: SessionVisibility,
    options: SwitchOptions = {}
  ): Promise<BroadcastSession> {
    const res = (await $civicApi(`${base}/sessions/${id}/visibility`, {
      method: 'POST',
      body:
        visibility === 'in_camera'
          ? { visibility, record_private: options.recordPrivate === true }
          : {
              visibility,
              ...(options.afterSeq !== undefined
                ? { after_seq: options.afterSeq }
                : {}),
              ...(options.sourceOverride
                ? { source_override: options.sourceOverride }
                : {}),
            },
      ...quiet,
    })) as { success: boolean; session: BroadcastSession };
    return res.session;
  }

  // -- The control page of an appliance. The caller shows failures. --
  /** Create or replace its PIN. The PIN is in this answer only. */
  async function createControlPin(
    deviceId: string
  ): Promise<{ pin: string; enabled: boolean }> {
    return (await $civicApi(`${base}/devices/${deviceId}/control-pin`, {
      method: 'POST',
      ...quiet,
    })) as { pin: string; enabled: boolean };
  }

  /** Remove the PIN, which switches the page off. */
  async function removeControlPin(deviceId: string): Promise<void> {
    await $civicApi(`${base}/devices/${deviceId}/control-pin`, {
      method: 'DELETE',
      ...quiet,
    });
  }

  /** Its certificate, which the server compared with the fingerprint. */
  async function getControlCertificate(deviceId: string): Promise<Blob> {
    return (await $civicApi(
      `${base}/devices/${deviceId}/control-certificate`,
      quiet
    )) as Blob;
  }

  /** Rename a device or change where it is. Returns the device as saved. */
  async function updateDevice(
    deviceId: string,
    changes: { name?: string; roomLocation?: string }
  ): Promise<BroadcastDevice> {
    const res = (await $civicApi(`${base}/devices/${deviceId}`, {
      method: 'PATCH',
      body: changes,
    })) as { success: boolean; device: BroadcastDevice };
    return res.device;
  }

  /**
   * Is the appliance connected, and is it well? Never throws: a device whose
   * state cannot be read is reported as not connected, health unknown.
   */
  async function getDeviceLiveState(
    deviceId: string
  ): Promise<DeviceLiveState> {
    try {
      const res = (await $civicApi(`${base}/devices/${deviceId}/health`)) as {
        health?: {
          status?: DeviceLiveState['health'];
          metrics?: DeviceLiveState['metrics'] | null;
        };
        connection?: { connected?: boolean };
      };
      return {
        connected: res.connection?.connected === true,
        health: res.health?.status ?? 'unknown',
        metrics: res.health?.metrics ?? undefined,
      };
    } catch {
      return { connected: false, health: 'unknown' };
    }
  }

  /**
   * Choose the camera and microphone an appliance records from. Resolves once
   * the appliance has accepted the choice; rejects with its reason (for
   * example a source that is no longer connected) when it has not, in which
   * case nothing changed. Returns the identifiers the appliance confirmed.
   */
  async function setDeviceSources(
    deviceId: string,
    sources: { video?: string; audio?: string }
  ): Promise<{ video?: string; audio?: string }> {
    const res = (await $civicApi(`${base}/devices/${deviceId}/command`, {
      method: 'POST',
      body: { action: 'sources.set', payload: sources },
    })) as {
      success: boolean;
      ack?: { payload?: { video?: string; audio?: string } };
    };
    return res.ack?.payload ?? sources;
  }

  /**
   * Set the picture-in-picture layout (which camera is full frame, which is
   * the inset, where and how large). Like `setDeviceSources`: resolves with
   * what the appliance confirmed, rejects with its reason otherwise. The
   * layout is only recorded when the camera is then set to `pip`.
   */
  async function setDevicePip(
    deviceId: string,
    layout: PipLayout
  ): Promise<PipLayout> {
    const res = (await $civicApi(`${base}/devices/${deviceId}/command`, {
      method: 'POST',
      body: {
        action: 'set_pip',
        payload: {
          mainSource: layout.mainSource,
          pipSource: layout.pipSource,
          pipPosition: layout.position,
          pipSize: layout.size,
        },
      },
    })) as {
      success: boolean;
      ack?: {
        payload?: {
          main_source?: string;
          pip_source?: string;
          pip_position?: PipPosition;
          pip_size?: number;
        };
      };
    };
    const confirmed = res.ack?.payload;
    return {
      mainSource: confirmed?.main_source ?? layout.mainSource,
      pipSource: confirmed?.pip_source ?? layout.pipSource,
      position: confirmed?.pip_position ?? layout.position,
      size: confirmed?.pip_size ?? layout.size,
    };
  }

  /**
   * Read, change or reset the picture settings of one camera. `set` without
   * `save` is a try-out. Always resolves with the settings as they then are;
   * rejects with the appliance's reason. The caller shows it.
   */
  async function cameraControls(
    deviceId: string,
    verb: 'get' | 'set' | 'reset',
    payload: {
      camera: string;
      controls?: Record<string, number>;
      save?: boolean;
    }
  ): Promise<CameraControls> {
    const res = (await $civicApi(`${base}/devices/${deviceId}/command`, {
      method: 'POST',
      body: { action: `camera.controls.${verb}`, payload },
      ...quiet,
    })) as { ack?: { payload?: CameraControls } };
    const answer = res.ack?.payload;
    if (!Array.isArray(answer?.controls)) {
      throw new Error('The device sent no picture settings');
    }
    return answer;
  }

  /**
   * One still picture of a camera, base64 JPEG. Rejects with the appliance's
   * reason; the caller shows it.
   */
  async function cameraPreviewFrame(
    deviceId: string,
    camera: string
  ): Promise<string> {
    const res = (await $civicApi(`${base}/devices/${deviceId}/command`, {
      method: 'POST',
      body: { action: 'camera.preview.frame', payload: { camera } },
      ...quiet,
    })) as { ack?: { payload?: { jpeg?: string } } };
    const jpeg = res.ack?.payload?.jpeg;
    if (!jpeg) throw new Error('The device sent no picture');
    return jpeg;
  }

  /** The appliance closes the camera now instead of a few seconds later. */
  async function cameraPreviewStop(deviceId: string): Promise<void> {
    await $civicApi(`${base}/devices/${deviceId}/command`, {
      method: 'POST',
      body: { action: 'camera.preview.stop', payload: {} },
      ...quiet,
    });
  }

  /**
   * Redaction status lives on the CivicPress `session` record at
   * metadata.capture.redaction_status (pending | awaiting_visibility |
   * complete). Undefined = no capture yet. Swallows errors so a missing record
   * never breaks the sessions list.
   */
  async function getRedactionStatus(
    civicpressSessionId: string
  ): Promise<string | undefined> {
    return (await getRedactionState(civicpressSessionId))?.status;
  }

  /**
   * The redaction status of a session record and, when it is held, why
   * (`redaction_hold_reason`, `redaction_last_error`). Undefined when the
   * record has no capture yet or cannot be read.
   */
  async function getRedactionState(
    civicpressSessionId: string
  ): Promise<RedactionState | undefined> {
    try {
      const res = (await $civicApi(
        `/api/v1/records/${civicpressSessionId}`
      )) as ApiResponse<{
        metadata?: {
          capture?: {
            redaction_status?: string;
            redaction_hold_reason?: string | null;
            redaction_last_error?: string | null;
            redaction_attempts?: number;
          };
        };
      }>;
      const c = res?.data?.metadata?.capture;
      if (!c?.redaction_status) return undefined;
      return {
        status: c.redaction_status,
        holdReason: c.redaction_hold_reason ?? undefined,
        lastError: c.redaction_last_error ?? undefined,
        attempts: c.redaction_attempts,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Put a held recording back on the automatic path: `retry` redacts again
   * from the declared segments; `publish_public` vouches for the time nobody
   * described (declared closed parts stay hidden) and is refused when nothing
   * could be published (see redactionErrorText). Needs storage:manage. No
   * generic error toast: the caller shows why.
   */
  async function overrideRedaction(
    civicpressSessionId: string,
    action: 'retry' | 'publish_public'
  ): Promise<void> {
    await $civicApi(
      `${base}/sessions/records/${encodeURIComponent(civicpressSessionId)}/redaction`,
      { method: 'POST', body: { action }, suppressErrorToast: true }
    );
  }

  /**
   * A session record's media jobs (redaction, transcription): state and
   * attempt count only. Needs storage:manage. Empty when unavailable.
   */
  async function getMediaJobs(
    civicpressSessionId: string
  ): Promise<MediaJobState[]> {
    try {
      const res = (await $civicApi(
        `${base}/sessions/records/${encodeURIComponent(civicpressSessionId)}/media-jobs`
      )) as ApiResponse<{ jobs?: MediaJobState[] }>;
      return res?.data?.jobs ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Run a transcription that ran out of automatic attempts again (fresh
   * budget). Needs storage:manage.
   */
  async function retryTranscription(
    civicpressSessionId: string
  ): Promise<void> {
    await $civicApi(
      `${base}/sessions/records/${encodeURIComponent(civicpressSessionId)}/transcription`,
      { method: 'POST', body: { action: 'retry' } }
    );
  }

  /**
   * Give up on a stopped session whose recording never arrived: it becomes
   * `failed`. Nothing is deleted, and a recording that still arrives is kept.
   */
  async function abandonSession(id: string): Promise<BroadcastSession> {
    const res = (await $civicApi(`${base}/sessions/${id}/abandon`, {
      method: 'POST',
    })) as { success: boolean; session: BroadcastSession };
    return res.session;
  }

  /**
   * Ask the appliance to try uploading again now (all recordings that need
   * attention, or one session's). Only appliances advertising `outbox`.
   * Returns how many recordings it re-armed, when it said.
   */
  async function retryUploads(
    deviceId: string,
    sessionId?: string
  ): Promise<number | null> {
    const res = (await $civicApi(`${base}/devices/${deviceId}/uploads/retry`, {
      method: 'POST',
      body: sessionId ? { session_id: sessionId } : {},
    })) as { data?: { rearmed?: number | null } };
    return res?.data?.rearmed ?? null;
  }

  // -- Room screen -----------------------------------------------------------
  /** The town default (no id) or one appliance. */
  const displayPath = (deviceId?: string) =>
    deviceId
      ? `${base}/devices/${deviceId}/display`
      : `${base}/display-defaults`;

  async function getDisplayDefaults(): Promise<DisplayDefaults> {
    const res = (await $civicApi(displayPath(), quiet)) as {
      defaults: DisplayDefaults;
    };
    return res.defaults;
  }

  async function saveDisplayDefaults(
    changes: DisplayAppearanceChange & { language?: 'en' | 'fr' }
  ): Promise<DisplayDefaults> {
    const res = (await $civicApi(displayPath(), {
      method: 'PUT',
      body: changes,
      ...quiet,
    })) as { defaults: DisplayDefaults };
    return res.defaults;
  }

  async function getDeviceDisplay(deviceId: string): Promise<DeviceDisplay> {
    const res = (await $civicApi(displayPath(deviceId), quiet)) as {
      display: DeviceDisplay;
    };
    return res.display;
  }

  /** `overrides` replaces all of the appliance's own choices. */
  async function saveDeviceDisplay(
    deviceId: string,
    changes: { enabled: boolean; overrides: DisplayAppearanceChange }
  ): Promise<{ display: DeviceDisplay; delivery: DisplayDelivery }> {
    return (await $civicApi(displayPath(deviceId), {
      method: 'PUT',
      body: changes,
      ...quiet,
    })) as { display: DeviceDisplay; delivery: DisplayDelivery };
  }

  /** The background image, to show in the preview. */
  async function getDisplayImage(deviceId?: string): Promise<Blob> {
    return (await $civicApi(`${displayPath(deviceId)}/image`, {
      responseType: 'blob',
      ...quiet,
    })) as Blob;
  }

  /** Set the background image, or remove it (null). */
  async function setDisplayImage(
    file: File | null,
    deviceId?: string
  ): Promise<void> {
    const url = `${displayPath(deviceId)}/image`;
    if (!file) {
      await $civicApi(url, { method: 'DELETE', ...quiet });
      return;
    }
    const body = new FormData();
    body.append('image', file);
    await $civicApi(url, { method: 'POST', body, ...quiet });
  }

  return {
    getDisplayDefaults,
    saveDisplayDefaults,
    getDeviceDisplay,
    saveDeviceDisplay,
    getDisplayImage,
    setDisplayImage,
    listDevices,
    enrollDevice,
    setDeviceSources,
    setDevicePip,
    cameraControls,
    cameraPreviewFrame,
    cameraPreviewStop,
    updateDevice,
    getDeviceLiveState,
    listSessions,
    listSessionsForRecord,
    quickStartSession,
    startSessionOnRecord,
    listRecordableSessionDrafts,
    stopSession,
    setSessionVisibility,
    createControlPin,
    removeControlPin,
    getControlCertificate,
    getRedactionStatus,
    getRedactionState,
    overrideRedaction,
    getMediaJobs,
    retryTranscription,
    abandonSession,
    retryUploads,
  };
}

const READINESS_POLL_MS = 10_000;

/**
 * Keeps `sourceReadiness` and `control` of the listed devices up to date while
 * `active`: unplugging a camera, or plugging it back, must show without a click
 * on Refresh. Nothing else is taken from the answer: right after a save the
 * server still has the sources of the last report. Returns the refresh.
 */
export function useSourceReadiness(
  devices: Ref<BroadcastDevice[]>,
  active: () => boolean
): () => Promise<void> {
  const bb = useBroadcastBox();
  const refresh = async () => {
    const fresh = await bb
      .listDevices({ suppressErrorToast: true })
      .catch(() => []);
    for (const f of fresh) {
      const d = devices.value.find((x) => x.id === f.id);
      if (!d) continue;
      d.sourceReadiness = f.sourceReadiness;
      d.control = f.control;
    }
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  onMounted(() => {
    timer = setInterval(() => {
      if (active() && devices.value.length > 0 && !document.hidden) {
        void refresh();
      }
    }, READINESS_POLL_MS);
  });
  onUnmounted(() => clearInterval(timer));
  return refresh;
}
