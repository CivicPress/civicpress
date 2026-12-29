import { describe, it, expect } from 'vitest';
import {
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
