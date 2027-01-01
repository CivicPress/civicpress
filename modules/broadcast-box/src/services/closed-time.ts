/**
 * Time that must stay closed because the operator asked for it, although the
 * device never confirmed the switch to in camera.
 *
 * The device's manifest calls that time public. Everything from the press
 * until a CONFIRMED return to public is treated as closed. The recording has
 * no wall clock, so each moment is placed in it from both ends (session start
 * and stop); the press takes the earlier position and the return to public the
 * later one: closed time may be a little too long, never too short.
 */

import {
  mergeRanges,
  subtractRanges,
  type CaptureSegment,
  type TimeRange,
} from '@civicpress/transcription';
import type {
  BroadcastSession,
  SessionMetadata,
  UnconfirmedClose,
} from '../types/index.js';

/** Clock and command latency allowed for around a press, in seconds. */
export const CLOSE_MARGIN_S = 5;

const isOpen = (c: UnconfirmedClose) => !c.until;

/** A press still waiting for a confirmed return to public. */
export function openClose(
  metadata: SessionMetadata | undefined
): UnconfirmedClose | undefined {
  return metadata?.unconfirmedCloses?.find(isOpen);
}

/** Add a press; one that is already open (earlier) covers it. */
export function withClosePress(
  metadata: SessionMetadata,
  at: string
): SessionMetadata {
  if (openClose(metadata)) return metadata;
  // A return to public asked for after this press was confirmed before the
  // press was noted. One asked for earlier, or a resume, does not end it.
  const current = metadata.visibility;
  const until =
    current?.current === 'public' && (current.requestedAt ?? '') > at
      ? current.changedAt
      : undefined;
  return {
    ...metadata,
    unconfirmedCloses: [
      ...(metadata.unconfirmedCloses ?? []),
      until ? { at, until } : { at },
    ],
  };
}

/** Forget a press the device confirmed at once: its own record is exact. */
export function withoutClosePress(
  metadata: SessionMetadata,
  at: string
): SessionMetadata {
  const { unconfirmedCloses, ...rest } = metadata;
  const kept = (unconfirmedCloses ?? []).filter(
    (c) => c.at !== at || !isOpen(c)
  );
  return kept.length ? { ...rest, unconfirmedCloses: kept } : rest;
}

/**
 * The device confirmed a visibility: settle the open press accordingly.
 * `requestedAt`: when the operator asked for it. A return to public asked for
 * before the press does not end it, however late it is confirmed.
 */
export function settleClosePress(
  metadata: SessionMetadata,
  visibility: 'public' | 'in_camera',
  at: string,
  requestedAt: string = at
): SessionMetadata {
  const open = openClose(metadata);
  if (!open || (visibility === 'public' && requestedAt < open.at)) {
    return metadata;
  }
  return {
    ...metadata,
    unconfirmedCloses: metadata.unconfirmedCloses!.map((c) =>
      !isOpen(c)
        ? c
        : visibility === 'public'
          ? { ...c, until: at }
          : { ...c, confirmedAt: c.confirmedAt ?? at }
    ),
  };
}

/**
 * Every press that closes time. One still kept for a resume counts from when
 * it was made: the device may have resumed without telling us.
 */
function closePresses(
  metadata: SessionMetadata | undefined
): UnconfirmedClose[] {
  const kept = metadata?.visibilityPendingResume;
  return [
    ...(metadata?.unconfirmedCloses ?? []),
    ...(kept?.visibility === 'in_camera' ? [{ at: kept.at }] : []),
  ];
}

/** Did this session have closed time, confirmed or only asked for? */
export function hadClosedTime(metadata: SessionMetadata | undefined): boolean {
  return (
    closePresses(metadata).length > 0 ||
    metadata?.visibility?.current === 'in_camera' ||
    !!metadata?.visibility?.transitions?.some(
      (t) => t.visibility === 'in_camera'
    )
  );
}

/** Seconds the device did not record before `atMs`, as far as it is known. */
function knownGapsBefore(metadata: SessionMetadata, atMs: number): number {
  let gaps = 0;
  for (const r of metadata.resumes ?? []) {
    if (Date.parse(r.at) <= atMs) gaps += r.gapSeconds ?? 0;
  }
  let lostAt: number | null = null;
  for (const a of metadata.captureAlerts ?? []) {
    const t = Date.parse(a.receivedAt ?? a.at);
    if (!Number.isFinite(t) || t > atMs) continue;
    if (a.kind === 'device_lost' || a.kind === 'process_exited') {
      lostAt ??= t;
    } else if (a.kind === 'recovered' && lostAt !== null) {
      gaps += (t - lostAt) / 1000;
      lostAt = null;
    }
  }
  // Still lost at the press: nothing was recorded since.
  return lostAt === null ? gaps : gaps + (atMs - lostAt) / 1000;
}

