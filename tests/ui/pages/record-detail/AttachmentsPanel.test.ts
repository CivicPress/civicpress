import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';

// MediaPlayer is explicitly imported and heavy; stub it. The media-preview
// helpers (isPlayableMedia / inferMediaMime) are pure and used for real.
vi.mock('@/components/storage/MediaPlayer.vue', () => ({
  default: {
    name: 'MediaPlayer',
    props: ['file'],
    template: '<div class="media-player" />',
  },
}));

import AttachmentsPanel from '~/pages/records/[type]/[id]/_components/AttachmentsPanel.vue';

const stubs = {
  UIcon: true,
  UButton: {
    // declare the click emit so `@click` binds only as a component event (no
    // native-listener fallthrough, which would fire download twice)
    emits: ['click'],
    template: '<button class="dl" @click="$emit(\'click\')"><slot /></button>',
  },
};

const file = (overrides: Record<string, unknown> = {}) => ({
  id: 'file-1',
  path: 'attachments/report.pdf',
  original_name: 'report.pdf',
  ...overrides,
});

const mountPanel = (props: Record<string, unknown>) =>
  mount(AttachmentsPanel, { props, global: { stubs } });

describe('AttachmentsPanel', () => {
  it('renders attached files and emits download with id + name', async () => {
    const wrapper = mountPanel({ attachedFiles: [file()] });
    expect(wrapper.text()).toContain('report.pdf');
    expect(wrapper.text()).toContain('attachments/report.pdf');

    await wrapper.find('.dl').trigger('click');
    expect(wrapper.emitted('download')).toEqual([['file-1', 'report.pdf']]);
  });

  it('renders an inline MediaPlayer for a playable A/V attachment', () => {
    const wrapper = mountPanel({
      attachedFiles: [file({ id: 'cap', original_name: 'meeting.mp4' })],
    });
    const player = wrapper.findComponent({ name: 'MediaPlayer' });
    expect(player.exists()).toBe(true);
    expect(player.props('file').mime_type).toBe('video/mp4');
  });

  it('does not render a MediaPlayer for a non-playable attachment', () => {
    const wrapper = mountPanel({ attachedFiles: [file()] }); // .pdf
    expect(wrapper.findComponent({ name: 'MediaPlayer' }).exists()).toBe(false);
  });

  it('renders an object category by its label and a string category verbatim', () => {
    const obj = mountPanel({
      attachedFiles: [file({ category: { label: 'Minutes' } })],
    });
    expect(obj.text()).toContain('Minutes');

    const str = mountPanel({ attachedFiles: [file({ category: 'Report' })] });
    expect(str.text()).toContain('Report');
  });

  it('shows the recording-processing banner when a capture awaits its public variant', () => {
    const wrapper = mountPanel({
      attachedFiles: [],
      capture: { av_file: 'raw.mkv', redaction_status: 'pending' },
    });
    expect(wrapper.text()).toContain(
      'records.attachments.recordingProcessingTitle'
    );
  });

  it('shows no processing banner once the public variant exists', () => {
    const wrapper = mountPanel({
      attachedFiles: [file()],
      capture: {
        av_file: 'raw.mkv',
        public_file: 'public.mp4',
        redaction_status: 'pending',
      },
    });
    expect(wrapper.text()).not.toContain(
      'records.attachments.recordingProcessingTitle'
    );
  });

  it('shows the empty state when there are no files and nothing is processing', () => {
    const wrapper = mountPanel({ attachedFiles: [] });
    expect(wrapper.text()).toContain(
      'records.attachments.noFilesAttachedTitle'
    );
  });
});

