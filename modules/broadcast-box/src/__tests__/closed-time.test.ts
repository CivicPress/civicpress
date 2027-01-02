import { describe, it, expect } from 'vitest';
import {
  closeAtPauses,
  closedWindows,
  closeWindows,
  hadClosedTime,
  missingPrivateTime,
  openClose,
  settleClosePress,
  withClosePress,
  withoutClosePress,
} from '../services/closed-time.js';

const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const session = (metadata: any, stopS: number | null = 600) => ({
  startedAt: new Date(T0),
  stoppedAt: stopS === null ? undefined : new Date(T0 + stopS * 1000),
  metadata,
});

describe('unconfirmed presses', () => {
  it('the first open press counts, a second changes nothing', () => {
    const once = withClosePress({ quality: 'high' }, at(10));
    expect(withClosePress(once, at(20))).toBe(once);
    // Pressed again by a person: the time stays, the choice is the new one.
    const asked = {
      unconfirmedCloses: [
        { at: at(10), recordPrivate: true, returnAskedAt: at(15) },
      ],
    };
    expect(
      withClosePress(asked, at(20), { recordPrivate: false, seenSeq: 3 })
        .unconfirmedCloses
    ).toEqual([{ at: at(10), lastPressAt: at(20), seenSeq: 3 }]);
    expect(once.unconfirmedCloses).toEqual([{ at: at(10) }]);
  });

  it('only a confirmed return to public ends it', () => {
    const pressed = withClosePress({}, at(10));
    const closed = settleClosePress(pressed, 'in_camera', at(20));
    expect(openClose(closed)).toEqual({ at: at(10), confirmedAt: at(20) });
    const back = settleClosePress(closed, 'public', at(30));
    expect(openClose(back)).toBeUndefined();
    expect(back.unconfirmedCloses).toEqual([
      { at: at(10), confirmedAt: at(20), until: at(30) },
    ]);
  });

  it('a press noted after a later confirmed return to public is already over', () => {
    const m = withClosePress(
      {
        visibility: {
          current: 'public',
          changedAt: at(12),
          requestedAt: at(11),
          transitions: [],
        },
      },
      at(10)
    );
    expect(m.unconfirmedCloses).toEqual([{ at: at(10), until: at(12) }]);
  });

  it.each([
    ['asked for before the press', { requestedAt: at(9) }],
    ['that nobody asked for', {}],
  ])('a return to public %s does not end it', (_w, asked) => {
    const visibility = {
      current: 'public' as const,
      changedAt: at(12),
      transitions: [],
      ...asked,
    };
    expect(withClosePress({ visibility }, at(10)).unconfirmedCloses).toEqual([
      { at: at(10) },
    ]);
    const pressed = withClosePress({}, at(10));
    expect(settleClosePress(pressed, 'public', at(12), at(9))).toBe(pressed);
  });

  it('a press confirmed at once leaves nothing; an earlier one stays', () => {
    expect(withoutClosePress(withClosePress({}, at(10)), at(10))).toEqual({});
    const earlier = withClosePress({}, at(10));
    expect(withoutClosePress(earlier, at(20))).toEqual(earlier);
  });
});

describe('a press kept for a resume', () => {
  const kept = (visibility: 'public' | 'in_camera') => ({
    visibilityPendingResume: { visibility, at: at(200) },
  });
  it('closes the recording from then on', () => {
    expect(closedWindows(session(kept('in_camera')), 600)).toEqual([
      { start: 195, end: 600 },
    ]);
    expect(hadClosedTime(kept('in_camera'))).toBe(true);
  });
  it('one on public closes nothing', () => {
    expect(closedWindows(session(kept('public')), 600)).toEqual([]);
    expect(hadClosedTime(kept('public'))).toBe(false);
  });
});

