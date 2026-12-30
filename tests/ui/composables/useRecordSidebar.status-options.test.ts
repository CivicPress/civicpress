import { describe, it, expect, vi } from 'vitest';
import { reactive } from 'vue';

// S2 (2026-12-29): the Status field offers only what the server accepts —
// the saved status plus GET /transitions — instead of every record status.

vi.mock('~/stores/auth', () => ({ useAuthStore: () => ({ token: null }) }));
vi.mock('~/composables/useRecordTypes', () => ({
  useRecordTypes: () => ({
    getRecordTypeOptions: () => [],
    fetchRecordTypes: vi.fn(),
  }),
}));
vi.mock('~/composables/useRecordStatuses', () => ({
  useRecordStatuses: () => ({
    recordStatusOptions: () =>
      [
        'draft',
        'proposed',
        'reviewed',
        'approved',
        'published',
        'archived',
        'expired',
      ].map((value) => ({ value, label: value.toUpperCase(), icon: 'i' })),
    fetchRecordStatuses: vi.fn(),
  }),
}));
vi.mock('~/composables/useTemplates', () => ({
  useTemplates: () => ({
    getTemplateOptions: async () => [],
    fetchTemplate: vi.fn(),
    previewTemplate: vi.fn(),
    loading: { value: false },
  }),
}));

import {
  useRecordSidebar,
  type RecordSidebarEmit,
  type RecordSidebarProps,
} from '~/composables/useRecordSidebar';

function options(props: RecordSidebarProps) {
  const { statusOptions } = useRecordSidebar({
    props: reactive(props),
    emit: vi.fn() as unknown as RecordSidebarEmit,
    t: (key: string) => key,
  });
  return statusOptions.value.map((o) => o.value);
}

describe('useRecordSidebar status options (S2)', () => {
  it('offers the saved status plus the allowed transitions, in status order', () => {
    expect(
      options({
        recordId: 'r1',
        status: 'draft',
        savedStatus: 'draft',
        allowedTransitions: ['archived', 'proposed'],
        isEditing: true,
      })
    ).toEqual(['draft', 'proposed', 'archived']);
  });

  it('never offers published when /transitions does not', () => {
    const offered = options({
      recordId: 'r1',
      status: 'draft',
      savedStatus: 'draft',
      allowedTransitions: ['proposed'],
      isEditing: true,
    });
    expect(offered).not.toContain('published');
    expect(offered).not.toContain('expired');
  });

  it('a picked transition stays selectable after the field changes', () => {
    expect(
      options({
        recordId: 'r1',
        status: 'proposed',
        savedStatus: 'draft',
        allowedTransitions: ['proposed'],
        isEditing: true,
      })
    ).toEqual(['draft', 'proposed']);
  });

  it('a new record offers its initial status only', () => {
    expect(
      options({ status: 'draft', savedStatus: 'draft', allowedTransitions: [] })
    ).toEqual(['draft']);
  });

  it('without transitions it offers only the current status (fail-closed)', () => {
    expect(options({ status: 'draft' })).toEqual(['draft']);
  });

  it('keeps a workflow status that has no record-status entry', () => {
    expect(
      options({
        status: 'draft',
        savedStatus: 'draft',
        allowedTransitions: ['gazetted'],
      })
    ).toEqual(['draft', 'gazetted']);
  });
});
