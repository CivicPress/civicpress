/**
 * The raw page of a record the caller may not see (or that does not exist)
 * reads like the record page: its sentence, and no error toast (Mac check
 * 2027-01-02). A real failure still toasts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<div />' },
}));

const civicApi = vi.fn();
const toastAdd = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApi }));
(global as any).useToast = vi.fn(() => ({ add: toastAdd }));
(global as any).useRoute = vi.fn(() => ({
  params: { type: 'policy', id: 'record-1' },
}));
(global as any).useRecordTypes = vi.fn(() => ({
  getRecordTypeLabel: (t: string) => t,
}));
(global as any).useRecordUtils = vi.fn(() => ({
  getStatusLabel: (s: string) => s,
  getTypeIcon: () => 'i',
  formatDate: (d: string) => d,
}));

import RawPage from '~/pages/records/[type]/[id]/raw.vue';

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: {
    template:
      '<div><slot name="title" /><slot name="description" /><slot name="right" /></div>',
  },
  UBreadcrumb: true,
  HeaderActions: true,
  UIcon: true,
  UButton: true,
  UAlert: {
    props: ['title', 'color'],
    template: '<div class="alert" :data-color="color">{{ title }}</div>',
  },
};

const mountPage = async () => {
  const w = mount(RawPage, { global: { stubs } });
  await flushPromises();
  return w;
};

beforeEach(() => {
  civicApi.mockReset();
  toastAdd.mockReset();
});

describe('raw page', () => {
  it.each([404, 403])(
    'a %i reads like the record page, with no toast',
    async (status) => {
      civicApi.mockRejectedValue({ status, message: 'Record not found' });
      const w = await mountPage();
      expect(w.find('.alert').text()).toBe('records.notFoundOrNoAccess');
      expect(toastAdd).not.toHaveBeenCalled();
    }
  );

  it('a real failure still says so, with a toast', async () => {
    civicApi.mockRejectedValue(
      Object.assign(new Error('Database down'), { status: 500 })
    );
    const w = await mountPage();
    expect(w.find('.alert').text()).toBe('Database down');
    expect(toastAdd).toHaveBeenCalledTimes(1);
  });
});