/**
 * The time without capture (a device restart) that `ms` falls in, if any:
 * from `from` until `to`, or until the end when it was never resumed.
 */
function captureGapAt(
  metadata: SessionMetadata,
  ms: number
): { from: number; to?: number } | undefined {
  const gaps = (metadata.resumes ?? []).map((r) => ({
    from: Date.parse(r.interruptedAt ?? ''),
    to: Date.parse(r.at) as number | undefined,
  }));
  if (metadata.interruptedAt) {
    gaps.push({ from: Date.parse(metadata.interruptedAt), to: undefined });
  }
  return gaps.find((g) => g.from <= ms && (g.to === undefined || ms < g.to));
}

/** The asked-for closed time in seconds of a recording of `durationS`. */
export function closedWindows(
  session: Pick<BroadcastSession, 'startedAt' | 'stoppedAt' | 'metadata'>,
  durationS: number
): TimeRange[] {
  const metadata = session.metadata ?? {};
  const startMs = session.startedAt?.getTime() ?? NaN;
  // Where the recording ends: at the stop, or where the device stopped
  // capturing when it never resumed.
  const stopMs = metadata.interruptedAt
    ? Date.parse(metadata.interruptedAt)
    : (session.stoppedAt?.getTime() ?? NaN);
  return mergeRanges(
    closePresses(metadata).map((c) => {
      /** Position counted from the start, and back from the end. */
      const placed = (ms: number, backMs = ms) => [
        (ms - startMs) / 1000 - knownGapsBefore(metadata, ms),
        durationS - (stopMs - backMs) / 1000,
      ];
      const pressMs = Date.parse(c.at);
      // Pressed while nothing was captured: what was recorded before the gap
      // is not affected, what came after it is closed.
      const gap = captureGapAt(metadata, pressMs);
      const positions = (
        gap ? placed(gap.from, gap.to ?? gap.from) : placed(pressMs)
      ).filter(Number.isFinite);
      const from = positions.length ? Math.min(...positions) : 0;
      // Beyond the end: the press cannot be placed, so all of it is closed,
      // unless nothing was recorded after it.
      const atEnd = !!gap && gap.to === undefined;
      const start =
        from >= durationS && !atEnd
          ? 0
          : Math.max(0, Math.min(from, durationS) - CLOSE_MARGIN_S);
      // Known gaps are an estimate: they shorten closed time only when the
      // position counted back from the stop bears them out.
      const untilMs = c.until ? Date.parse(c.until) : NaN;
      const back =
        (Number.isFinite(stopMs)
          ? Math.max(...placed(untilMs))
          : (untilMs - startMs) / 1000) + CLOSE_MARGIN_S;
      const end = Number.isFinite(back) ? Math.min(durationS, back) : durationS;
      return { start, end: Math.max(end, start) };
    })
  );
}

/** Length of the recording a manifest describes, in seconds. */
export function declaredDuration(
  segments: CaptureSegment[],
  durationS: unknown
): number {
  return Math.max(
    typeof durationS === 'number' && Number.isFinite(durationS) ? durationS : 0,
    ...segments.map((s) => (Number.isFinite(s?.end) ? s.end : 0))
  );
}

/**
 * Close `windows` in the declared segments. `hidden` is the time the device
 * called public that this takes away. Segments that cannot be read are
 * returned as they are: they hold the recording anyway.
 */
export function closeWindows(
  segments: CaptureSegment[],
  windows: TimeRange[]
): { segments: CaptureSegment[]; hidden: TimeRange[] } {
  const readable = segments.every(
    (s) => s && Number.isFinite(s.start) && Number.isFinite(s.end)
  );
  if (!readable || windows.length === 0) return { segments, hidden: [] };

  const open = segments.filter((s) => s.visibility === 'public');
  const closed = segments.filter((s) => s.visibility !== 'public');
  const range = ({ start, end }: TimeRange) => ({ start, end });
  const stillPublic = open.flatMap((s) => subtractRanges([range(s)], windows));
  const hidden = subtractRanges(
    mergeRanges(open.map(range)),
    mergeRanges([...stillPublic, ...closed.map(range)])
  );
  return {
    segments: [
      ...stillPublic.map((r) => ({ ...r, visibility: 'public' as const })),
      ...closed,
      ...subtractRanges(windows, mergeRanges(closed.map(range))).map((r) => ({
        ...r,
        visibility: 'in_camera' as const,
      })),
    ].sort((a, b) => a.start - b.start),
    hidden,
  };
}
