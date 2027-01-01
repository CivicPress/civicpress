import { describe, it, expect, vi } from 'vitest';
import {
  minutesAfterWithdrawal,
  needsWithdrawal,
  PublishedClosedPartsSweep,
  withdrawnTranscript,
} from '../services/published-closed-parts.js';
import { BroadcastBoxAlerts } from '../services/operator-alerts.js';

const CLOSED = [
  { start: 0, end: 20, visibility: 'public' },
  { start: 20, end: 40, visibility: 'in_camera' },
];
const base = {
  av_file: 'raw-1',
  all_public: true,
  redaction_status: 'complete',
  segments: CLOSED,
};
const line = (start: number, end: number) => ({
  media: { transcript_data: { segments: [{ start, end, text: 'x' }] } },
});

describe('needsWithdrawal', () => {
  it.each([
    ['a video made before the rule', { public_file: 'p' }, {}, true],
    ['a video made with it', { public_file: 'p', closed_parts_rule: 1 }, {}, false],
    ['text from the closed part', {}, line(25, 30), true],
    ['text next to it only', {}, line(5, 20), false],
    ['a transcript without times', {}, { media: { transcript: 'x' } }, true],
    ['nothing published', {}, {}, false],
    ['no declared closed part', { public_file: 'p', segments: [CLOSED[0]] }, {}, false],
    ['no segments at all', { public_file: 'p', segments: undefined }, {}, false],
    ['not published by hand', { public_file: 'p', all_public: null }, {}, false],
    [
      'published by hand, then retried',
      { all_public: null, published_by_hand_at: 'then' },
      line(25, 30),
      true,
    ],
  ])('%s', (_what, capture, metadata, expected) => {
    expect(needsWithdrawal({ ...base, ...capture }, metadata)).toBe(expected);
  });
});

describe('minutes made from the transcript', () => {
  const said = [
    { start: 1, end: 5, text: 'welcome' },
    { start: 6, end: 9, text: 'all present' },
    { start: 25, end: 30, text: 'the legal matter' },
    { start: 50, end: 55, text: 'back in public' },
  ];
  const metadata = {
    transcript_status: 'automated',
    media: { transcript_data: { segments: said } },
    topics: [
      { title: 'Opening', description: 'welcome all present' },
      { title: 'Legal', description: 'the legal matter', votes: [] },
      { title: 'Written', description: 'The clerk on the legal matter' },
      { title: 'Closing', description: 'back in public' },
    ],
  };

  it('adopted: only untouched text from the closed part is removed', () => {
    const adopted = { ...metadata, minutes_status: 'approved' };
    const patch = withdrawnTranscript(adopted, CLOSED);
    expect(patch).not.toHaveProperty('minutes_status');
    expect(patch.topics).toEqual([
      metadata.topics[0],
      { title: 'Legal', votes: [] },
      metadata.topics[2],
      metadata.topics[3],
    ]);
    expect(minutesAfterWithdrawal(adopted)).toBe('kept');
  });

  it('draft: removed as a whole', () => {
    const draft = { ...metadata, minutes_status: 'draft' };
    const patch = withdrawnTranscript(draft, CLOSED);
    expect('topics' in patch && patch.topics === undefined).toBe(true);
    expect(minutesAfterWithdrawal(draft)).toBe('removed');
    expect(minutesAfterWithdrawal({ minutes_status: 'draft' })).toBeUndefined();
  });

  it.each([
    ['kept' as const, 'CHECK THE MINUTES NOW'],
    ['removed' as const, 'open draft'],
  ])('%s: the alert says what to check', async (minutes, text) => {
    const systemError = vi.fn(async () => 1);
    const alerts = new BroadcastBoxAlerts(() => ({ systemError }) as any);
    await alerts.closedPartWithdrawn({
      recordId: 'a',
      original: 'present',
      minutes,
    });
    expect(systemError).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining(text) })
    );
    await alerts.closedPartWithdrawn({ recordId: 'a', original: 'present' });
    expect((systemError.mock.calls as any)[1][0].body).not.toContain(text);
  });
});

