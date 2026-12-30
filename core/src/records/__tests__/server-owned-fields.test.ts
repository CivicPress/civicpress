import { describe, it, expect } from 'vitest';
import {
  guardServerOwnedFieldsOnUpdate,
  keepServerOwnedFields,
  stripServerOwnedFields,
} from '../server-owned-fields.js';

const rec = (id: string, category = 'Document') => ({
  id,
  path: `/api/v1/storage/files/${id}`,
  original_name: id,
  category,
});

describe('keepServerOwnedFields', () => {
  const record = {
    metadata: JSON.stringify({
      tags: ['old'],
      capture: {
        av_file: 'raw',
        public_file: 'pub',
        redaction_status: 'complete',
      },
      transcript_status: 'automated',
      media: {
        transcript: 't.vtt',
        transcript_data: { text: 'hi' },
        livestream: 'old',
      },
      document_number: 'BL-2026-001',
    }),
    attachedFiles: JSON.stringify([
      rec('a'),
      rec('b'),
      rec('pub', 'Recording'),
    ]),
  };

  it('keeps server paths from the record and the rest from the draft', () => {
    const out = keepServerOwnedFields(record, {
      metadata: {
        tags: ['new'],
        capture: {
          av_file: 'raw',
          redaction_status: 'pending',
          public_file: null,
        },
        media: { livestream: 'new' },
        document_number: 'BL-2026-999',
      },
      attachedFiles: [rec('a')],
    });
    expect(out.metadata).toEqual({
      tags: ['new'],
      capture: {
        av_file: 'raw',
        public_file: 'pub',
        redaction_status: 'complete',
      },
      transcript_status: 'automated',
      media: {
        livestream: 'new',
        transcript: 't.vtt',
        transcript_data: { text: 'hi' },
      },
      document_number: 'BL-2026-001',
    });
    expect(out.attachedFiles?.map((f) => f.id)).toEqual(['a', 'pub']);
  });

  it('does not duplicate a server attachment the draft already lists', () => {
    const out = keepServerOwnedFields(record, {
      metadata: {},
      attachedFiles: [rec('pub', 'Recording'), rec('b')],
    });
    expect(out.attachedFiles?.map((f) => f.id)).toEqual(['pub', 'b']);
  });

  it('uses the draft value where the record holds none, and changes nothing else', () => {
    const out = keepServerOwnedFields(
      { metadata: JSON.stringify({ tags: [] }), attachedFiles: '[]' },
      { metadata: { document_number: 'X-1', tags: ['t'] }, attachedFiles: [] }
    );
    expect(out).toEqual({
      metadata: { document_number: 'X-1', tags: ['t'] },
      attachedFiles: [],
    });
  });

  it('an absent draft attachment list keeps the record list (row and file agree)', () => {
    const out = keepServerOwnedFields(record, { metadata: {} });
    expect(out.attachedFiles?.map((f) => f.id)).toEqual(['a', 'b', 'pub']);
  });

  it('an empty draft attachment list removes all but the server attachment', () => {
    const out = keepServerOwnedFields(record, {
      metadata: {},
      attachedFiles: [],
    });
    expect(out.attachedFiles?.map((f) => f.id)).toEqual(['pub']);
  });

  it('drops server-owned keys the record does not hold instead of taking the draft value', () => {
    const out = keepServerOwnedFields(
      { metadata: JSON.stringify({ tags: [] }), attachedFiles: '[]' },
      {
        metadata: {
          tags: ['t'],
          capture: { av_file: 'other', redaction_status: 'pending' },
          transcript_status: 'automated',
          media: { transcript: 'forged.vtt', livestream: 'l' },
        },
        attachedFiles: [],
      }
    );
    expect(out.metadata).toEqual({ tags: ['t'], media: { livestream: 'l' } });
  });

  it('does not mutate its inputs', () => {
    const draftMeta = { media: { livestream: 'x' } };
    keepServerOwnedFields(record, { metadata: draftMeta, attachedFiles: [] });
    expect(draftMeta).toEqual({ media: { livestream: 'x' } });
  });
});

describe('stripServerOwnedFields', () => {
  it('removes every server-owned path, drops a parent it emptied, keeps the rest', () => {
    const input = {
      tags: ['t'],
      capture: { av_file: 'x' },
      transcript_status: 'automated',
      media: { transcript: 'a.vtt', transcript_data: {} },
      document_number: 'BL-2026-001',
    };
    expect(stripServerOwnedFields(input)).toEqual({
      tags: ['t'],
      // A first publish may supply a document number (validated by numbering).
      document_number: 'BL-2026-001',
    });
    expect(input.capture).toEqual({ av_file: 'x' });
  });

  it('keeps the seeded draft minutes, so a first publish may carry them', () => {
    const topic = { title: 'Item 1', description: 'Budget' };
    expect(
      stripServerOwnedFields({
        topics: [topic],
        minutes_status: 'draft',
        capture: { av_file: 'x' },
      })
    ).toEqual({ topics: [topic], minutes_status: 'draft' });
  });
});

