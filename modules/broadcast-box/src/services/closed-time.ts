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
  DeviceGap,
  SessionMetadata,
  UnconfirmedClose,
} from '../types/index.js';

/** Clock and command latency allowed for around a press, in seconds. */
export const CLOSE_MARGIN_S = 5;
/**
 * A closed period of the device covers a press made up to this long before
 * it. With a clock that is 1 s off it still stays below the 3 s hidden before
 * every closed part; what was filmed since an earlier press would be shown.
 */
const COVERED_LEAD_S = 1;

/**
 * The closed periods a device lists count for positions only when the length
 * of the recording bears them out to this many seconds.
 */
const LENGTH_FIT_S = 10;
/**
 * Every start of a recording loses the seconds until the first picture, so a
 * recording is shorter than the session by up to this much for each.
 */
const START_LOSS_S = 7;

const isOpen = (c: UnconfirmedClose) => !c.until;

/** A press still waiting for a confirmed return to public. */
export function openClose(
  metadata: SessionMetadata | undefined
): UnconfirmedClose | undefined {
  return metadata?.unconfirmedCloses?.find(isOpen);
}

/** What a person chose and saw when pressing. */
export type ClosePress = Pick<UnconfirmedClose, 'recordPrivate' | 'seenSeq'>;

/**
 * Add a press; one that is already open (earlier) covers its time. `press`:
 * a person pressed (again), so its choice replaces the earlier one, and a
 * return to public asked for in between no longer counts.
 */
export function withClosePress(
  metadata: SessionMetadata,
  at: string,
  press?: ClosePress
): SessionMetadata {
  const open = openClose(metadata);
  const choice: ClosePress = {
    ...(press?.recordPrivate ? { recordPrivate: true } : {}),
    ...(press?.seenSeq !== undefined ? { seenSeq: press.seenSeq } : {}),
  };
  if (open) {
    if (!press || at <= (open.lastPressAt ?? open.at)) return metadata;
    return {
      ...metadata,
      unconfirmedCloses: metadata.unconfirmedCloses!.map((c) =>
        c === open ? { at: c.at, lastPressAt: at, ...choice } : c
      ),
    };
  }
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
      { at, ...choice, ...(until ? { until } : {}) },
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
    unconfirmedCloses: metadata.unconfirmedCloses!.map((c) => {
      if (!isOpen(c)) return c;
      if (visibility === 'public') return { ...c, until: at };
      // Closed after all: a return asked for since did not take effect.
      const { returnAskedAt: _refused, ...press } = c;
      return { ...press, confirmedAt: c.confirmedAt ?? at };
    }),
  };
}

/**
 * Every press that closes time. One still kept for a resume counts from when
 * it was made: the device may have resumed without telling us.
 */
export function closePresses(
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
    !!metadata?.closedGaps?.length ||
    metadata?.visibility?.current === 'in_camera' ||
    !!metadata?.visibility?.transitions?.some(
      (t) => t.visibility === 'in_camera'
    )
  );
}

type TimedSession = Pick<
  BroadcastSession,
  'startedAt' | 'stoppedAt' | 'metadata'
>;

/**
 * Where the recording ends: at the stop, or where the device stopped
 * capturing when it never resumed.
 */
function recordingEnd(session: TimedSession): number {
  return session.metadata?.interruptedAt
    ? Date.parse(session.metadata.interruptedAt)
    : (session.stoppedAt?.getTime() ?? NaN);
}

/**
 * When the device did not record, as far as it is known (ms, merged). A
 * capture lost and not known to have come back has no end.
 */
function unrecordedTime(
  metadata: SessionMetadata,
  gaps: DeviceGap[]
): TimeRange[] {
  const paused = gaps
    .filter((g) => !g.recorded)
    .map((g) => ({
      start: Date.parse(g.wall_start),
      end: Date.parse(g.wall_end),
    }));
  const resumed = (metadata.resumes ?? []).map((r) => {
    const end = Date.parse(r.at);
    const start =
      r.gapSeconds != null
        ? end - r.gapSeconds * 1000
        : Date.parse(r.interruptedAt ?? '');
    return { start, end };
  });
  const lost: TimeRange[] = [];
  let lostAt: number | null = null;
  const capturingAgain = (until: number) => {
    if (lostAt === null) return;
    // A resume or a return to public starts a recording without `recovered`.
    const ends = [...paused, ...resumed]
      .map((r) => r.end)
      .filter((end) => end > lostAt!);
    lost.push({ start: lostAt, end: Math.min(until, ...ends) });
    lostAt = null;
  };
  for (const a of metadata.captureAlerts ?? []) {
    const t = Date.parse(a.receivedAt ?? a.at);
    if (!Number.isFinite(t)) continue;
    if (a.kind === 'device_lost' || a.kind === 'process_exited') {
      lostAt ??= t;
    } else if (a.kind === 'recovered') {
      capturingAgain(t);
    }
  }
  capturingAgain(Infinity);
  return mergeRanges([...paused, ...resumed, ...lost]);
}

