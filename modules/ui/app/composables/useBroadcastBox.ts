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
}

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
    /** The device keeps reporting a different state than `visibility`. */
    visibilityMismatch?: { deviceReports: SessionVisibility; since: string };
    /** Stopped, and the device has no recording left to send for it. */
    uploadMissing?: { since: string };
    /** Recording from another input than a configured, unplugged one. */
    sourceFallbacks?: Array<{
      kind: 'video' | 'audio';
      configured: string;
      using: string | null;
    }>;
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

export function useBroadcastBox() {
  const { $civicApi } = useNuxtApp();
  const base = '/api/v1/broadcast-box';

  async function listDevices(): Promise<BroadcastDevice[]> {
    const res = (await $civicApi(`${base}/devices`)) as {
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
    civicpressSessionId: string
  ): Promise<BroadcastSession[]> {
    const res = (await $civicApi(`${base}/sessions`, {
      query: { civicpressSessionId },
    })) as { success: boolean; sessions?: BroadcastSession[] };
    return res.sessions ?? [];
  }

  async function quickStartSession(body: {
    deviceId: string;
    title?: string;
    meetingId?: string;
  }): Promise<{ session: BroadcastSession; civicpressSessionId: string }> {
    const res = (await $civicApi(`${base}/sessions/quick-start`, {
      method: 'POST',
      body,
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
   * record that already has a recording or is being recorded.
   */
  async function startSessionOnRecord(body: {
    deviceId: string;
    civicpressSessionId: string;
  }): Promise<BroadcastSession> {
    const res = (await $civicApi(`${base}/sessions`, {
      method: 'POST',
      body,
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
   * did not confirm, in which case nothing changed.
   */
  async function setSessionVisibility(
    id: string,
    visibility: SessionVisibility
  ): Promise<BroadcastSession> {
    const res = (await $civicApi(`${base}/sessions/${id}/visibility`, {
      method: 'POST',
      body: { visibility },
    })) as { success: boolean; session: BroadcastSession };
    return res.session;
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
   * Redaction status lives on the CivicPress `session` record at
   * metadata.capture.redaction_status (pending | awaiting_visibility |
   * complete). Undefined = no capture yet. Swallows errors so a missing record
   * never breaks the sessions list.
   */
  async function getRedactionStatus(
    civicpressSessionId: string
  ): Promise<string | undefined> {
    try {
      const res = (await $civicApi(
        `/api/v1/records/${civicpressSessionId}`
      )) as ApiResponse<{
        metadata?: { capture?: { redaction_status?: string } };
      }>;
      return res?.data?.metadata?.capture?.redaction_status;
    } catch {
      return undefined;
    }
  }

  return {
    listDevices,
    enrollDevice,
    setDeviceSources,
    setDevicePip,
    updateDevice,
    getDeviceLiveState,
    listSessions,
    listSessionsForRecord,
    quickStartSession,
    startSessionOnRecord,
    listRecordableSessionDrafts,
    stopSession,
    setSessionVisibility,
    getRedactionStatus,
  };
}
