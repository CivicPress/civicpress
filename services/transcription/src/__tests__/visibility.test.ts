/**
 * The FA-BB-002 fail-closed visibility matrix — shared by the transcription
 * worker and the broadcast-box redaction worker, so this suite is the spec.
 */

import { describe, it, expect } from 'vitest';
import {
  declaresClosedPart,
  mergeRanges,
  padRanges,
  resolveVisibility,
  subtractRanges,
} from '../visibility.js';

describe('range math', () => {
  it('mergeRanges sorts, merges overlaps and touching ranges, drops empties', () => {
    expect(
      mergeRanges([
        { start: 10, end: 20 },
        { start: 0, end: 5 },
        { start: 4, end: 8 },
        { start: 8, end: 9 },
        { start: 30, end: 30 }, // empty → dropped
      ])
    ).toEqual([
      { start: 0, end: 9 },
      { start: 10, end: 20 },
    ]);
  });

  it('subtractRanges cuts holes and drops slivers', () => {
    expect(
      subtractRanges(
        [{ start: 0, end: 100 }],
        [
          { start: 10, end: 20 },
          { start: 50, end: 60 },
        ]
      )
    ).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 50 },
      { start: 60, end: 100 },
    ]);
    // Fully consumed → nothing left.
    expect(
      subtractRanges([{ start: 5, end: 10 }], [{ start: 0, end: 20 }])
    ).toEqual([]);
  });

  it('padRanges expands, clamps to [0, ceiling] and merges the result', () => {
    expect(
      padRanges(
        [
          { start: 2, end: 5 },
          { start: 12, end: 14 },
        ],
        3,
        5,
        15
      )
    ).toEqual([{ start: 0, end: 15 }]); // [−1→0,10] + [9,19→15] merge
  });
});