describe('keepServerOwnedFields: seeded paths (draft minutes)', () => {
  const T = { title: 'Item 1', description: 'From the transcript' };
  const T2 = { title: 'Item 1 (edited)', description: 'By the clerk' };
  const record = {
    metadata: JSON.stringify({
      tags: ['old'],
      topics: [T],
      minutes_status: 'draft',
    }),
    attachedFiles: '[]',
  };

  it('a draft without the keys keeps the record minutes', () => {
    const out = keepServerOwnedFields(record, {
      metadata: { tags: ['new'] },
      attachedFiles: [],
    });
    expect(out.metadata).toEqual({
      tags: ['new'],
      topics: [T],
      minutes_status: 'draft',
    });
  });

  it("a draft holding the keys wins over the record's", () => {
    const out = keepServerOwnedFields(record, {
      metadata: { topics: [T2], minutes_status: 'under_review' },
      attachedFiles: [],
    });
    expect(out.metadata).toEqual({
      topics: [T2],
      minutes_status: 'under_review',
    });
  });

  it('an empty list or null in the draft is a deliberate clear, not absent', () => {
    const out = keepServerOwnedFields(record, {
      metadata: { topics: [] },
      attachedFiles: [],
    });
    expect(out.metadata).toEqual({ topics: [], minutes_status: 'draft' });
    const cleared = keepServerOwnedFields(record, {
      metadata: { minutes_status: null },
      attachedFiles: [],
    });
    expect(cleared.metadata).toEqual({ topics: [T], minutes_status: null });
  });

  it('stays absent when neither the record nor the draft holds them', () => {
    const out = keepServerOwnedFields(
      { metadata: JSON.stringify({ tags: [] }), attachedFiles: '[]' },
      { metadata: { tags: ['t'] }, attachedFiles: [] }
    );
    expect('topics' in out.metadata).toBe(false);
    expect('minutes_status' in out.metadata).toBe(false);
  });

  it('does not mutate its inputs', () => {
    const draftMeta = { tags: ['new'] };
    const recordMeta = { topics: [T], minutes_status: 'draft' };
    const out = keepServerOwnedFields(
      { metadata: recordMeta, attachedFiles: [] },
      { metadata: draftMeta, attachedFiles: [] }
    );
    expect(draftMeta).toEqual({ tags: ['new'] });
    expect(recordMeta).toEqual({ topics: [T], minutes_status: 'draft' });
    expect(out.metadata).not.toBe(draftMeta);
  });
});

