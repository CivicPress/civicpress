import { describe, it, expect } from 'vitest';
import {
  closedGapsOf,
  deviceGaps,
  gapsOfRecord,
  listsClosedPeriods,
  publicSeconds,
} from '../services/closed-gaps.js';

const T0 = Date.parse('2026-06-01T20:00:00.000Z');
/** Minutes after the start of a meeting of 90. */
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const session = (metadata: any, over: any = {}): any => ({
  id: 's',
  startedAt: new Date(T0),
  stoppedAt: new Date(T0 + 90 * 60_000),
  metadata,
  ...over,
});
const entry = (from: number, to: number, recorded = false) => ({
  wall_start: at(from),
  wall_end: at(to),
  reason: 'closed' as const,
  recorded,
});
const device = (from: number, to: number, recorded = false, sure = true) => ({
  ...entry(from, to, recorded),
  clock_sure: sure,
});
const switches = (...pairs: Array<[number, number?]>) => ({
  visibility: {
    current: 'public',
    changedAt: at(0),
    transitions: pairs.flatMap(([from, to]) => [
      { visibility: 'in_camera', at: at(from) },
      ...(to === undefined ? [] : [{ visibility: 'public', at: at(to) }]),
    ]),
  },
});
const press = (from: number, to?: number) => ({
  unconfirmedCloses: [
    { at: at(from), ...(to === undefined ? {} : { until: at(to) }) },
  ],
});
const gapsOf = (metadata: any, listed: any) =>
  closedGapsOf(session(metadata), listed, T0);

describe('the closed periods a device lists', () => {
  it('keeps what it can read, and doubts in favour of "recorded"', () => {
    const good = { ...device(14, 52), at: 840 };
    expect(deviceGaps('x')).toEqual([]);
    expect(
      deviceGaps([
        { ...device(60, 70), recorded: 'no', clock_sure: 1, at: -1, name: 'x' },
        null,
        { ...good, reason: 'break' },
        { ...good, wall_end: 'later' },
        { ...good, wall_end: good.wall_start },
        good,
      ])
    ).toEqual([device(60, 70, true, false), good]);
  });

  it('keeps the order of the device, and what its clock turned around', () => {
    // Its clock went back an hour during the first closure.
    const turned = device(14, -8, true, false);
    const later = device(5, 9, false, false);
    expect(deviceGaps([turned, later])).toEqual([turned, later]);
    expect(deviceGaps([device(60, 70), device(14, 52)])).toEqual([
      device(14, 52),
      device(60, 70),
    ]);
  });

  it('only a newer device lists them', () => {
    expect(listsClosedPeriods({})).toBe(false);
    expect(listsClosedPeriods({ gaps: [] })).toBe(true);
    expect(listsClosedPeriods({ device_session_id: 's' })).toBe(true);
  });
});

describe('the trace of a session', () => {
  it('the device decides', () => {
    expect(gapsOf({}, [])).toEqual([]);
    expect(gapsOf({}, [device(14, 52)])).toEqual([entry(14, 52)]);
    expect(gapsOf(switches([14, 52], [70, 75]), [device(14, 52)])).toEqual([
      entry(14, 52),
    ]);
  });

  it('a closure it confirmed is told when it lists none', () => {
    const m = switches([14, 52], [70, 75]);
    Object.assign(m.visibility.transitions[0]!, { recordPrivate: true });
    Object.assign(m.visibility.transitions[2]!, { recordPrivate: false });
    expect(gapsOf(m, [])).toEqual([entry(14, 52, true), entry(70, 75)]);
    expect(gapsOf({ ...m, nothingRecorded: { at: at(90) } }, [])).toEqual([
      entry(14, 52),
      entry(70, 75),
    ]);
  });

  it('closures whose times the clock of the device turned around', () => {
    const listed = deviceGaps([
      device(14, -8, true, false),
      device(5, 9, false, false),
    ]);
    expect(gapsOf(switches([14, 52], [70, 75]), listed)).toEqual([
      entry(14, 52, true),
      entry(70, 75),
    ]);
    // Not as many as ours: the one without usable times is ours.
    expect(
      gapsOf(switches([14, 52], [60, 61], [70, 75]), [
        device(14, 14.00002, true, false), // sent with one millisecond
        device(70, 75),
      ])
    ).toEqual([entry(14, 52, true), entry(60, 61, true), entry(70, 75)]);
  });

  it('a press the device knows nothing about counts as recorded', () => {
    expect(gapsOf(press(70, 75), [device(14, 52)])).toEqual([
      entry(14, 52),
      entry(70, 75, true),
    ]);
    // Except in a session of which nothing was.
    expect(
      gapsOf({ ...press(0, 5), nothingRecorded: { at: at(90) } }, [
        device(5, 90),
      ])
    ).toEqual([entry(0, 5), entry(5, 90)]);
    // Until the end when nobody returned to public.
    expect(gapsOf(press(70), [device(14, 52)])).toEqual([
      entry(14, 52),
      entry(70, 90, true),
    ]);
  });

  it('a press the device obeyed late: what was recorded before is told', () => {
    expect(gapsOf(press(14, 52), [device(14.5, 52)])).toEqual([
      entry(14.5, 52),
    ]);
    expect(gapsOf(press(14, 52), [device(20, 52)])).toEqual([
      entry(14, 20, true),
      entry(20, 52),
    ]);
  });

  it('our own times replace those the device was not sure of', () => {
    const wrong = [
      device(-60, -40, true, false),
      device(-40, -22, false, false),
    ];
    expect(gapsOf(switches([14, 52]), wrong)).toEqual([
      entry(14, 34, true),
      entry(34, 52),
    ]);
    // A time it was sure of stays; so does one we have nothing for.
    expect(gapsOf(switches([14, 52]), [device(15, 51)])).toEqual([
      entry(15, 51),
    ]);
    expect(gapsOf(switches([1, 2], [14, 52]), wrong)).toHaveLength(2);
    expect(gapsOf(switches([1, 2], [14, 52]), wrong)[0]!.wall_start).toBe(
      at(-60)
    );
  });

  it('an older device: our switches and presses, always recorded', () => {
    expect(
      gapsOf({ ...switches([14, 52], [80]), ...press(13, 52) }, null)
    ).toEqual([entry(13, 52, true), entry(80, 90, true)]);
    expect(gapsOf({}, null)).toEqual([]);
  });

  it('the record lists those of all its sessions in order', () => {
    expect(
      gapsOfRecord([
        session({ closedGaps: [entry(70, 75)] }),
        session({}),
        session({ closedGaps: [entry(14, 52, true)] }),
      ])
    ).toEqual([entry(14, 52, true), entry(70, 75)]);
  });
});

it('public time leaves out what was closed or asked to be', () => {
  const now = T0 + 90 * 60_000;
  expect(publicSeconds(session({}), now)).toBe(5400);
  expect(
    publicSeconds(session({ ...switches([0, 30]), ...press(80) }), now)
  ).toBe(3000);
  expect(publicSeconds(session({}, { startedAt: undefined }), now)).toBe(0);
});