describe('resolveVisibility — fail-closed matrix', () => {
  const PADS = { leadPadS: 3, trailPadS: 5 };

  it('HOLDS on absent capture / absent segments / empty segments', () => {
    expect(resolveVisibility(undefined).kind).toBe('hold');
    expect(resolveVisibility({ av_file: 'x' }).kind).toBe('hold');
    expect(resolveVisibility({ av_file: 'x', segments: [] }).kind).toBe('hold');
  });

  it('HOLDS on malformed segments (untrustworthy manifest hides everything)', () => {
    expect(
      resolveVisibility({
        segments: [
          { start: 0, end: 10, visibility: 'public' },
          { start: 10, end: 5, visibility: 'public' }, // end <= start
        ],
      }).kind
    ).toBe('hold');
    expect(
      resolveVisibility({
        segments: [{ start: Number.NaN, end: 10, visibility: 'public' }],
      }).kind
    ).toBe('hold');
  });

  it('all_public via the explicit attestation flag (no segments needed)', () => {
    expect(resolveVisibility({ all_public: true }).kind).toBe('all_public');
    expect(
      resolveVisibility({ all_public: true, segments: [] }).kind
    ).toBe('all_public');
  });

  it('all_public via a full-timeline all-public segment cover', () => {
    expect(
      resolveVisibility({
        duration_s: 60,
        segments: [
          { start: 0, end: 30, visibility: 'public' },
          { start: 30, end: 60, visibility: 'public' },
        ],
      }).kind
    ).toBe('all_public');
  });

  it('a public cover with a gap is NOT all_public — the gap is hidden', () => {
    const d = resolveVisibility(
      {
        duration_s: 100,
        segments: [
          { start: 0, end: 40, visibility: 'public' },
          { start: 60, end: 100, visibility: 'public' }, // [40,60] undeclared
        ],
      },
      PADS
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    expect(d.hiddenRanges).toEqual([{ start: 37, end: 65 }]); // gap padded 3/5
    expect(d.publicRanges).toEqual([
      { start: 0, end: 37 },
      { start: 65, end: 100 },
    ]);
  });

  it('partial: hidden windows are padded and public ranges shrink accordingly', () => {
    const d = resolveVisibility(
      {
        duration_s: 15,
        segments: [
          { start: 0, end: 5, visibility: 'public' },
          { start: 5, end: 10, visibility: 'in_camera' },
          { start: 10, end: 15, visibility: 'public' },
        ],
      },
      PADS
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    expect(d.hiddenRanges).toEqual([{ start: 2, end: 15 }]);
    expect(d.publicRanges).toEqual([{ start: 0, end: 2 }]);
  });

  it('an unknown visibility label is hidden (fail-closed), never public', () => {
    const d = resolveVisibility(
      {
        duration_s: 30,
        segments: [
          { start: 0, end: 20, visibility: 'public' },
          { start: 20, end: 30, visibility: 'confidential' as any },
        ],
      },
      PADS
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    expect(d.hiddenRanges).toEqual([{ start: 17, end: 30 }]);
    expect(d.publicRanges).toEqual([{ start: 0, end: 17 }]);
  });

  it('none_public when everything is in-camera', () => {
    const d = resolveVisibility(
      {
        duration_s: 10,
        segments: [{ start: 0, end: 10, visibility: 'in_camera' }],
      },
      PADS
    );
    expect(d.kind).toBe('none_public');
  });

  it('none_public when padding consumes every public range', () => {
    const d = resolveVisibility(
      {
        duration_s: 12,
        segments: [
          { start: 0, end: 2, visibility: 'public' }, // eaten by the lead pad
          { start: 2, end: 12, visibility: 'in_camera' },
        ],
      },
      PADS
    );
    expect(d.kind).toBe('none_public');
  });

  it('clamps padded hidden windows to the actual media duration', () => {
    const d = resolveVisibility(
      {
        duration_s: 20,
        segments: [
          { start: 0, end: 10, visibility: 'public' },
          { start: 10, end: 20, visibility: 'in_camera' },
        ],
      },
      { ...PADS, mediaDurationS: 22.5 } // ffprobe says the MP4 is longer
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    // Trail pad extends into the real file tail: [10−3, 20+5 → clamp 22.5].
    expect(d.hiddenRanges).toEqual([{ start: 7, end: 22.5 }]);
    expect(d.publicRanges).toEqual([{ start: 0, end: 7 }]);
  });

  it('in-camera wins where segments contradict (overlap public ∩ in_camera)', () => {
    const d = resolveVisibility(
      {
        duration_s: 30,
        segments: [
          { start: 0, end: 20, visibility: 'public' },
          { start: 10, end: 30, visibility: 'in_camera' },
        ],
      },
      { leadPadS: 0, trailPadS: 0 }
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    expect(d.publicRanges).toEqual([{ start: 0, end: 10 }]);
  });

  // FA-BB-002 (re-audit): a media file LONGER than its declared timeline must
  // NOT be treated as all_public — the undeclared tail is UNKNOWN → hidden.
  it('does not publish an undeclared tail when the media is longer than declared', () => {
    const d = resolveVisibility(
      {
        duration_s: 60,
        segments: [{ start: 0, end: 60, visibility: 'public' }],
      },
      { leadPadS: 0, trailPadS: 0, mediaDurationS: 120 } // ffprobe: real MP4 is 120s
    );
    expect(d.kind).toBe('partial'); // NOT all_public
    if (d.kind !== 'partial') return;
    expect(d.publicRanges).toEqual([{ start: 0, end: 60 }]);
    expect(d.hiddenRanges).toEqual([{ start: 60, end: 120 }]); // tail hidden
  });

  // FA-BB-002 (re-verify): a leading sub-epsilon in_camera window must NOT ride
  // out as all_public — the full-cover public span must begin at exactly 0.
  it('does not treat a leading in_camera window as all_public', () => {
    const d = resolveVisibility(
      {
        duration_s: 100,
        segments: [
          { start: 0, end: 0.4, visibility: 'in_camera' },
          { start: 0.4, end: 100, visibility: 'public' },
        ],
      },
      { leadPadS: 0, trailPadS: 0, mediaDurationS: 100 }
    );
    expect(d.kind).toBe('partial'); // NOT all_public
    if (d.kind !== 'partial') return;
    expect(d.hiddenRanges).toEqual([{ start: 0, end: 0.4 }]);
  });

  it.each([0.5, 0.04])('hides a declared closed tail of %s s', (length) => {
    const d = resolveVisibility(
      {
        duration_s: 24,
        segments: [
          { start: 0, end: 24 - length, visibility: 'public' },
          { start: 24 - length, end: 24, visibility: 'in_camera' },
        ],
      },
      { ...PADS, mediaDurationS: 24 }
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    expect(d.hiddenRanges).toEqual([{ start: 24 - length - 3, end: 24 }]);
  });

  it('hides a tiny closed part in the middle and at the start', () => {
    const middle = resolveVisibility(
      {
        duration_s: 100,
        segments: [
          { start: 0, end: 50, visibility: 'public' },
          { start: 50, end: 50.03, visibility: 'in_camera' },
          { start: 50.03, end: 100, visibility: 'public' },
        ],
      },
      PADS
    );
    expect(middle).toMatchObject({
      kind: 'partial',
      hiddenRanges: [{ start: 47, end: 55.03 }],
    });
    const start = resolveVisibility(
      {
        duration_s: 100,
        segments: [
          { start: 0, end: 0.03, visibility: 'in_camera' },
          { start: 0.03, end: 100, visibility: 'public' },
        ],
      },
      PADS
    );
    expect(start).toMatchObject({
      kind: 'partial',
      hiddenRanges: [{ start: 0, end: 5.03 }],
    });
  });

  it('still tolerates an undeclared tail of half a second', () => {
    const segments = [{ start: 0, end: 60, visibility: 'public' as const }];
    expect(resolveVisibility({ segments }, { mediaDurationS: 60.5 }).kind).toBe(
      'all_public'
    );
    expect(resolveVisibility({ segments }, { mediaDurationS: 60.6 }).kind).toBe(
      'partial'
    );
  });

  // FA-BB-002 (re-audit): with a mix of public + in_camera segments, an
  // UNCOVERED gap between segments is UNKNOWN and must be hidden, not published.
  it('hides an uncovered gap in a mixed-visibility timeline', () => {
    const d = resolveVisibility(
      {
        duration_s: 30,
        segments: [
          { start: 0, end: 10, visibility: 'public' },
          // gap 10–20 is declared by NOTHING → UNKNOWN
          { start: 20, end: 30, visibility: 'in_camera' },
        ],
      },
      { leadPadS: 0, trailPadS: 0, mediaDurationS: 30 }
    );
    expect(d.kind).toBe('partial');
    if (d.kind !== 'partial') return;
    expect(d.publicRanges).toEqual([{ start: 0, end: 10 }]);
    // Both the uncovered gap (10–20) and the in_camera window (20–30) are hidden.
    expect(d.hiddenRanges).toEqual([{ start: 10, end: 30 }]);
  });
});

describe('resolveVisibility: a manual publish (all_public) and declared closed parts', () => {
  const PADS = { leadPadS: 3, trailPadS: 5 };
  const closed = (start: number, end: number) => ({
    start,
    end,
    visibility: 'in_camera' as const,
  });
  const open = (start: number, end: number) => ({
    start,
    end,
    visibility: 'public' as const,
  });

  it('keeps a declared closed part hidden, padding included', () => {
    expect(
      resolveVisibility(
        {
          all_public: true,
          duration_s: 100,
          segments: [open(0, 40), closed(40, 60), open(60, 100)],
        },
        PADS
      )
    ).toEqual({
      kind: 'partial',
      hiddenRanges: [{ start: 37, end: 65 }],
      publicRanges: [
        { start: 0, end: 37 },
        { start: 65, end: 100 },
      ],
    });
  });

  it('vouches for gaps and for the tail, never for the closed part', () => {
    expect(
      resolveVisibility(
        {
          all_public: true,
          duration_s: 100,
          segments: [open(0, 20), closed(40, 60), open(80, 90)],
        },
        { ...PADS, mediaDurationS: 130 }
      )
    ).toEqual({
      kind: 'partial',
      hiddenRanges: [{ start: 37, end: 65 }],
      publicRanges: [
        { start: 0, end: 37 },
        { start: 65, end: 130 },
      ],
    });
  });

  it('is all_public when every declared segment is public', () => {
    expect(
      resolveVisibility(
        { all_public: true, duration_s: 100, segments: [open(10, 40)] },
        { ...PADS, mediaDurationS: 130 }
      ).kind
    ).toBe('all_public');
  });

  it('a meeting declared closed throughout has nothing public', () => {
    expect(
      resolveVisibility(
        { all_public: true, duration_s: 60, segments: [closed(0, 60)] },
        { ...PADS, mediaDurationS: 90 }
      ).kind
    ).toBe('none_public');
  });

  it('a recording that ended closed keeps its undeclared tail closed', () => {
    const d = resolveVisibility(
      {
        all_public: true,
        duration_s: 60,
        segments: [open(0, 40), closed(40, 60)],
      },
      { ...PADS, mediaDurationS: 90 }
    );
    expect(d).toMatchObject({ publicRanges: [{ start: 0, end: 37 }] });
  });

  it('a closed segment wins over an overlapping public one', () => {
    const d = resolveVisibility(
      {
        all_public: true,
        duration_s: 100,
        segments: [open(0, 100), closed(40, 60)],
      },
      PADS
    );
    expect(d).toMatchObject({ hiddenRanges: [{ start: 37, end: 65 }] });
  });

  it.each([
    ['bad times', [{ start: 10, end: 5, visibility: 'in_camera' }]],
    ['a missing time', [{ end: 5, visibility: 'in_camera' }]],
    ['an unknown label', [{ start: 0, end: 5, visibility: 'confidential' }]],
    ['no label', [{ start: 0, end: 5 }]],
    ['a null entry', [null]],
    ['not a list', { start: 0, end: 5 }],
  ])('HOLDS on segments with %s', (_what, segments) => {
    expect(
      resolveVisibility({ all_public: true, segments: segments as never }).kind
    ).toBe('hold');
  });

  it.each([
    ['of this recording', 'raw-2', 'all_public'],
    ['of another recording', 'raw-1', 'hold'],
    ['written before it was recorded', undefined, 'all_public'],
    ['that name no recording', null, 'all_public'],
  ])('segments %s', (_what, segments_av_file, kind) => {
    for (const all_public of [true, undefined]) {
      expect(
        resolveVisibility({
          av_file: 'raw-2',
          all_public,
          segments: [open(0, 60)],
          segments_av_file,
        }).kind
      ).toBe(kind);
    }
  });

  it('declaresClosedPart: any label but public', () => {
    expect(declaresClosedPart(undefined)).toBe(false);
    expect(declaresClosedPart([])).toBe(false);
    expect(declaresClosedPart([open(0, 1)])).toBe(false);
    expect(declaresClosedPart([open(0, 1), closed(1, 2)])).toBe(true);
    expect(declaresClosedPart([{ start: 0, end: 1, visibility: 'x' }])).toBe(
      true
    );
  });
});