describe('PublishedClosedPartsSweep', () => {
  const record = (id: string, capture: Record<string, unknown>) => ({
    id,
    title: `Meeting ${id}`,
    metadata: { capture: { ...base, ...capture } },
  });
  function setup(rows: any[]) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const order: string[] = [];
    const records = {
      listRecords: vi.fn(async () => ({
        records: rows.map((r) => ({
          id: r.id,
          metadata: JSON.stringify(r.metadata),
        })),
      })),
      getRecord: vi.fn(async (id: string) => byId.get(id) ?? null),
      mergeCapture: vi.fn(async (id: string, patch: any, _u: any, o: any) => {
        const rec = byId.get(id)!;
        if (!o.precondition(rec.metadata.capture)) return null;
        o.patchMetadata({ ...rec.metadata });
        rec.metadata.capture = { ...rec.metadata.capture, ...patch };
        order.push(`withdraw:${id}`);
        return rec.metadata.capture;
      }),
    };
    const alerts = {
      closedPartWithdrawn: vi.fn(async (i: any) => {
        order.push(`alert:${i.recordId}`);
        return 1;
      }),
      closedPartWithdrawFailed: vi.fn(async () => 1),
    };
    const storage = {
      getFileById: vi.fn(async (id: string): Promise<any> => ({ id })),
      deleteFile: vi.fn(async (id: string) => {
        order.push(`delete:${id}`);
        return true;
      }),
    };
    const sweep = new PublishedClosedPartsSweep({
      records: records as any,
      storage: storage as any,
      alerts,
    });
    return { sweep, records, alerts, storage, order, byId };
  }

  it('alerts, takes it offline, deletes the variant; a second pass does nothing', async () => {
    const t = setup([
      record('a', { public_file: 'pub-a' }),
      record('b', { public_file: 'pub-b', segments: undefined }),
      record('c', { public_file: 'pub-c', all_public: undefined }),
    ]);
    expect(await t.sweep.runOnce()).toEqual({ withdrawn: 1, failed: 0 });
    expect(t.order).toEqual(['alert:a', 'withdraw:a', 'delete:pub-a']);
    expect(t.byId.get('b').metadata.capture.public_file).toBe('pub-b');
    // Not published by hand, by its row: the record is not even read.
    expect(t.records.getRecord.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);

    expect(await t.sweep.runOnce()).toEqual({ withdrawn: 0, failed: 0 });
    expect(t.alerts.closedPartWithdrawn).toHaveBeenCalledTimes(1);
  });

  it('finds one that was retried since, and says its minutes are kept', async () => {
    const r = record('a', {
      public_file: 'pub-a',
      all_public: null,
      published_by_hand_at: 'then',
    });
    Object.assign(r.metadata, {
      minutes_status: 'approved',
      topics: [{ title: 'Legal' }],
    });
    const t = setup([r]);
    expect(await t.sweep.runOnce()).toMatchObject({ withdrawn: 1 });
    expect(t.alerts.closedPartWithdrawn).toHaveBeenCalledWith(
      expect.objectContaining({ minutes: 'kept' })
    );
    expect(await t.sweep.runOnce()).toEqual({ withdrawn: 0, failed: 0 });
  });

  it('keeps the variant in storage when the original is missing', async () => {
    const t = setup([record('a', { public_file: 'pub-a' })]);
    t.storage.getFileById.mockResolvedValue(null);
    expect(await t.sweep.runOnce()).toMatchObject({ withdrawn: 1 });
    expect(t.storage.deleteFile).not.toHaveBeenCalled();
    expect(t.alerts.closedPartWithdrawn).toHaveBeenCalledWith(
      expect.objectContaining({ original: 'missing' })
    );
  });

  it('never deletes the original, even if the record points at it', async () => {
    const t = setup([record('a', { public_file: 'raw-1' })]);
    await t.sweep.runOnce();
    expect(t.storage.deleteFile).not.toHaveBeenCalled();
  });

  it('finds an automatic publication whose transcript or video is in doubt', async () => {
    const auto = { all_public: undefined, closed_parts_rule: 1 };
    const withLine = (id: string, start: number, end: number) => {
      const r: any = record(id, auto);
      r.metadata.media = { transcript_data: { segments: [{ start, end }] } };
      return r;
    };
    const t = setup([
      record('changed', {
        public_file: 'pub-1',
        all_public: undefined,
        manifest_changed_after_redaction_at: 'then',
      }),
      record('made-right', {
        ...auto,
        public_file: 'pub-2',
        manifest_changed_after_redaction_at: 'then',
      }),
      withLine('inside', 25, 26),
      withLine('before', 0, 1),
    ]);
    expect(await t.sweep.runOnce()).toEqual({ withdrawn: 2, failed: 0 });
    expect(t.order.filter((o) => o.startsWith('withdraw'))).toEqual([
      'withdraw:changed',
      'withdraw:inside',
    ]);
  });

  it('judges a transcript by the recording it was made from', async () => {
    const r: any = record('a', {
      av_file: 'raw-2',
      transcript_av_file: 'raw-1',
      all_public: undefined,
      public_file: 'pub-2',
      closed_parts_rule: 1,
    });
    r.metadata.media = {
      transcript_data: { segments: [{ start: 25, end: 26 }] },
    };
    const t = setup([r]);
    expect(await t.sweep.runOnce()).toEqual({ withdrawn: 0, failed: 0 });
    expect(t.byId.get('a').metadata.capture.public_file).toBe('pub-2');
    // Control: the same transcript, made from the current recording.
    r.metadata.capture.transcript_av_file = 'raw-2';
    expect(await t.sweep.runOnce()).toMatchObject({ withdrawn: 1 });
  });

  it('an original that could not be looked up is not called missing', async () => {
    const t = setup([record('a', { public_file: 'pub-a' })]);
    t.storage.getFileById.mockRejectedValue(new Error('storage down'));
    await t.sweep.runOnce();
    expect(t.alerts.closedPartWithdrawn).toHaveBeenCalledWith(
      expect.objectContaining({ original: 'unknown', underway: true })
    );
    expect(t.storage.deleteFile).not.toHaveBeenCalled();
  });

  it('a later success closes the alert of a failure', async () => {
    const t = setup([record('a', { public_file: 'pub-a' })]);
    const rows: any[] = [];
    const alerts = new BroadcastBoxAlerts(() => ({
      systemError: async (input: any) =>
        rows.push({ id: rows.length + 1, status: 'unread', ...input }),
      list: async () => ({ notifications: rows }),
      dismiss: async (id: number) => {
        rows[id - 1].status = 'dismissed';
        return true;
      },
    }));
    const sweep = () =>
      new PublishedClosedPartsSweep({
        records: t.records as any,
        storage: t.storage as any,
        alerts,
      });
    t.records.mergeCapture.mockRejectedValueOnce(new Error('lock timeout'));
    await sweep().runOnce();
    expect(rows.map((r) => [r.title, r.status])).toEqual([
      ['Public recording being taken offline: Meeting a', 'unread'],
      ['A closed part may still be public: a', 'unread'],
    ]);
    await sweep().runOnce(); // also after a restart
    expect(rows[1].status).toBe('dismissed');
  });

  it('a failure is reported and tried again', async () => {
    const t = setup([record('a', { public_file: 'pub-a' })]);
    t.records.mergeCapture.mockRejectedValueOnce(new Error('lock timeout'));
    t.sweep.start(1, 5);
    try {
      await vi.waitFor(() => expect(t.order).toContain('delete:pub-a'));
      expect(t.alerts.closedPartWithdrawFailed).toHaveBeenCalledTimes(1);
    } finally {
      t.sweep.stop();
    }
  });
});
