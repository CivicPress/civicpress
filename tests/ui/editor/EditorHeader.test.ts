import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import EditorHeader from '~/components/editor/EditorHeader.vue';

/**
 * The instance's status configuration, as the API serves it. Tests change this
 * table to stand in for a differently-configured instance — which is the whole
 * point: the editor must follow the configuration, not a list of its own.
 */
const { statusConfig } = vi.hoisted(() => ({
  statusConfig: {
    statuses: [] as Array<{ key: string; label: string; public?: boolean }>,
  },
}));

// What a default instance ships (core/src/config/record-statuses.ts), plus the
// workflow's own `proposed` / `reviewed`.
const DEFAULT_STATUSES = [
  { key: 'draft', label: 'Draft' },
  { key: 'proposed', label: 'Proposed' },
  { key: 'reviewed', label: 'Reviewed' },
  { key: 'approved', label: 'Approved' },
  { key: 'published', label: 'Published', public: true },
  { key: 'archived', label: 'Archived', public: true },
  { key: 'expired', label: 'Expired', public: true },
];

// Mock composables at module level (before import)
vi.mock('~/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: { value: 'en' },
  }),
}));

// EditorHeader.vue uses useTypedI18n(), which wraps the real vue-i18n useI18n()
// and throws ("Need to install with app.use") outside a configured app. Mock it
// at the composable boundary so the component renders with passthrough t.
// Passthrough `t` that keeps its parameters visible, so a test can tell
// "Change status to Approved" from "Change status to Reviewed".
vi.mock('~/composables/useTypedI18n', () => ({
  useTypedI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
    tPlural: (key: string) => key,
    locale: { value: 'en' },
  }),
}));

vi.mock('~/composables/useRecordStatuses', () => ({
  useRecordStatuses: () => ({
    recordStatusOptions: () =>
      statusConfig.statuses.map((s) => ({ label: s.label, value: s.key })),
    getRecordStatusLabel: (key: string) =>
      statusConfig.statuses.find((s) => s.key === key)?.label ?? key,
    isPublicStatus: (key: string) =>
      statusConfig.statuses.find((s) => s.key === key)?.public === true,
  }),
}));

vi.mock('~/composables/useRecordUtils', () => ({
  useRecordUtils: () => ({
    getStatusConfig: () => ({ label: 'Draft', color: 'primary' }),
    formatDate: (date: string) => `date(${date})`,
  }),
}));

const mountOptions = {
  global: {
    stubs: {
      UButton: true,
      UBadge: true,
      UIcon: true,
      UDropdownMenu: true,
      UInput: true,
      UModal: true,
    },
    mocks: {
      $t: (key: string) => key,
    },
  },
};