describe('closedWindows', () => {
  const press = (over = {}) => ({
    unconfirmedCloses: [{ at: at(200), ...over }],
  });

  it('runs to the end without a confirmed return to public', () => {
    expect(closedWindows(session(press()), 600)).toEqual([
      { start: 195, end: 600 },
    ]);
  });

  it('time the device did not record moves the start earlier, not later', () => {
    const resumes = [{ at: at(100), interruptedAt: at(40), gapSeconds: 60 }];
    expect(closedWindows(session({ ...press(), resumes }, null), 540)).toEqual([
      { start: 135, end: 540 },
    ]);
    // A gap nobody told us about shows in the length of the recording.
    expect(closedWindows(session(press()), 500)[0]!.start).toBe(95);
  });

  it('a return to public after a gap ends where both ends of the recording put it', () => {
    const resumes = [
      { at: at(2400), interruptedAt: at(600), gapSeconds: 1800 },
    ];
    const metadata = {
      unconfirmedCloses: [{ at: at(2800), until: at(3060) }],
      resumes,
    };
    expect(closedWindows(session(metadata, 5400), 3600)).toEqual([
      { start: 995, end: 1265 },
    ]);
    // The gap was shorter than reported: the later position counts.
    expect(closedWindows(session(metadata, 5400), 4000)[0]!.end).toBe(1665);
    // Nothing to check the gap against: it does not shorten closed time.
    expect(closedWindows(session(metadata, null), 3600)[0]!.end).toBe(3065);
  });

  describe('after the device stopped capturing (restart)', () => {
    const closes = [{ at: at(3660) }];
    const interruptedAt = at(3600);
    const end = (stopS: number, metadata: any, length = 3600) =>
      closedWindows(session(metadata, stopS), length);

    it.each([
      ['unconfirmed', { unconfirmedCloses: closes }],
      [
        'kept for the resume',
        { visibilityPendingResume: { visibility: 'in_camera', at: at(3660) } },
      ],
    ])('a press %s closes only the last seconds', (_w, press) => {
      for (const stop of [3900, 7500]) {
        expect(end(stop, { ...press, interruptedAt })).toEqual([
          { start: 3595, end: 3600 },
        ]);
      }
    });

    it('a press before it is counted back from there, not from the stop', () => {
      const metadata = { unconfirmedCloses: [{ at: at(3000) }], interruptedAt };
      expect(end(7500, metadata)).toEqual([{ start: 2995, end: 3600 }]);
      // Lost time nobody reported still moves it earlier.
      expect(end(7500, metadata, 3500)[0]!.start).toBe(2895);
    });

    it('whatever was recorded after it all the same is closed', () => {
      const metadata = { unconfirmedCloses: closes, interruptedAt };
      expect(end(7500, metadata, 5000)).toEqual([{ start: 3595, end: 5000 }]);
    });

    it('a press before the resume closes what came after the resume', () => {
      const metadata = {
        unconfirmedCloses: closes,
        resumes: [{ at: at(4000), interruptedAt, gapSeconds: 400 }],
      };
      expect(end(7500, metadata, 7100)).toEqual([{ start: 3595, end: 7100 }]);
      // A gap nobody reported before: what came after the resume counts.
      expect(end(7500, metadata, 7000)[0]!.start).toBe(3495);
    });
  });

  it('closes everything when the press cannot be placed', () => {
    const lost = { startedAt: undefined, stoppedAt: undefined };
    expect(closedWindows({ ...lost, metadata: press() }, 600)).toEqual([
      { start: 0, end: 600 },
    ]);
    expect(closedWindows(session(press(), null), 100)).toEqual([
      { start: 0, end: 100 },
    ]);
  });
});

