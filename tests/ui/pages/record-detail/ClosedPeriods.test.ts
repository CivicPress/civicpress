import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import ClosedPeriods from '~/pages/records/[type]/[id]/_components/ClosedPeriods.vue';
import en from '../../../../modules/ui/i18n/locales/en.json';
import fr from '../../../../modules/ui/i18n/locales/fr.json';

const api = vi.fn();
const original = (global as any).useI18n;
const speak = (lang: 'en' | 'fr') => {
  const catalog: any = lang === 'en' ? en : fr;
  (global as any).useI18n = () => ({
    locale: { value: lang },
    t: (key: string, params: Record<string, string> = {}) =>
      key
        .split('.')
        .reduce((node, part) => node[part], catalog)
        .replace(/\{(\w+)\}/g, (_: string, name: string) => params[name]),
  });
};
const gap = (from: string, to: string, recorded: boolean) => ({
  wall_start: `2026-03-10T${from}:00.000Z`,
  wall_end: `2026-03-11T${to}:00.000Z`,
  reason: 'closed',
  recorded,
});
const gaps = [
  { ...gap('00:14', '00:52', false), wall_start: '2026-03-11T00:14:00.000Z' },
  { ...gap('01:05', '01:10', true), wall_start: '2026-03-11T01:05:00.000Z' },
];
const show = async (value: unknown) => {
  const w = mount(ClosedPeriods, { props: { gaps: value } });
  await flushPromises();
  return w.findAll('li').map((li) => li.text().replace(/[\u00a0\u202f]/g, ' '));
};

beforeEach(() => {
  api.mockReset();
  api.mockResolvedValue({
    success: true,
    data: { organization: { timezone: { value: 'America/Montreal' } } },
  });
  (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: api }));
});
afterEach(() => {
  (global as any).useI18n = original;
});

describe('ClosedPeriods', () => {
  it("names each closed period, in the town's time", async () => {
    speak('en');
    expect(await show(gaps)).toEqual([
      'Closed session, 20:14 to 20:52, not recorded',
      'Closed session, 21:05 to 21:10, recorded privately',
    ]);
    speak('fr');
    expect(await show(gaps)).toEqual([
      'Huis clos, de 20 h 14 à 20 h 52, non enregistré',
      'Huis clos, de 21 h 05 à 21 h 10, enregistré en privé',
    ]);
  });

  it('a town zone that cannot be read or used does not hide the periods', async () => {
    speak('en');
    api.mockRejectedValue(new Error('down'));
    expect(await show(gaps)).toHaveLength(2);
    api.mockResolvedValue({
      data: { organization: { timezone: 'Nowhere/X' } },
    });
    expect(await show(gaps)).toHaveLength(2);
  });

  it('nothing without closed periods: no list and no request', async () => {
    speak('en');
    for (const none of [undefined, null, [], 'x', [{ reason: 'closed' }]]) {
      expect(await show(none)).toEqual([]);
    }
    expect(api).not.toHaveBeenCalled();
  });
});