describe('AttachmentsPanel recording notices (P0-E)', () => {
  const held = {
    av_file: 'raw.mkv',
    redaction_status: 'awaiting_visibility',
    redaction_hold_reason: 'visibility_unknown',
  };
  const notice = (w: ReturnType<typeof mountPanel>) =>
    w.find('[data-testid="recording-notice"]');

  it('says "being processed", "held for review" and "a problem" for the three states', () => {
    const titles = ['pending', 'awaiting_visibility', 'needs_attention'].map(
      (redaction_status) =>
        notice(
          mountPanel({
            attachedFiles: [],
            capture: { av_file: 'raw.mkv', redaction_status },
          })
        )
          .find('h4')
          .text()
    );
    expect(titles).toEqual([
      'records.attachments.recordingProcessingTitle',
      'records.attachments.recordingHeldTitle',
      'records.attachments.recordingProblemTitle',
    ]);
  });

  it('no notice once the public file exists, or for an unknown status', () => {
    expect(
      notice(
        mountPanel({
          attachedFiles: [],
          capture: { ...held, public_file: 'pub.mp4' },
        })
      ).exists()
    ).toBe(false);
    expect(
      notice(
        mountPanel({
          attachedFiles: [],
          capture: { av_file: 'raw.mkv', redaction_status: 'complete' },
        })
      ).exists()
    ).toBe(false);
  });

  it('staff (storage:manage) get the reason and Retry; Retry posts and the notice turns to processing', async () => {
    const civicApi = vi.fn(async () => ({ success: true }));
    const original = (global as any).useNuxtApp;
    (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApi }));
    try {
      const w = mountPanel({
        attachedFiles: [],
        capture: {
          av_file: 'raw.mkv',
          redaction_status: 'needs_attention',
          redaction_hold_reason: 'attempts_exhausted',
          redaction_last_error: 'verification failed',
        },
        recordId: 'rec-1',
      });
      const box = w.find('[data-testid="redaction-override"]');
      expect(box.text()).toContain('records.attachments.staff.holdAttempts');
      expect(w.find('[data-testid="redaction-last-error"]').text()).toBe(
        'verification failed'
      );
      await w.find('[data-testid="redaction-retry"]').trigger('click');
      await new Promise((r) => setTimeout(r, 0));
      expect(civicApi).toHaveBeenCalledWith(
        '/api/v1/broadcast-box/sessions/records/rec-1/redaction',
        { method: 'POST', body: { action: 'retry' } }
      );
      expect(notice(w).find('h4').text()).toBe(
        'records.attachments.recordingProcessingTitle'
      );
      expect(w.find('[data-testid="redaction-override"]').exists()).toBe(false);
    } finally {
      (global as any).useNuxtApp = original;
    }
  });

  it('Publish asks for confirmation before posting publish_public', async () => {
    const civicApi = vi.fn(async () => ({ success: true }));
    const original = (global as any).useNuxtApp;
    (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApi }));
    try {
      const w = mountPanel({
        attachedFiles: [],
        capture: held,
        recordId: 'rec-1',
      });
      expect(w.find('[data-testid="redaction-override"]').text()).toContain(
        'records.attachments.staff.holdVisibility'
      );
      await w.find('[data-testid="redaction-publish"]').trigger('click');
      expect(civicApi).not.toHaveBeenCalled();
      await w.find('[data-testid="redaction-publish-yes"]').trigger('click');
      await new Promise((r) => setTimeout(r, 0));
      expect(civicApi).toHaveBeenCalledWith(
        '/api/v1/broadcast-box/sessions/records/rec-1/redaction',
        { method: 'POST', body: { action: 'publish_public' } }
      );
    } finally {
      (global as any).useNuxtApp = original;
    }
  });

  it('a failed override shows its error and keeps the buttons', async () => {
    const original = (global as any).useNuxtApp;
    (global as any).useNuxtApp = vi.fn(() => ({
      $civicApi: vi.fn(async () => {
        throw new Error('Forbidden');
      }),
    }));
    try {
      const w = mountPanel({
        attachedFiles: [],
        capture: held,
        recordId: 'rec-1',
      });
      await w.find('[data-testid="redaction-retry"]').trigger('click');
      await new Promise((r) => setTimeout(r, 0));
      expect(w.find('[data-testid="redaction-override-error"]').text()).toBe(
        'Forbidden'
      );
      expect(notice(w).find('h4').text()).toBe(
        'records.attachments.recordingHeldTitle'
      );
    } finally {
      (global as any).useNuxtApp = original;
    }
  });

  it('visitors (no storage:manage) and panels without a record id get no controls', () => {
    const original = (global as any).useAuthStore;
    (global as any).useAuthStore = vi.fn(() => ({
      hasPermission: () => false,
    }));
    try {
      const w = mountPanel({
        attachedFiles: [],
        capture: held,
        recordId: 'rec-1',
      });
      expect(notice(w).exists()).toBe(true);
      expect(w.find('[data-testid="redaction-override"]').exists()).toBe(false);
    } finally {
      (global as any).useAuthStore = original;
    }
    const w = mountPanel({ attachedFiles: [], capture: held });
    expect(w.find('[data-testid="redaction-override"]').exists()).toBe(false);
  });
});
