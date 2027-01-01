import { describe, it, expect } from 'vitest';
import {
  closedWindows,
  closeWindows,
  hadClosedTime,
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
  const press = (over = {}) => ({ unconfirmedCloses: [{ at: at(200), ...over }] });

  it('runs to the end without a confirmed return to public', () => {
    expect(closedWindows(session(press()), 600)).toEqual([
      { start: 195, end: 600 },
    ]);
  });

  it('time the device did not record moves the start earlier, not later', () => {
    const resumes = [{ at: at(100), interruptedAt: at(40), gapSeconds: 60 }];
    expect(
      closedWindows(session({ ...press(), resumes }, null), 540)
    ).toEqual([{ start: 135, end: 540 }]);
    // A gap nobody told us about shows in the length of the recording.
    expect(closedWindows(session(press()), 500)[0]!.start).toBe(95);
  });

  it('a return to public after a gap ends where both ends of the recording put it', () => {
    const resumes = [{ at: at(2400), interruptedAt: at(600), gapSeconds: 1800 }];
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