describe('closed periods the device lists', () => {
  // 90 minutes, closed from 14:00 to 52:00 and not recorded: 52 minutes.
  const gap = (from = 840, to = 3120, over = {}) => ({
    at: 840,
    wall_start: at(from),
    wall_end: at(to),
    reason: 'closed' as const,
    recorded: false,
    clock_sure: true,
    ...over,
  });
  const windows = (
    press: { at: string; until?: string },
    gaps: any[],
    { length = 3120, segments = [] as any[], metadata = {} } = {}
  ) =>
    closedWindows(
      session({ unconfirmedCloses: [press], ...metadata }, 5400),
      length,
      gaps,
      segments
    );
  const press = { at: at(840), until: at(3120) };
  const all = [{ start: 0, end: 3120 }];

  it('a press they fully cover, within the margin, adds nothing', () => {
    expect(windows(press, [])).toEqual(all);
    expect(windows(press, [gap()])).toEqual([]);
    expect(windows(press, [gap(841, 3115)])).toEqual([]);
    // Not recorded, then recorded: one closure in two entries.
    const length = 3120 + 600;
    const two = [gap(840, 2520), gap(2520, 3120, { recorded: true })];
    expect(windows(press, two, { length })).not.toEqual([]);
    const segments = [{ start: 838, end: 1440, visibility: 'in_camera' }];
    expect(windows(press, two, { length, segments })).toEqual([]);
  });

  // The box closed 1 s after the press or later; the public copy hides 3 s
  // before its closing.
  it.each([1, 2, 4.5])(
    'closed %s s after a press: no more is shown',
    (late) => {
      const closed = 840 + late;
      const segments = [
        { start: 0, end: closed, visibility: 'public' as const },
        { start: closed, end: closed + 1, visibility: 'in_camera' as const },
        { start: closed + 1, end: 3120 + late, visibility: 'public' as const },
      ];
      const options = { length: 3120 + late, segments };
      const found = windows(
        press,
        [gap(closed, 3120, { at: closed })],
        options
      );
      expect(found).toHaveLength(late > 1 ? 1 : 0);
      const starts = closeWindows(segments, found)
        .segments.filter((s) => s.visibility !== 'public')
        .map((s) => s.start - 3);
      expect(Math.min(...starts)).toBeLessThanOrEqual(840);
    }
  );

  it('a period recorded privately must be closed from its start', () => {
    const entry = gap(840, 3120, { recorded: true });
    const from = (start: number) =>
      windows(press, [entry], {
        length: 5400,
        segments: [{ start, end: 3120, visibility: 'in_camera' }],
      });
    expect(from(841)).toEqual([]);
    expect(from(844)).toEqual([{ start: 835, end: 3125 }]);
  });

  it('a press that began before is placed with the pause taken out', () => {
    // The device closed a minute late.
    expect(
      windows(press, [gap(900, 3120, { at: 900 })], { length: 3180 })
    ).toEqual([{ start: 835, end: 905 }]);
    // Pressed once more, and closed until the end, after the pause.
    expect(windows({ at: at(4000) }, [gap()])).toEqual([
      { start: 1715, end: 3120 },
    ]);
    // Before the pause: counted back from the end too.
    expect(windows({ at: at(300), until: at(400) }, [gap()])).toEqual([
      { start: 295, end: 405 },
    ]);
  });

  it.each([
    ['its clock was not sure', gap(840, 3120, { clock_sure: false }), 3120],
    ['it lies outside the session', gap(-3600, -1320), 3120],
    ['the length does not fit', gap(), 3131],
    ['it has no position', gap(840, 3120, { at: undefined }), 3120],
  ])('the press counts as before when %s', (_w, entry, length) => {
    const { start, end } = windows(press, [entry], { length })[0]!;
    expect(start).toBeLessThanOrEqual(835);
    expect(end).toBeGreaterThanOrEqual(845);
  });

  // 90 minutes; each start loses `delay` s, and 1 s is recorded after a stop.
  describe.each([5, 7])('every start %s s late', (delay) => {
    const pauses = [
      [840, 3120],
      [3600, 4200],
      [4500, 4800],
    ] as const;
    it.each([1, 2, 3])('%s closures: the device is still believed', (n) => {
      const closed = pauses.slice(0, n);
      let done = 0;
      const gaps = closed.map(([from, to], i) => {
        const entry = gap(from, to, {
          at: from - done - (i + 1) * delay + i + 1,
        });
        done += to - from;
        return entry;
      });
      const length = 5400 - done - (n + 1) * delay + n;
      for (const [i, [from, to]] of closed.entries()) {
        const until = at(to);
        expect(windows({ at: at(from), until }, gaps, { length })).toEqual([]);
        // Pressed a minute before the device closed.
        const early = { at: at(from - 60), until };
        const found = windows(early, gaps, { length });
        expect(found).toHaveLength(1);
        const { start, end } = found[0]!;
        expect(start).toBeLessThanOrEqual(gaps[i]!.at! - 60);
        expect(end).toBeGreaterThanOrEqual(gaps[i]!.at!);
        expect(end - start).toBeLessThan(100);
      }
    });
  });

  it('a recording much shorter than that is not explained', () => {
    const { start, end } = windows(press, [gap()], { length: 3120 - 25 })[0]!;
    expect([start, end]).toEqual([0, 3095]);
  });

  it('a restart inside the pause is not counted twice', () => {
    const resumes = [
      { at: at(3120), interruptedAt: at(1200), gapSeconds: 1920 },
    ];
    const metadata = { resumes };
    expect(windows({ at: at(4000) }, [gap()], { metadata })).toEqual([
      { start: 1715, end: 3120 },
    ]);
  });

  it('a capture that never came back is not taken for granted after a press', () => {
    const captureAlerts = [
      { kind: 'process_exited', at: at(3120), receivedAt: at(3120) },
    ];
    expect(
      windows({ at: at(4000) }, [], { metadata: { captureAlerts } })
    ).toEqual([{ start: 1715, end: 3120 }]);
    // A restart, or a return to public, began a recording again.
    const resumes = [
      { at: at(3600), interruptedAt: at(3120), gapSeconds: 480 },
    ];
    expect(
      windows({ at: at(4000) }, [], {
        length: 4920,
        metadata: { captureAlerts, resumes },
      })
    ).toEqual([{ start: 3515, end: 4920 }]);
  });

  it('closes a pause nothing closes, and only then', () => {
    const pub = (start: number, end: number) => ({
      start,
      end,
      visibility: 'public' as const,
    });
    const cam = (start: number, end: number) => ({
      start,
      end,
      visibility: 'in_camera' as const,
    });
    const open = [pub(0, 3120)];
    const closed = [pub(0, 839.9), cam(839.9, 840), pub(840, 3120)];
    expect(closeAtPauses(open, [gap()])).toEqual(closed);
    expect(closeAtPauses(closed, [gap()])).toEqual(closed);
    expect(closeAtPauses(open, [gap(0, 9, { at: 0 })])).toEqual(open);
    expect(closeAtPauses(open, [gap(0, 9, { recorded: true })])).toEqual(open);
  });
});

