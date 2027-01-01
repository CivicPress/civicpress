/**
 * The closed periods of a meeting, and whether they were recorded: what the
 * record page shows, so that the video does not jump without an explanation.
 *
 * The device's list decides. A press it knows nothing about is added as
 * recorded: that time is in the original, hidden. A device that sends no list
 * always records closed sessions, so its periods come from our own record.
 * The list is public with the record: times and the recording, nothing else.
 */

import {
  mergeRanges,
  subtractRanges,
  type TimeRange,
} from '@civicpress/transcription';
import type { BroadcastSession, ClosedGap, DeviceGap } from '../types/index.js';
import { closePresses } from './closed-time.js';

/** Entries this close belong to one closure (the recording choice changed). */
const SAME_CLOSURE_MS = 1_000;
/** What a press closed beyond the device's entries is listed from this long. */
const MIN_REMAINDER_MS = 60_000;

/** Does this manifest say itself what was closed? Older devices do not. */
export function listsClosedPeriods(capture: {
  gaps?: unknown;
  device_session_id?: unknown;
}): boolean {
  return Array.isArray(capture.gaps) || !!capture.device_session_id;
}

/** The well-formed closed periods of a manifest, oldest first. */
export function deviceGaps(raw: unknown): DeviceGap[] {
  if (!Array.isArray(raw)) return [];
  const out: DeviceGap[] = [];
  for (const g of raw) {
    const start = Date.parse(g?.wall_start);
    const end = Date.parse(g?.wall_end);
    if (g?.reason !== 'closed' || !(end > start)) continue;
    out.push({
      ...(Number.isFinite(g.at) && g.at >= 0 ? { at: g.at } : {}),
      wall_start: new Date(start).toISOString(),
      wall_end: new Date(end).toISOString(),
      reason: 'closed',
      // Only an explicit "no" says that nothing was recorded.
      recorded: g.recorded !== false,
      clock_sure: g.clock_sure === true,
    });
  }
  return out.sort((a, b) => a.wall_start.localeCompare(b.wall_start));
}

/** When the session ended, by our own record, or `fallbackMs`. */
function endOf(session: BroadcastSession, fallbackMs: number): number {
  const interrupted = Date.parse(session.metadata?.interruptedAt ?? '');
  return (
    (Number.isFinite(interrupted) ? interrupted : undefined) ??
    session.stoppedAt?.getTime() ??
    session.completedAt?.getTime() ??
    fallbackMs
  );
}

/** The closed time our presses ask for (ms, merged). */
function pressedTime(session: BroadcastSession, endMs: number): TimeRange[] {
  return mergeRanges(
    closePresses(session.metadata).map((c) => ({
      start: Date.parse(c.at),
      end: Math.min(endMs, c.until ? Date.parse(c.until) : endMs),
    }))
  );
}

/** The closed time by our own record: switches and presses (ms, merged). */
function closedTime(session: BroadcastSession, endMs: number): TimeRange[] {
  const closed = pressedTime(session, endMs);
  let from: number | null = null;
  for (const t of session.metadata?.visibility?.transitions ?? []) {
    const at = Date.parse(t.at);
    if (t.visibility === 'in_camera') {
      from ??= at;
    } else if (from !== null) {
      closed.push({ start: from, end: at });
      from = null;
    }
  }
  if (from !== null) closed.push({ start: from, end: endMs });
  return mergeRanges(closed);
}

/** Seconds the session was public, by our own record. */
export function publicSeconds(
  session: BroadcastSession,
  nowMs: number
): number {
  const startMs = session.startedAt?.getTime();
  if (startMs === undefined) return 0;
  const endMs = endOf(session, nowMs);
  return subtractRanges(
    [{ start: startMs, end: endMs }],
    closedTime(session, endMs)
  ).reduce((sum, r) => sum + (r.end - r.start) / 1000, 0);
}

/**
 * The device's entries, with our own times for the closures it was not sure
 * of. Ours are matched in order, and only when both sides know as many.
 */
function timed(gaps: DeviceGap[], ours: TimeRange[]): DeviceGap[] {
  const closures: DeviceGap[][] = [];
  for (const gap of gaps) {
    const last = closures.at(-1)?.at(-1);
    if (
      last &&
      Date.parse(gap.wall_start) - Date.parse(last.wall_end) <= SAME_CLOSURE_MS
    ) {
      closures.at(-1)!.push(gap);
    } else {
      closures.push([gap]);
    }
  }
  if (closures.length !== ours.length) return gaps;
  return closures.flatMap((entries, n) => {
    if (entries.every((g) => g.clock_sure)) return entries;
    const { start, end } = ours[n]!;
    const shift = start - Date.parse(entries[0]!.wall_start);
    const moved = (iso: string) =>
      Math.min(end, Math.max(start, Date.parse(iso) + shift));
    return entries.map((g, i) => ({
      ...g,
      wall_start: new Date(i === 0 ? start : moved(g.wall_start)).toISOString(),
      wall_end: new Date(
        i === entries.length - 1 ? end : moved(g.wall_end)
      ).toISOString(),
    }));
  });
}

/**
 * The closed periods of a session. `listed`: those of its manifest, null when
 * the device sends none. `fallbackEndMs`: its end when we do not know it.
 */
export function closedGapsOf(
  session: BroadcastSession,
  listed: DeviceGap[] | null,
  fallbackEndMs: number
): ClosedGap[] {
  const endMs = endOf(session, fallbackEndMs);
  const recorded = (r: TimeRange): ClosedGap => ({
    wall_start: new Date(r.start).toISOString(),
    wall_end: new Date(r.end).toISOString(),
    reason: 'closed',
    recorded: !session.metadata?.nothingRecorded,
  });
  const ours = closedTime(session, endMs);
  if (!listed) return ours.map(recorded);

  const known = timed(listed, ours);
  const knownTime = known.map((g) => ({
    start: Date.parse(g.wall_start),
    end: Date.parse(g.wall_end),
  }));
  const unknown = pressedTime(session, endMs).flatMap((press) => {
    const left = subtractRanges([press], knownTime);
    const missed =
      left.length === 1 &&
      left[0]!.start === press.start &&
      left[0]!.end === press.end;
    return missed
      ? left
      : left.filter((r) => r.end - r.start >= MIN_REMAINDER_MS);
  });
  return sorted([
    ...known.map(({ clock_sure: _internal, ...gap }) => gap),
    ...unknown.map(recorded),
  ]);
}

const sorted = (gaps: ClosedGap[]): ClosedGap[] =>
  gaps.sort(
    (a, b) =>
      a.wall_start.localeCompare(b.wall_start) ||
      a.wall_end.localeCompare(b.wall_end)
  );

/** The record's list: the closed periods of all its sessions. */
export function gapsOfRecord(sessions: BroadcastSession[]): ClosedGap[] {
  return sorted(sessions.flatMap((s) => s.metadata?.closedGaps ?? []));
}