/** Seconds between two moments (ms) without those of `unrecorded`. */
function recordedSeconds(
  fromMs: number,
  toMs: number,
  unrecorded: TimeRange[]
): number {
  let ms = toMs - fromMs;
  for (const r of unrecorded) {
    ms -= Math.max(0, Math.min(r.end, toMs) - Math.max(r.start, fromMs));
  }
  return ms / 1000;
}

/**
 * The closed periods listed by the device that may move a position in a
 * recording of `durationS`: times it was sure of, inside our own start and
 * stop, and together explaining the length of the recording.
 */
function gapsForPositions(
  session: TimedSession,
  durationS: number,
  gaps: DeviceGap[]
): DeviceGap[] {
  const startMs = session.startedAt?.getTime() ?? NaN;
  const stopMs = recordingEnd(session);
  const sure = gaps.filter(
    (g) =>
      g.clock_sure &&
      Date.parse(g.wall_start) >= startMs - CLOSE_MARGIN_S * 1000 &&
      Date.parse(g.wall_end) <= stopMs + CLOSE_MARGIN_S * 1000
  );
  if (sure.length === 0) return [];
  const unrecorded = unrecordedTime(session.metadata ?? {}, sure);
  const short = recordedSeconds(startMs, stopMs, unrecorded) - durationS;
  const starts = 1 + unrecorded.length;
  return short >= -LENGTH_FIT_S && short <= LENGTH_FIT_S + START_LOSS_S * starts
    ? sure
    : [];
}

/**
 * The time (ms, with the margin) the device shows it kept closed: nothing was
 * recorded then, or `segments` close it.
 */