describe('guardServerOwnedFieldsOnUpdate (PUT /records/:id, a partial update)', () => {
  const recordMeta = {
    tags: ['old'],
    capture: {
      av_file: 'raw',
      public_file: 'pub',
      redaction_status: 'complete',
    },
    transcript_status: 'automated',
    media: {
      recording: 'rec.mp4',
      transcript: 't.vtt',
      transcript_data: { text: 'hi' },
    },
    document_number: 'BL-2026-001',
    topics: [{ title: 'Seeded' }],
    minutes_status: 'draft',
  };
  const record = {
    metadata: recordMeta,
    attachedFiles: [rec('a'), rec('b'), rec('pub', 'Recording')],
  };
  const ids = (files?: Array<{ id?: unknown }>) => files?.map((f) => f.id);

  it('leaves metadata and attachedFiles the request does not send undefined', () => {
    expect(guardServerOwnedFieldsOnUpdate(record, {})).toEqual({
      metadata: undefined,
      attachedFiles: undefined,
    });
  });

  it("replaces a request's capture, transcript_status and media.transcript* with the record's", () => {
    const out = guardServerOwnedFieldsOnUpdate(record, {
      metadata: {
        capture: {
          av_file: 'someone-elses-raw',
          redaction_status: 'pending',
          all_public: true,
        },
        transcript_status: 'human',
        media: {
          recording: 'r',
          transcript: 'forged.vtt',
          transcript_data: { text: 'forged' },
        },
        tags: ['edited'],
      },
    });
    // Only the keys the request sent: capture and transcript_status are the
    // record's whole value, so they are dropped (the stored value stays).
    expect(out.metadata).toEqual({
      tags: ['edited'],
      // The request's media replaces the record's (a shallow merge) except
      // the server-owned keys, which come back from the record.
      media: {
        recording: 'r',
        transcript: 't.vtt',
        transcript_data: { text: 'hi' },
      },
    });
  });

  it('returns only the keys the request sent, so a write since the read is not reverted', () => {
    // updateRecord shallow-merges over the CURRENT row: a key not sent keeps
    // whatever a worker (the transcription write-back) stored after `record`
    // was read; re-sending the snapshot would put the old value back.
    const out = guardServerOwnedFieldsOnUpdate(record, {
      metadata: { tags: ['edited'] },
    });
    expect(out.metadata).toEqual({ tags: ['edited'] });
  });

  it('strips a capture the request adds to a record that has none', () => {
    const out = guardServerOwnedFieldsOnUpdate(
      { metadata: { tags: ['x'] } },
      {
        metadata: {
          capture: { av_file: 'raw', redaction_status: 'pending' },
          transcript_status: 'automated',
          media: { transcript: 'forged.vtt' },
        },
      }
    );
    // All three stripped, none sent back: the stored row keeps none.
    expect(out.metadata).toEqual({});
  });

  it("keeps the record's document_number, and accepts one while the record has none", () => {
    // The record holds one: dropped, so the stored number stays.
    expect(
      guardServerOwnedFieldsOnUpdate(record, {
        metadata: { document_number: 'X-1' },
      }).metadata
    ).toEqual({});
    expect(
      guardServerOwnedFieldsOnUpdate(
        { metadata: { tags: [] } },
        { metadata: { document_number: 'X-1' } }
      ).metadata?.document_number
    ).toBe('X-1');
  });

  it('seeded minutes: the record keeps them unless the request sends the key (incl. [] / null)', () => {
    const kept = guardServerOwnedFieldsOnUpdate(record, {
      metadata: { tags: ['e'] },
    }).metadata;
    // Not sent: not returned, so the stored value stays.
    expect(kept).not.toHaveProperty('topics');
    expect(kept).not.toHaveProperty('minutes_status');
    const cleared = guardServerOwnedFieldsOnUpdate(record, {
      metadata: { topics: [], minutes_status: null },
    }).metadata;
    expect(cleared?.topics).toEqual([]);
    expect(cleared?.minutes_status).toBeNull();
  });

  it('re-appends the public recording a list lacks, once; a removed normal attachment stays removed', () => {
    expect(
      ids(
        guardServerOwnedFieldsOnUpdate(record, { attachedFiles: [rec('a')] })
          .attachedFiles
      )
    ).toEqual(['a', 'pub']);
    expect(
      ids(
        guardServerOwnedFieldsOnUpdate(
          {
            ...record,
            attachedFiles: [rec('pub', 'Recording'), rec('pub', 'Recording')],
          },
          { attachedFiles: [rec('b')] }
        ).attachedFiles
      )
    ).toEqual(['b', 'pub']);
    expect(
      ids(
        guardServerOwnedFieldsOnUpdate(record, {
          attachedFiles: [rec('pub', 'Recording'), rec('b')],
        }).attachedFiles
      )
    ).toEqual(['pub', 'b']);
  });

  it('an empty list keeps only the public recording', () => {
    expect(
      ids(
        guardServerOwnedFieldsOnUpdate(record, { attachedFiles: [] })
          .attachedFiles
      )
    ).toEqual(['pub']);
  });

  it('a request that resets capture.public_file still cannot detach the recording', () => {
    const out = guardServerOwnedFieldsOnUpdate(record, {
      metadata: { capture: { public_file: null } },
      attachedFiles: [],
    });
    expect(out.metadata).toEqual({});
    expect(ids(out.attachedFiles)).toEqual(['pub']);
  });

  it('accepts JSON-string record fields (a raw DB row) and mutates nothing', () => {
    const before = JSON.stringify(recordMeta);
    const incoming = { metadata: { capture: { av_file: 'x' } } };
    const out = guardServerOwnedFieldsOnUpdate(
      {
        metadata: JSON.stringify(recordMeta),
        attachedFiles: JSON.stringify(record.attachedFiles),
      },
      { ...incoming, attachedFiles: [] }
    );
    expect(out.metadata).toEqual({});
    expect(ids(out.attachedFiles)).toEqual(['pub']);
    expect(JSON.stringify(recordMeta)).toBe(before);
    expect(incoming.metadata.capture).toEqual({ av_file: 'x' });
  });
});