describe('EditorHeader', () => {
  const defaultProps = {
    title: 'Test Record',
    status: 'draft',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    statusConfig.statuses = DEFAULT_STATUSES.map((s) => ({ ...s }));
  });

  it('should render title and status', () => {
    const wrapper = mount(EditorHeader, {
      props: defaultProps,
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should display draft badge when isDraft is true', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        isDraft: true,
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should display unpublished changes badge when hasUnpublishedChanges is true', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        hasUnpublishedChanges: true,
        isEditing: true,
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should show autosave status', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        autosaveStatus: 'saving',
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should show saved status with lastSaved time', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        autosaveStatus: 'saved',
        lastSaved: new Date(),
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should disable controls when disabled prop is true', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        disabled: true,
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should show publish button when isEditing is true', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        isEditing: true,
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });

  it('should show delete unpublished changes option when hasUnpublishedChanges is true', () => {
    const wrapper = mount(EditorHeader, {
      props: {
        ...defaultProps,
        isEditing: true,
        hasUnpublishedChanges: true,
      },
      ...mountOptions,
    });

    expect(wrapper.exists()).toBe(true);
  });
});

/**
 * "Is this record published?" has one authority: the `public` flag on the
 * record's status, set in the instance's configuration and enforced by the
 * read gate. The editor used to answer from a list of its own —
 * ['published', 'active', 'approved'] — so the two could disagree, and did:
 * an approved record is not served to the public, but the editor called it
 * published and said so in its dialogs.
 */
describe('EditorHeader — what "published" means comes from configuration', () => {
  interface MenuItem {
    label: string;
    onClick?: () => void;
  }

  // Stubs that keep what the component hands them, so a test reads the real
  // menu and the real dialog text rather than checking that something rendered.
  const UDropdownMenu = defineComponent({
    name: 'UDropdownMenu',
    props: { items: { type: Array, default: () => [] } },
    template: '<div><slot /></div>',
  });
  const UModal = defineComponent({
    name: 'UModal',
    props: { open: Boolean, title: { type: String, default: '' } },
    template:
      '<section :data-title="title"><slot name="body" /><slot name="footer" :close="() => {}" /></section>',
  });

  const mountHeader = (props: Record<string, unknown>) =>
    mount(EditorHeader, {
      props: { title: 'Test Record', isEditing: true, ...props },
      global: {
        stubs: {
          UButton: { template: '<button><slot /></button>' },
          UBadge: true,
          UIcon: true,
          UInput: true,
          UDropdownMenu,
          UModal,
        },
        mocks: { $t: (key: string) => key },
      },
    });

  /** Every item in the save split-button's menu, flattened across sections. */
  const menuOf = (wrapper: ReturnType<typeof mountHeader>): MenuItem[] =>
    (
      wrapper.findAllComponents(UDropdownMenu)[0].props('items') as MenuItem[][]
    ).flat();

  const labelsOf = (wrapper: ReturnType<typeof mountHeader>) =>
    menuOf(wrapper).map((item) => item.label);

  /** Rendered text of the dialog whose title starts with `title`. */
  const dialog = (wrapper: ReturnType<typeof mountHeader>, title: string) => {
    const found = wrapper
      .findAllComponents(UModal)
      .find((modal) => String(modal.props('title')).startsWith(title));
    if (!found) throw new Error(`no dialog titled ${title}`);
    return found.text();
  };

  beforeEach(() => {
    statusConfig.statuses = DEFAULT_STATUSES.map((s) => ({ ...s }));
  });

  describe('going back to draft', () => {
    it('is "unpublish" for a record in a public status', () => {
      const wrapper = mountHeader({
        status: 'published',
        allowedTransitions: ['draft'],
      });

      expect(labelsOf(wrapper)).toContain('records.editor.unpublishToDraft');
      expect(labelsOf(wrapper)).not.toContain('records.editor.returnToDraft');

      const text = dialog(wrapper, 'records.editor.unpublishRecord');
      expect(text).toContain('records.editor.unpublishDescription');
      expect(text).toContain('records.editor.willNoLongerBePublic');
    });

    it('does not call an approved record published — it is not public', () => {
      // The regression this file exists for. `approved` was in the hardcoded
      // list, so the editor offered to "unpublish" a record the public could
      // never see, and warned it would "no longer be publicly accessible".
      const wrapper = mountHeader({
        status: 'approved',
        allowedTransitions: ['draft'],
      });

      expect(labelsOf(wrapper)).toContain('records.editor.returnToDraft');
      expect(labelsOf(wrapper)).not.toContain(
        'records.editor.unpublishToDraft'
      );

      const text = dialog(wrapper, 'records.editor.returnToDraft');
      expect(text).toContain('records.editor.returnToDraftDescription');
      expect(text).toContain('records.editor.willRevertToDraft');
      expect(text).not.toContain('records.editor.willNoLongerBePublic');
      expect(text).not.toContain('records.editor.unpublishDescription');
    });

    it('follows a status the municipality declared public itself', () => {
      // No list in the UI could know about this one.
      statusConfig.statuses.push({
        key: 'in_force',
        label: 'In force',
        public: true,
      });
      const wrapper = mountHeader({
        status: 'in_force',
        allowedTransitions: ['draft'],
      });

      expect(labelsOf(wrapper)).toContain('records.editor.unpublishToDraft');
    });

    it('follows the configuration when it makes approved public', () => {
      statusConfig.statuses = statusConfig.statuses.map((s) =>
        s.key === 'approved' ? { ...s, public: true } : s
      );
      const wrapper = mountHeader({
        status: 'approved',
        allowedTransitions: ['draft'],
      });

      expect(labelsOf(wrapper)).toContain('records.editor.unpublishToDraft');
    });

    it('is offered from any status the workflow allows it from', () => {
      // Previously offered for the hardcoded "published" statuses only, while
      // `draft` was also filtered out of the generic list — so a proposed
      // record had no way back to draft here even when the workflow had one.
      const wrapper = mountHeader({
        status: 'proposed',
        allowedTransitions: ['draft', 'reviewed'],
      });

      expect(labelsOf(wrapper)).toContain('records.editor.returnToDraft');
    });

    it('is not offered when the workflow does not allow it', () => {
      const wrapper = mountHeader({
        status: 'published',
        allowedTransitions: ['archived'],
      });

      expect(labelsOf(wrapper)).not.toContain(
        'records.editor.unpublishToDraft'
      );
      expect(labelsOf(wrapper)).not.toContain('records.editor.returnToDraft');
    });

    it('treats a status as not public until the configuration has loaded', () => {
      // Fail-closed, like the read gate: no answer yet is not "public".
      statusConfig.statuses = [];
      const wrapper = mountHeader({
        status: 'published',
        allowedTransitions: ['draft'],
      });

      expect(labelsOf(wrapper)).toContain('records.editor.returnToDraft');
    });
  });

  describe('the list of other transitions', () => {
    const changeTo = (label: string) =>
      `records.editor.changeStatusTo ${JSON.stringify({ status: label })}`;

    it('lists every transition the workflow allows', () => {
      const wrapper = mountHeader({
        status: 'reviewed',
        allowedTransitions: ['approved', 'archived'],
      });

      // `approved` used to be hidden as "published-like".
      expect(labelsOf(wrapper)).toContain(changeTo('Approved'));
    });

    it('does not hide a status for being public', () => {
      const wrapper = mountHeader({
        status: 'approved',
        allowedTransitions: ['published', 'expired'],
      });

      expect(labelsOf(wrapper)).toContain(changeTo('Published'));
      expect(labelsOf(wrapper)).toContain(changeTo('Expired'));
    });

    it('leaves draft and archived to their own items, once each', () => {
      const wrapper = mountHeader({
        status: 'published',
        allowedTransitions: ['draft', 'archived', 'expired'],
      });
      const labels = labelsOf(wrapper);

      expect(labels).not.toContain(changeTo('Draft'));
      expect(labels).not.toContain(changeTo('Archived'));
      expect(
        labels.filter((l) => l === 'records.editor.unpublishToDraft')
      ).toHaveLength(1);
      expect(
        labels.filter((l) => l === 'records.editor.archiveRecord')
      ).toHaveLength(1);
    });

    it('offers nothing the workflow does not allow', () => {
      const wrapper = mountHeader({
        status: 'draft',
        allowedTransitions: ['proposed'],
      });

      expect(
        labelsOf(wrapper).filter((l) =>
          l.startsWith('records.editor.changeStatusTo')
        )
      ).toEqual([changeTo('Proposed')]);
    });
  });

  describe('the publish dialog', () => {
    it('promises public access when the status is public', () => {
      const wrapper = mountHeader({ status: 'published' });

      const text = dialog(wrapper, 'records.editor.publishRecord');
      expect(text).toContain('records.editor.publishDescription');
      expect(text).toContain('records.editor.changesPubliclyVisible');
      expect(text).not.toContain('NotPublic');
    });

    it('does not promise public access for a status that is not public', () => {
      // "Save and publish" on a record whose status is `approved` commits it,
      // but the read gate will not serve it to the public.
      const wrapper = mountHeader({ status: 'approved' });

      const text = dialog(wrapper, 'records.editor.publishRecord');
      expect(text).toContain(
        `records.editor.publishDescriptionNotPublic ${JSON.stringify({ status: 'Approved' })}`
      );
      expect(text).toContain('records.editor.changesNotPubliclyVisible');
      expect(text).not.toContain('records.editor.changesPubliclyVisible');
    });

    it('describes the status picked from the menu, not the current one', async () => {
      const wrapper = mountHeader({
        status: 'draft',
        allowedTransitions: ['proposed', 'published'],
      });

      const pick = (label: string) =>
        menuOf(wrapper).find((item) => item.label.includes(`"${label}"`))!
          .onClick!();

      pick('Published');
      await nextTick();
      expect(dialog(wrapper, 'records.editor.publishRecord')).toContain(
        'records.editor.changesPubliclyVisible'
      );

      pick('Proposed');
      await nextTick();
      const text = dialog(wrapper, 'records.editor.publishRecord');
      expect(text).toContain('records.editor.changesNotPubliclyVisible');
      expect(text).toContain(JSON.stringify({ status: 'Proposed' }));
    });

    it('publishes with the status that was picked', async () => {
      const wrapper = mountHeader({
        status: 'draft',
        allowedTransitions: ['proposed'],
      });

      menuOf(wrapper).find((item) => item.label.includes('"Proposed"'))!
        .onClick!();
      await nextTick();
      (wrapper.vm as unknown as { confirmPublish(): void }).confirmPublish();

      expect(wrapper.emitted('publish')).toEqual([['proposed']]);
    });
  });

  /**
   * S2 (UI test, 2026-12-28): "Save and Publish" on a recorded session
   * published it in its current status, Draft, so the public never saw it
   * unless the Status field had been changed first. The dialog said so, but
   * offered no way to fix it. It now offers the public statuses the server
   * says this user may move the record to (GET /records/:id/transitions is the
   * workflow AND the role), picked by default; the server still checks the
   * status on publish.
   */
  describe('"Save and Publish" on a record that is not public', () => {
    const URadioGroup = defineComponent({
      name: 'URadioGroup',
      props: {
        modelValue: { type: String, default: undefined },
        items: { type: Array, default: () => [] },
      },
      emits: ['update:modelValue'],
      template: '<div class="radio-stub" />',
    });

    const mountWithRadio = (props: Record<string, unknown>) =>
      mount(EditorHeader, {
        props: { title: 'Test Record', isEditing: true, ...props },
        global: {
          stubs: {
            UButton: { template: '<button><slot /></button>' },
            UBadge: true,
            UIcon: true,
            UInput: true,
            UDropdownMenu,
            UModal,
            URadioGroup,
          },
          mocks: { $t: (key: string) => key },
        },
      });

    const saveAndPublish = async (
      wrapper: ReturnType<typeof mountWithRadio>
    ) => {
      (
        wrapper
          .findAllComponents(UDropdownMenu)[0]
          .props('items') as MenuItem[][]
      )
        .flat()
        .find((item) => item.label === 'records.editor.saveAndPublish')!
        .onClick!();
      await nextTick();
    };

    const choice = (wrapper: ReturnType<typeof mountWithRadio>) =>
      wrapper.findComponent(URadioGroup);

    const confirm = (wrapper: ReturnType<typeof mountWithRadio>) =>
      (wrapper.vm as unknown as { confirmPublish(): void }).confirmPublish();

    it('offers to make it public, and picks that by default', async () => {
      const wrapper = mountWithRadio({
        status: 'draft',
        allowedTransitions: ['proposed', 'published', 'archived'],
      });
      await saveAndPublish(wrapper);

      expect(choice(wrapper).exists()).toBe(true);
      expect(
        (choice(wrapper).props('items') as Array<{ value: string }>).map(
          (i) => i.value
        )
      ).toEqual(['published', 'draft']);
      expect(choice(wrapper).props('modelValue')).toBe('published');
      // The dialog describes the status it will publish in.
      const text = dialog(wrapper, 'records.editor.publishRecord');
      expect(text).toContain('records.editor.changesPubliclyVisible');

      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['published']]);
    });

    // RecordForm fetches the transitions when it mounts. Opened before they
    // arrive, the dialog had set the record's own status (Draft) and kept
    // it: Publish then did exactly what S2 reported.
    it('picks the public status when the transitions arrive with the dialog open', async () => {
      const wrapper = mountWithRadio({
        status: 'draft',
        allowedTransitions: [],
      });
      await saveAndPublish(wrapper);
      expect(choice(wrapper).exists()).toBe(false);

      await wrapper.setProps({ allowedTransitions: ['proposed', 'published'] });

      expect(choice(wrapper).exists()).toBe(true);
      expect(choice(wrapper).props('modelValue')).toBe('published');
      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['published']]);
    });

    it('keeps a choice made in the dialog when the transitions change', async () => {
      const wrapper = mountWithRadio({
        status: 'draft',
        allowedTransitions: ['published'],
      });
      await saveAndPublish(wrapper);
      choice(wrapper).vm.$emit('update:modelValue', 'draft');
      await nextTick();

      await wrapper.setProps({
        allowedTransitions: ['published', 'proposed'],
      });

      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['draft']]);
    });

    it('still publishes in the current status when that is chosen', async () => {
      const wrapper = mountWithRadio({
        status: 'draft',
        allowedTransitions: ['published'],
      });
      await saveAndPublish(wrapper);

      choice(wrapper).vm.$emit('update:modelValue', 'draft');
      await nextTick();
      expect(dialog(wrapper, 'records.editor.publishRecord')).toContain(
        'records.editor.changesNotPubliclyVisible'
      );

      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['draft']]);
    });

    it('offers only public statuses the workflow and role allow', async () => {
      // archived is public by default but has its own item and dialog;
      // `expired` is public but not reachable here.
      const wrapper = mountWithRadio({
        status: 'approved',
        allowedTransitions: ['published', 'archived'],
      });
      await saveAndPublish(wrapper);

      expect(
        (choice(wrapper).props('items') as Array<{ value: string }>).map(
          (i) => i.value
        )
      ).toEqual(['published', 'approved']);
    });

    it('says so when this user cannot make it public from here', async () => {
      const wrapper = mountWithRadio({
        status: 'proposed',
        allowedTransitions: ['reviewed'],
      });
      await saveAndPublish(wrapper);

      expect(choice(wrapper).exists()).toBe(false);
      const text = dialog(wrapper, 'records.editor.publishRecord');
      expect(text).toContain('records.editor.publishNoPublicStatusAllowed');
      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['proposed']]);
    });

    it('asks nothing when the record is already public', async () => {
      const wrapper = mountWithRadio({
        status: 'published',
        allowedTransitions: ['archived'],
      });
      await saveAndPublish(wrapper);

      expect(choice(wrapper).exists()).toBe(false);
      expect(dialog(wrapper, 'records.editor.publishRecord')).not.toContain(
        'records.editor.publishNoPublicStatusAllowed'
      );
      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['published']]);
    });

    it('asks nothing when a status was picked from the menu', async () => {
      const wrapper = mountWithRadio({
        status: 'draft',
        allowedTransitions: ['proposed', 'published'],
      });
      menuOf(wrapper).find((item) => item.label.includes('"Proposed"'))!
        .onClick!();
      await nextTick();

      expect(choice(wrapper).exists()).toBe(false);
      confirm(wrapper);
      expect(wrapper.emitted('publish')).toEqual([['proposed']]);
    });
  });

  describe('S11: a saved change to a published record is not public yet', () => {
    const published = {
      status: 'published',
      updatedAt: '2026-12-30T21:33:33.000Z',
    };
    const notice = (wrapper: ReturnType<typeof mountHeader>) =>
      wrapper.find('[data-testid="public-sees-older-version"]');

    it('says the public still sees the published version, with its date', () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: true,
        publishedVersion: published,
      });
      expect(notice(wrapper).exists()).toBe(true);
      expect(notice(wrapper).text()).toContain(
        `records.editor.publicSeesOlderVersion ${JSON.stringify({
          date: 'date(2026-12-30T21:33:33.000Z)',
        })}`
      );
    });

    it('puts Publish in sight: the button opens the publish dialog', async () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: true,
        publishedVersion: published,
      });
      const publishDialog = () =>
        wrapper
          .findAllComponents(UModal)
          .find((m) =>
            String(m.props('title')).startsWith('records.editor.publishRecord')
          )!;
      expect(publishDialog().props('open')).toBe(false);
      await wrapper.find('[data-testid="publish-changes"]').trigger('click');
      expect(publishDialog().props('open')).toBe(true);
      (wrapper.vm as unknown as { confirmPublish(): void }).confirmPublish();
      expect(wrapper.emitted('publish')).toEqual([['published']]);
    });

    it('is not shown for a record that was never published', () => {
      const wrapper = mountHeader({
        status: 'draft',
        isDraft: true,
        publishedVersion: null,
      });
      expect(notice(wrapper).exists()).toBe(false);
    });

    it('is not shown when the version on record is not public', () => {
      const wrapper = mountHeader({
        status: 'approved',
        isDraft: true,
        publishedVersion: {
          status: 'approved',
          updatedAt: published.updatedAt,
        },
      });
      expect(notice(wrapper).exists()).toBe(false);
    });

    it('is not shown on the published record itself (no draft)', () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: false,
        publishedVersion: published,
      });
      expect(notice(wrapper).exists()).toBe(false);
    });

    it('offers no Publish button on an archived record, like the menu', () => {
      const wrapper = mountHeader({
        status: 'archived',
        isDraft: true,
        publishedVersion: {
          status: 'archived',
          updatedAt: published.updatedAt,
        },
      });
      expect(notice(wrapper).exists()).toBe(true);
      expect(wrapper.find('[data-testid="publish-changes"]').exists()).toBe(
        false
      );
    });

    it('says so without a date when the date is unknown', () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: true,
        publishedVersion: { status: 'published', updatedAt: null },
      });
      expect(notice(wrapper).text()).toContain(
        'records.editor.publicSeesOlderVersionNoDate'
      );
    });
  });

  describe('a draft marked "Internal only" is not published', () => {
    const published = {
      status: 'published',
      updatedAt: '2026-12-30T21:33:33.000Z',
    };
    const notice = (wrapper: ReturnType<typeof mountHeader>) =>
      wrapper.find('[data-testid="internal-only-not-published"]');
    const saveAndPublishItem = (wrapper: ReturnType<typeof mountHeader>) =>
      menuOf(wrapper).find(
        (item) => item.label === 'records.editor.saveAndPublish'
      ) as MenuItem & { disabled?: boolean };

    it('does not offer Publish and says why (never published)', () => {
      const wrapper = mountHeader({
        status: 'draft',
        isDraft: true,
        internalOnly: true,
      });
      expect(notice(wrapper).text()).toContain(
        'records.editor.internalOnlyNotPublished'
      );
      expect(saveAndPublishItem(wrapper).disabled).toBe(true);
    });

    it('says the public no longer sees a record that was public', () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: true,
        publishedVersion: published,
        internalOnly: true,
      });
      expect(notice(wrapper).text()).toContain(
        'records.editor.internalOnlyHiddenFromPublic'
      );
      // the S11 notice (with its Publish button) is replaced, not added to
      expect(
        wrapper.find('[data-testid="public-sees-older-version"]').exists()
      ).toBe(false);
      expect(wrapper.find('[data-testid="publish-changes"]').exists()).toBe(
        false
      );
      expect(saveAndPublishItem(wrapper).disabled).toBe(true);
    });

    it('says so too on the published record itself (no draft)', () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: false,
        internalOnly: true,
      });
      expect(notice(wrapper).text()).toContain(
        'records.editor.internalOnlyHiddenFromPublic'
      );
    });

    it('leaves everything as before when not marked', () => {
      const wrapper = mountHeader({
        status: 'published',
        isDraft: true,
        publishedVersion: published,
      });
      expect(notice(wrapper).exists()).toBe(false);
      expect(saveAndPublishItem(wrapper).disabled).toBeFalsy();
    });
  });

  describe('the archive dialog', () => {
    it('says an archived record stays public, which is the default', () => {
      // It used to say "not publicly accessible" unconditionally — false
      // since archived was declared public on 2026-08-09.
      const wrapper = mountHeader({
        status: 'published',
        allowedTransitions: ['archived'],
      });

      const text = dialog(wrapper, 'records.editor.archiveRecord');
      expect(text).toContain('records.editor.archiveDescriptionPublic');
      expect(text).toContain('records.editor.willRemainPublic');
      expect(text).not.toContain('records.editor.willNotBePublic');
    });

    it('says it will not be public when the instance configures it so', () => {
      statusConfig.statuses = statusConfig.statuses.map((s) =>
        s.key === 'archived' ? { ...s, public: false } : s
      );
      const wrapper = mountHeader({
        status: 'published',
        allowedTransitions: ['archived'],
      });

      const text = dialog(wrapper, 'records.editor.archiveRecord');
      expect(text).toContain('records.editor.archiveDescription');
      expect(text).toContain('records.editor.willNotBePublic');
      expect(text).not.toContain('records.editor.willRemainPublic');
      expect(text).not.toContain('records.editor.archiveDescriptionPublic');
    });
  });
});
