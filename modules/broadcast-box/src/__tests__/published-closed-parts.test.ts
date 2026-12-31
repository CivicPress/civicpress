import { describe, it, expect, vi } from 'vitest';
import {
  needsWithdrawal,
  PublishedClosedPartsSweep,
} from '../services/published-closed-parts.js';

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
  ])('%s', (_what, capture, metadata, expected) => {
    expect(needsWithdrawal({ ...base, ...capture }, metadata)).toBe(expected);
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

  it('keeps the variant in storage when the original is missing', async () => {
    const t = setup([record('a', { public_file: 'pub-a' })]);
    t.storage.getFileById.mockResolvedValue(null);
    expect(await t.sweep.runOnce()).toMatchObject({ withdrawn: 1 });
    expect(t.storage.deleteFile).not.toHaveBeenCalled();
    expect(t.alerts.closedPartWithdrawn).toHaveBeenCalledWith(
      expect.objectContaining({ canRemake: false })
    );
  });

  it('never deletes the original, even if the record points at it', async () => {
    const t = setup([record('a', { public_file: 'raw-1' })]);
    await t.sweep.runOnce();
    expect(t.storage.deleteFile).not.toHaveBeenCalled();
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
