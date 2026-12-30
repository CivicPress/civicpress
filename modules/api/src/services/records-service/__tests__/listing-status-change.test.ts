import { describe, it, expect, vi } from 'vitest';

vi.mock('@civicpress/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  userCan: vi.fn(async () => true),
}));

import { RecordsListing, type RecordsListingDeps } from '../listing.js';

/**
 * changeRecordStatus writes ONLY the status keys, through the guarded update:
 * re-sending the metadata snapshot it read would revert a capture/transcript
 * write that landed between its read and its write.
 */
describe('RecordsListing.changeRecordStatus', () => {
  it('sends only the status keys, through updateRecordFromUserInput', async () => {
    const record = {
      id: 'r1',
      title: 'T',
      type: 'session',
      status: 'proposed',
      metadata: {
        tags: ['x'],
        capture: { av_file: 'raw', public_file: 'pub' },
        media: { transcript: 't.vtt' },
      },
    };
    const updateRecord = vi.fn();
    const updateRecordFromUserInput = vi.fn(async () => ({
      ...record,
      status: 'archived',
    }));
    const deps = {
      recordManager: {
        getRecord: vi.fn(async () => record),
        updateRecord,
        updateRecordFromUserInput,
      },
      workflowManager: {
        validateTransition: vi.fn(async () => ({ valid: true })),
      },
    } as unknown as RecordsListingDeps;

    const out = await new RecordsListing(deps).changeRecordStatus(
      'r1',
      'archived',
      { id: 1, username: 'clerk', role: 'clerk' } as never,
      'done'
    );

    expect(out.success).toBe(true);
    expect(updateRecord).not.toHaveBeenCalled();
    expect(updateRecordFromUserInput).toHaveBeenCalledTimes(1);
    const [id, request] = updateRecordFromUserInput.mock
      .calls[0] as unknown as [
      string,
      { status: string; metadata: Record<string, unknown> },
    ];
    expect(id).toBe('r1');
    expect(request.status).toBe('archived');
    expect(Object.keys(request.metadata).sort()).toEqual([
      'previousStatus',
      'statusChangeComment',
      'statusChangedAt',
      'statusChangedBy',
    ]);
    expect(request.metadata.previousStatus).toBe('proposed');
  });
});
