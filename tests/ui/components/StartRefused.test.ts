import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import StartRefused from '~/components/broadcast-box/StartRefused.vue';

const show = (returning?: boolean) =>
  mount(StartRefused, {
    props: {
      refusal: {
        missing: [{ kind: 'video', configured: 'cam1' }],
        available: { video: [{ identifier: 'cam2' }], audio: [] },
      } as any,
      device: null,
      returning,
    },
    global: {
      stubs: {
        UAlert: {
          props: ['title'],
          template:
            '<div><h4>{{ title }}</h4><slot name="description" /></div>',
        },
        UButton: { template: '<button><slot /></button>' },
        UFormField: { template: '<div><slot /></div>' },
        USelectMenu: true,
      },
    },
  });

describe('StartRefused', () => {
  it('a refused start', () => {
    const w = show();
    expect(w.find('h4').text()).toBe(
      'settings.broadcastBox.startRefused.title'
    );
    expect(w.find('button').text()).toBe(
      'settings.broadcastBox.startRefused.start'
    );
  });

  it('a refused return says that the session is still closed', async () => {
    const w = show(true);
    expect(w.find('h4').text()).toContain('live.returnMissing');
    expect(w.text()).not.toContain('startRefused.videoMissing');
    expect(w.find('button').text()).toContain('live.resumePublic');
    await w.find('button').trigger('click');
    expect(w.emitted('start')).toEqual([[{ video: 'cam2' }]]);
  });
});
