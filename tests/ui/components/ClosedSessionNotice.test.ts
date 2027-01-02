import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import ClosedSessionNotice from '~/components/broadcast-box/ClosedSessionNotice.vue';

const api = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: api }));
let allowed = true;
(global as any).useAuthStore = vi.fn(() => ({ hasPermission: () => allowed }));
const add = vi.fn();
(global as any).useToast = vi.fn(() => ({ add }));

const since = '2026-01-01T00:00:00.000Z';
const closed = (recordPrivate: boolean, reported?: string) => ({
  id: 's',
  status: 'recording',
  metadata: {
    visibility: { current: 'in_camera', changedAt: since, recordPrivate },
    ...(reported
      ? { recordingState: { reported, expected: 'off', since } }
      : {}),
  },
});
let answer: () => Promise<unknown>;
const mountNotice = async () => {
  const w = mount(ClosedSessionNotice, {
    props: { recordId: 'rec-1' },
    global: {
      stubs: {
        UAlert: {
          props: ['title', 'color'],
          template:
            '<div :data-color="color">{{ title }}<slot name="description" /></div>',
        },
        NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
      },
    },
  });
  await flushPromises();
  return w;
};
const at = (w: Awaited<ReturnType<typeof mountNotice>>, id = '') =>
  w.find(`[data-testid="closed-notice${id}"]`);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(since) + 14 * 60_000);
  allowed = true;
  api.mockReset();
  add.mockReset();
  answer = async () => ({ sessions: [closed(false, 'off')] });
  api.mockImplementation(() => answer());
});
afterEach(() => vi.useRealTimers());

describe('ClosedSessionNotice', () => {
  it('shows the closed state, the time, a reminder and the way to the live page', async () => {
    const w = await mountNotice();
    expect(at(w).text()).toContain('live.closedNotRecorded');
    expect(at(w, '-timer').text()).toBe('14:00');
    expect(at(w, '-link').attributes('href')).toBe('/records/session/rec-1');
    expect(at(w, '-reminder').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at(w, '-reminder').text()).toContain('live.reminderNotRecorded');
    expect(add).toHaveBeenCalledTimes(1);
  });

  it.each([
    [closed(false), 'closedPrivate', 'warning'], // an older device records
    [closed(true, 'private'), 'closedPrivate', 'warning'],
    [closed(false, 'stopping'), 'stillRecording', 'error'],
    [closed(true, 'off'), 'privateStopped', 'error'],
  ])('says what is proven (%#)', async (session, key, color) => {
    answer = async () => ({ sessions: [session] });
    const w = await mountNotice();
    expect(at(w).text()).toContain(`live.${key}`);
    expect(at(w).attributes('data-color')).toBe(color);
  });

  it('is not there for a public, finished or unknown session, and follows a switch', async () => {
    answer = async () => ({
      sessions: [{ ...closed(false, 'off'), status: 'complete' }],
    });
    const w = await mountNotice();
    expect(at(w).exists()).toBe(false);
    answer = async () => ({ sessions: [closed(false, 'off')] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(at(w).exists()).toBe(true);
    answer = async () => {
      throw new Error('down');
    };
    await vi.advanceTimersByTimeAsync(15_000);
    expect(at(w, '-stale').exists()).toBe(true);
    answer = async () => ({ sessions: [] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(at(w).exists()).toBe(false);
  });

  it('asks nothing without the right to see sessions', async () => {
    allowed = false;
    await mountNotice();
    expect(api).not.toHaveBeenCalled();
  });
});
