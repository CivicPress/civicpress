/**
 * Public and in camera as the device reports them: the numbered switch, what
 * is being recorded, and the choice to record a closed part privately.
 */

import type {
  DeviceRecordingActivity,
  SessionMetadata,
  SessionRecordingState,
  SessionVisibility,
} from '../types/index.js';
import { openClose, settleClosePress, withClosePress } from './closed-time.js';

/**
 * A return on the device ends a press only when it was made this long after
 * it: a report that was delayed makes a switch look later than it was.
 */
export const SWITCH_DELAY_MS = 60_000;

/** The device's latest switch; `atMs` on our clock. */
export interface DeviceSwitch {
  seq: number;
  visibility: SessionVisibility;
  by: 'civicpress' | 'box' | null;
  atMs: number;
}

const ACTIVITIES: DeviceRecordingActivity[] = [
  'on',
  'starting',
  'private',
  'stopping',
  'off',
];

export const switchNumber = (v: unknown): number | undefined =>
  Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined;

const activity = (v: unknown): DeviceRecordingActivity | undefined =>
  ACTIVITIES.find((a) => a === v);

/** `switch` of a report received at `nowMs`. Undefined: an older device. */
export function parseSwitch(
  raw: unknown,
  nowMs: number
): DeviceSwitch | undefined {
  const s = raw as Record<string, unknown> | null | undefined;
  const seq = switchNumber(s?.seq);
  const visibility = s?.visibility;
  if (
    seq === undefined ||
    (visibility !== 'public' && visibility !== 'in_camera')
  ) {
    return undefined;
  }
  const age = typeof s!.age_s === 'number' && s!.age_s > 0 ? s!.age_s : 0;
  return {
    seq,
    visibility,
    by: s!.by === 'box' || s!.by === 'civicpress' ? s!.by : null,
    atMs: nowMs - age * 1000,
  };
}

/** What a report, or the ack of a switch or resume, says is recorded. */
export function recordingIn(raw: unknown): {
  recording?: DeviceRecordingActivity;
  recordPrivate?: boolean;
  seq?: number;
} {
  const p = raw as Record<string, any> | null | undefined;
  const body = [p, p?.result, p?.data].find((b) => activity(b?.recording));
  return body
    ? {
        recording: activity(body.recording),
        recordPrivate:
          typeof body.record_private === 'boolean'
            ? body.record_private
            : undefined,
        seq: switchNumber(body.switch_seq ?? body.switch?.seq),
      }
    : {};
}

/** The choice of a closing that the device has not confirmed yet. */
function unconfirmedChoice(metadata: SessionMetadata): boolean | undefined {
  const kept = metadata.visibilityPendingResume;
  if (kept?.visibility === 'in_camera') return kept.recordPrivate === true;
  const open = openClose(metadata);
  return open && !open.confirmedAt ? open.recordPrivate === true : undefined;
}

/** Did a person ask to record the closed part privately? */
export function recordsPrivately(
  metadata: SessionMetadata | undefined
): boolean {
  return (
    unconfirmedChoice(metadata ?? {}) ??
    (metadata?.visibility?.current === 'in_camera' &&
      metadata.visibility.recordPrivate === true)
  );
}

/** What the device must be doing, by our record. */
export function expectedRecording(
  metadata: SessionMetadata
): SessionRecordingState['expected'] {
  if (metadata.visibility?.current !== 'in_camera') return 'on';
  return metadata.visibility.recordPrivate === true ? 'private' : 'off';
}

/** Our record after a switch the device reports. */
export function followSwitch(
  metadata: SessionMetadata,
  sw: DeviceSwitch,
  recordPrivate: boolean | undefined
): SessionMetadata {
  const at = new Date(sw.atMs).toISOString();
  const transitions = metadata.visibility?.transitions ?? [];
  const by = sw.by === 'box' ? { by: 'box' as const } : {};
  const { visibilityMismatch: _superseded, ...rest } = metadata;
  let next: SessionMetadata = { ...rest, switchSeq: sw.seq };
  const kept = next.visibilityPendingResume;
  if (sw.visibility === 'in_camera') {
    // Two closings with different choices: not recorded.
    const privately =
      unconfirmedChoice(metadata) === false ? false : recordPrivate;
    const chosen = privately === undefined ? {} : { recordPrivate: privately };
    next = settleClosePress(next, 'in_camera', at);
    // A return kept for a resume does not reopen a closure the person had not
    // seen, unless it is our own and older than the return.
    if (
      kept?.visibility === 'public' &&
      sw.seq > (kept.seenSeq ?? -1) &&
      !(sw.by === 'civicpress' && sw.atMs < Date.parse(kept.at))
    ) {
      delete next.visibilityPendingResume;
    }
    next.visibility = {
      current: 'in_camera',
      changedAt: at,
      ...chosen,
      ...by,
      transitions: [...transitions, { visibility: 'in_camera', at, ...chosen }],
    };
    return next;
  }
  const after = (pressedAt: string) =>
    sw.atMs - Date.parse(pressedAt) > SWITCH_DELAY_MS;
  let keptStays = false;
  if (kept?.visibility === 'in_camera') {
    keptStays = !after(kept.at);
    if (!keptStays) {
      delete next.visibilityPendingResume;
      next = withClosePress(next, kept.at);
    }
  }
  const open = openClose(next);
  if (
    open &&
    !keptStays &&
    (open.confirmedAt || after(open.lastPressAt ?? open.at))
  ) {
    next = settleClosePress(next, 'public', at, open.at);
  }
  next.visibility = {
    current: 'public',
    changedAt: at,
    ...by,
    transitions: [...transitions, { visibility: 'public', at }],
  };
  return next;
}