describe('private recordings the declared segments do not account for', () => {
  const MIN = 60;
  const pub = (start: number, end: number) => ({
    start: start * MIN,
    end: end * MIN,
    visibility: 'public' as const,
  });
  const cam = (start: number, end: number) => ({
    ...pub(start, end),
    visibility: 'in_camera' as const,
  });
  type Closure = [from: number, to?: number, recordPrivate?: boolean];
  /** Closures in minutes; the meeting is 90 minutes long. */
  const missing = (
    closures: Closure[],
    segments: any[],
    { length = 90, gaps = [] as any[], metadata = {}, stop = 90 } = {}
  ) =>
    missingPrivateTime(
      session(
        {
          visibility: {
            current: 'public',
            changedAt: at(0),
            transitions: closures.flatMap(
              ([from, to, recordPrivate = true]) => [
                { visibility: 'in_camera', at: at(from * MIN), recordPrivate },
                ...(to === undefined
                  ? []
                  : [{ visibility: 'public', at: at(to * MIN) }]),
              ]
            ),
          },
          ...metadata,
        },
        stop * MIN
      ) as any,
      length * MIN,
      gaps,
      segments,
      T0 + 90 * MIN * 1000
    );
  const gap = (from: number, to: number, over = {}) => ({
    wall_start: at(from * MIN),
    wall_end: at(to * MIN),
    reason: 'closed' as const,
    recorded: false,
    clock_sure: true,
    ...over,
  });

  it('none, when the segments close them', () => {
    expect(missing([[10, 30]], [pub(0, 10), cam(10, 30), pub(30, 90)])).toBe(0);
    // Still closed at the stop; the camera came 7 s late.
    expect(
      missing([[70]], [pub(0, 70), cam(70, 89.8)], { length: 89.88 })
    ).toBeLessThan(10);
    expect(missing([[89.9]], [pub(0, 90)])).toBeLessThan(10);
  });

  it('closures that were not recorded do not count, nor an older box', () => {
    const cut = [pub(0, 10), cam(10, 10.01), pub(10.01, 52)];
    expect(
      missing([[10, 48, false]], cut, { length: 52, gaps: [gap(10, 48)] })
    ).toBe(0);
    const older = { visibility: 'in_camera', at: at(600) };
    expect(
      missing([], [pub(0, 90)], {
        metadata: { visibility: { transitions: [older] } },
      })
    ).toBe(0);
  });

  it('nor does time in them that was not recorded', () => {
    // Closed 10 to 48, the recording switched off after 5 minutes.
    const segments = [pub(0, 10), cam(10, 15), pub(15, 57)];
    for (const clock_sure of [true, false]) {
      expect(
        missing([[10, 48]], segments, {
          length: 57,
          gaps: [gap(15, 48, { clock_sure })],
        })
      ).toBe(0);
    }
    // A restart during it, and a file that ended early without a word.
    const resumes = [
      {
        at: at(30 * MIN),
        interruptedAt: at(20 * MIN),
        gapSeconds: 10 * MIN,
      },
    ];
    expect(
      missing([[10, 48]], [pub(0, 10), cam(10, 38), pub(38, 80)], {
        length: 80,
        metadata: { resumes },
      })
    ).toBe(0);
    expect(missing([[10, 48]], [pub(0, 10), cam(10, 20)], { length: 20 })).toBe(
      0
    );
  });

  it('a return only the device knows of ends them, when its clock is sure', () => {
    const segments = [pub(0, 10), cam(10, 15), pub(15, 90)];
    const entry = (over = {}) => ({
      gaps: [gap(10.02, 15, { recorded: true, ...over })],
    });
    expect(missing([[10]], segments, entry())).toBe(0);
    // Declared shorter than the device itself says.
    const cut = [pub(0, 10), cam(10, 10.02), pub(10.02, 90)];
    expect(missing([[10]], cut, entry())).toBeGreaterThan(4 * MIN);
    for (const other of [
      { clock_sure: false },
      { recorded: false, wall_end: at(10.5 * MIN) },
      { wall_start: at(9 * MIN) },
    ]) {
      expect(missing([[10]], segments, entry(other))).toBeGreaterThan(70 * MIN);
    }
  });

  it('are found when a clock that went back moved the closed part away', () => {
    // A restart at 30; the box declares a moment instead of 10 to 31.
    const resumes = [
      { at: at(31 * MIN), interruptedAt: at(30 * MIN), gapSeconds: 60 },
    ];
    const found = (segments: any[]) =>
      missing([[10, 31]], segments, {
        length: 50,
        stop: 51,
        metadata: { resumes },
      });
    expect(found([pub(0, 30), cam(30, 30.01), pub(30.01, 50)])).toBeGreaterThan(
      19 * MIN
    );
    expect(found([pub(0, 10), cam(10, 17), pub(17, 50)])).toBeGreaterThan(
      12 * MIN
    );
    // The file itself limits how much a wrong gap explains.
    resumes[0]!.gapSeconds = 3600;
    expect(found([pub(0, 30), cam(30, 30.01), pub(30.01, 50)])).toBeGreaterThan(
      19 * MIN
    );
  });
});

describe('closeWindows', () => {
  const pub = (start: number, end: number) => ({
    start,
    end,
    visibility: 'public' as const,
  });
  const cam = (start: number, end: number) => ({
    start,
    end,
    visibility: 'in_camera' as const,
  });

  it('cuts the window out and reports only time the device called public', () => {
    expect(
      closeWindows(
        [pub(0, 100), cam(100, 200), pub(200, 300)],
        [{ start: 80, end: 210 }]
      )
    ).toEqual({
      segments: [
        pub(0, 80),
        cam(80, 100),
        cam(100, 200),
        cam(200, 210),
        pub(210, 300),
      ],
      hidden: [
        { start: 80, end: 100 },
        { start: 200, end: 210 },
      ],
    });
  });

  it('hides nothing when the device had it closed already', () => {
    const segments = [pub(0, 100), cam(100, 200)];
    expect(closeWindows(segments, [{ start: 120, end: 150 }])).toEqual({
      segments,
      hidden: [],
    });
  });

  it('leaves segments it cannot read as they are', () => {
    const segments = [{ start: NaN, end: 5, visibility: 'public' as const }];
    expect(closeWindows(segments, [{ start: 0, end: 5 }]).segments).toBe(
      segments
    );
  });
});