function closedByDevice(
  gaps: DeviceGap[],
  segments: CaptureSegment[]
): TimeRange[] {
  const closed = segments.filter((s) => s?.visibility !== 'public');
  return mergeRanges(
    gaps
      .filter((g) => {
        if (g.at === undefined) return false;
        if (!g.recorded) return true;
        const length =
          (Date.parse(g.wall_end) - Date.parse(g.wall_start)) / 1000;
        const inside = {
          start: g.at + COVERED_LEAD_S,
          end: g.at + length - CLOSE_MARGIN_S,
        };
        return (
          closed.some(
            (s) => s.start <= g.at! + COVERED_LEAD_S && s.end >= g.at!
          ) && subtractRanges([inside], closed).length === 0
        );
      })
      .map((g) => ({
        start: Date.parse(g.wall_start) - COVERED_LEAD_S * 1000,
        end: Date.parse(g.wall_end) + CLOSE_MARGIN_S * 1000,
      }))
  );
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

/**
 * The asked-for closed time in seconds of a recording of `durationS`.
 * `gaps`: the closed periods this session's device lists, with the `segments`
 * it declares. A press they fully cover adds nothing.
 */
export function closedWindows(
  session: TimedSession,
  durationS: number,
  gaps: DeviceGap[] = [],
  segments: CaptureSegment[] = []
): TimeRange[] {
  const metadata = session.metadata ?? {};
  const startMs = session.startedAt?.getTime() ?? NaN;
  const stopMs = recordingEnd(session);
  const usable = gapsForPositions(session, durationS, gaps);
  const unrecorded = unrecordedTime(metadata, usable);
  // "Lost until the end" is only an assumption: it must not make the time
  // after a press look shorter.
  const ended = unrecorded.filter((r) => Number.isFinite(r.end));
  const known = closedByDevice(usable, segments);
  const presses = closePresses(metadata).filter((c) => {
    const at = Date.parse(c.at);
    const until = c.until ? Date.parse(c.until) : stopMs;
    return !known.some((r) => r.start <= at && until <= r.end);
  });
  return mergeRanges(
    presses.map((c) => {
      /** Position counted from the start, and back from the end. */
      const placed = (ms: number, backMs = ms) => [
        recordedSeconds(startMs, ms, unrecorded),
        durationS - recordedSeconds(backMs, stopMs, ended),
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
      const atEnd =
        (!!gap && gap.to === undefined) ||
        ended.some(
          (r) => r.start <= pressMs && r.end >= stopMs - CLOSE_MARGIN_S * 1000
        );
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

/**
 * `segments` with a short closed one wherever the device lists a period that
 * was not recorded and closes nothing there. The video goes from public to
 * public at that point, and the seconds around it may belong to the closed
 * part: the margins of a closed segment hide them.
 */
export function closeAtPauses(
  segments: CaptureSegment[],
  gaps: DeviceGap[]
): CaptureSegment[] {
  const closed = segments.filter((s) => s?.visibility !== 'public');
  const windows = gaps
    .filter(
      (g) =>
        !g.recorded &&
        !!g.at &&
        !closed.some((s) => s?.start <= g.at! && s?.end >= g.at!)
    )
    .map((g) => ({ start: Math.max(0, g.at! - 0.1), end: g.at! }));
  return closeWindows(segments, windows).segments;
}

const seconds = (ranges: TimeRange[]): number =>
  ranges.reduce((sum, r) => sum + r.end - r.start, 0) / 1000;

/** The time both lists cover (ms). */
const overlap = (a: TimeRange[], b: TimeRange[]): TimeRange[] =>
  a.flatMap((r) =>
    b
      .map((s) => ({
        start: Math.max(r.start, s.start),
        end: Math.min(r.end, s.end),
      }))
      .filter((s) => s.end > s.start)
  );

/**
 * Seconds of closed time that the device confirmed it records privately and
 * that `segments` do not close: 0 when they account for all of it. Time that
 * was not recorded, known or only seen in the length of the recording, is not
 * missing. Closures without a private recording do not count.
 */
export function missingPrivateTime(
  session: TimedSession,
  durationS: number,
  gaps: DeviceGap[],
  segments: CaptureSegment[],
  nowMs: number
): number {
  const metadata = session.metadata ?? {};
  const startMs = session.startedAt?.getTime() ?? NaN;
  const ended = recordingEnd(session);
  const endMs = Number.isFinite(ended) ? ended : nowMs;
  const inPrivate: TimeRange[] = [];
  let from: number | null = null;
  for (const t of metadata.visibility?.transitions ?? []) {
    const at = Math.min(Date.parse(t.at), endMs);
    if (t.visibility === 'public') {
      if (from !== null) inPrivate.push({ start: from, end: at });
      from = null;
    } else if (t.recordPrivate === true) {
      from ??= at;
    }
  }
  if (from !== null) {
    // No return known here: made on the device without a link, perhaps. Its
    // list shows it, when it is sure of its clock.
    const closedAt = from;
    const returned = gaps
      .filter(
        (g) =>
          g.clock_sure &&
          g.recorded &&
          Math.abs(Date.parse(g.wall_start) - closedAt) <= CLOSE_MARGIN_S * 1000
      )
      .map((g) => Date.parse(g.wall_end));
    const end = returned.length ? Math.max(...returned) : endMs;
    inPrivate.push({ start: closedAt, end: Math.min(end, endMs) });
  }
  if (inPrivate.length === 0) return 0;

  const unrecorded = unrecordedTime(
    metadata,
    gaps.filter((g) => g.clock_sure)
  );
  // Times of an unsure clock say how long, not when.
  const unplaced = seconds(
    gaps
      .filter((g) => !g.clock_sure && !g.recorded)
      .map((g) => ({
        start: Date.parse(g.wall_start),
        end: Math.max(Date.parse(g.wall_start), Date.parse(g.wall_end)),
      }))
  );
  const meeting = [{ start: startMs, end: endMs }];
  // All the time without a recording, by our clock and the file itself.
  const short = Number.isFinite(startMs)
    ? Math.max(0, seconds(meeting) - durationS)
    : Infinity;
  const inside = seconds(overlap(inPrivate, unrecorded)) + unplaced;
  const known = seconds(overlap(meeting, unrecorded)) + unplaced;
  const notRecorded =
    Math.min(short, inside) +
    (Number.isFinite(short) ? Math.max(0, short - known) : 0);
  const declared = mergeRanges(
    segments
      .filter((s) => s?.visibility !== 'public')
      .map(({ start, end }) => ({ start, end }))
  ).reduce((sum, r) => sum + r.end - r.start, 0);
  return Math.max(0, seconds(inPrivate) - notRecorded - declared);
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
