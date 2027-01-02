<script setup lang="ts">
import SystemFooter from '~/components/SystemFooter.vue';
import DeviceSourcesDialog from './_components/DeviceSourcesDialog.vue';
import PictureSettingsDialog from './_components/PictureSettingsDialog.vue';
import RoomScreenDialog from './_components/RoomScreenDialog.vue';
import ControlPageDialog from './_components/ControlPageDialog.vue';
import MissingSources from '~/components/broadcast-box/MissingSources.vue';
import StartRefused from '~/components/broadcast-box/StartRefused.vue';
// Import the composable explicitly (not via auto-import): pulling `type`s from
// this file below would otherwise suppress the auto-import of useBroadcastBox.
import {
  redactionErrorText,
  useBroadcastBox,
  pipCameraId,
  cleanSourceName,
  hasFeature,
  realCameras,
  refusedRecordOf,
  sourceMissingOf,
  useSourceReadiness,
  REDACTION_HELD_STATUSES,
  type BroadcastDevice,
  type BroadcastSession,
  type CaptureSource,
  type PipLayout,
  type DeviceDisplay,
  type DeviceLiveState,
  type RedactionState,
  type SourceMissing,
  type SourceOverride,
} from '~/composables/useBroadcastBox';

const { t, te, locale } = useI18n();
const authStore = useAuthStore();
const toast = useToast();
const ready = computed(() => authStore.isInitialized);
const bb = useBroadcastBox();

const canEnroll = computed(() =>
  authStore.hasPermission('broadcast-box:devices:enroll')
);
const canCreateSessions = computed(() =>
  authStore.hasPermission('broadcast-box:sessions:create')
);
const canManageSessions = computed(() =>
  authStore.hasPermission('broadcast-box:sessions:manage')
);

// Some roles may see sessions but not devices (an observer). Asking for the
// device list would be refused and used to fail the whole page.
const canViewDevices = computed(() =>
  authStore.hasPermission('broadcast-box:devices:view')
);

const devices = ref<BroadcastDevice[]>([]);
const sessions = ref<BroadcastSession[]>([]);
// Redaction state per session record id (status, and why it is held).
const redactionStates = ref<Record<string, RedactionState>>({});
const redaction = computed<Record<string, string>>(() =>
  Object.fromEntries(
    Object.entries(redactionStates.value)
      .filter(([, st]) => st.status)
      .map(([id, st]) => [id, st.status as string])
  )
);
// Connection and health per device id, as of the last refresh.
const live = ref<Record<string, DeviceLiveState>>({});
const loading = ref(true);
const error = ref('');

const refresh = async () => {
  loading.value = true;
  error.value = '';
  try {
    const [d, s] = await Promise.all([
      canViewDevices.value ? bb.listDevices() : Promise.resolve([]),
      bb.listSessions(),
    ]);
    devices.value = d;
    sessions.value = s;
    const states = await Promise.all(
      d.map((dev: BroadcastDevice) => bb.getDeviceLiveState(dev.id))
    );
    live.value = Object.fromEntries(
      d.map((dev: BroadcastDevice, i: number) => [dev.id, states[i]!])
    );
    await loadScreens();
    const redactions = await Promise.all(
      s.map((sess: BroadcastSession) =>
        bb.getRedactionState(sess.civicpressSessionId)
      )
    );
    const next: Record<string, RedactionState> = {};
    s.forEach((sess: BroadcastSession, i: number) => {
      const st = redactions[i];
      if (st?.status) next[sess.civicpressSessionId] = st;
    });
    redactionStates.value = next;
  } catch (err: unknown) {
    error.value =
      (err instanceof Error ? err.message : '') ||
      t('settings.broadcastBox.loadFailed');
  } finally {
    loading.value = false;
  }
};

// --- Enroll a device ---
const enrollOpen = ref(false);
const enrollName = ref('');
const enrollRoom = ref('');
const enrollBusy = ref(false);
const enrollResult = ref<{
  deviceUuid: string;
  enrollmentCode: string;
  expiresAt: string;
} | null>(null);

const openEnroll = () => {
  enrollName.value = '';
  enrollRoom.value = '';
  enrollResult.value = null;
  enrollOpen.value = true;
};

const submitEnroll = async () => {
  if (!enrollName.value.trim()) return;
  enrollBusy.value = true;
  try {
    enrollResult.value = await bb.enrollDevice({
      name: enrollName.value.trim(),
      roomLocation: enrollRoom.value.trim() || undefined,
    });
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.deviceEnrolled'),
      color: 'primary',
    });
    await refresh();
  } catch (err: unknown) {
    // $civicApi already surfaces the error toast; keep the modal open.
    console.error('Enroll failed:', err);
  } finally {
    enrollBusy.value = false;
  }
};

// --- Camera and microphone of a device ---
const canManageDevices = computed(() =>
  authStore.hasPermission('broadcast-box:devices:manage')
);
const sourcesOpen = ref(false);
const sourcesDeviceId = ref<string | undefined>(undefined);
// Looked up by id so the dialog always shows the freshest reported state.
const sourcesDevice = computed(
  () => devices.value.find((d) => d.id === sourcesDeviceId.value) ?? null
);
const sourcesDeviceRecording = computed(() =>
  sessions.value.some(
    (s) => s.deviceId === sourcesDeviceId.value && s.status === 'recording'
  )
);
// Show what the appliance just confirmed. Re-reading the device list here
// would put the OLD sources back on screen until its next status report.
const onSourcesSaved = (confirmed: {
  video?: string;
  audio?: string;
  pip?: PipLayout;
}) => {
  const d = sourcesDevice.value;
  if (!d) return;
  const pick = (list: CaptureSource[] | undefined, id: string | undefined) =>
    id ? (list?.find((s) => s.identifier === id) ?? { identifier: id }) : null;
  d.activeSources = {
    video:
      pick(d.capabilities?.videoSourceObjects, confirmed.video) ??
      d.activeSources?.video,
    audio:
      pick(d.capabilities?.audioSourceObjects, confirmed.audio) ??
      d.activeSources?.audio,
  };
  // It just accepted this choice; what it said about the old one is over.
  d.sourceReadiness = undefined;
  // A new layout replaces the stored one; moving the camera off 'pip' turns
  // the layout off. A save that left the camera alone (microphone only)
  // keeps the layout the device already has.
  if (confirmed.pip) {
    d.pipConfig = { configured: true, ...confirmed.pip };
  } else if (confirmed.video && confirmed.video !== 'pip') {
    d.pipConfig = { ...d.pipConfig, configured: false };
  }
};
// A device that was revoked or retired is history: nothing to point a
// camera at, nothing to rename.
const isManageable = (d: BroadcastDevice) =>
  d.status !== 'revoked' && d.status !== 'decommissioned';
// What the device is set to record from, for its row.
const sourcesSummary = (d: BroadcastDevice) => {
  if (!isManageable(d)) return '';
  const byId = (id: string | null | undefined) =>
    d.capabilities?.videoSourceObjects?.find((s) => s.identifier === id) ??
    (id ? { identifier: id } : null);
  const main = pipCameraId(d.pipConfig?.mainSource);
  const inset = pipCameraId(d.pipConfig?.pipSource);
  // The device keeps its layout while it records from one camera.
  const usesPip = (d.activeSources?.video?.identifier ?? 'pip') === 'pip';
  const video =
    usesPip && d.pipConfig?.configured && main && inset
      ? t('settings.broadcastBox.sources.rowPip', {
          main: cleanSourceName(byId(main)),
          inset: cleanSourceName(byId(inset)),
        })
      : cleanSourceName(d.activeSources?.video);
  return [video, cleanSourceName(d.activeSources?.audio)]
    .filter(Boolean)
    .join(' · ');
};
const openSources = (d: BroadcastDevice) => {
  sourcesDeviceId.value = d.id;
  sourcesOpen.value = true;
};

// --- Is the chosen camera and microphone connected? ---
const refreshReadiness = useSourceReadiness(
  devices,
  () => canViewDevices.value
);

// --- The page the appliance serves itself ---
const controlOpen = ref(false);
const controlDeviceId = ref<string | undefined>(undefined);
const controlDevice = computed(
  () => devices.value.find((d) => d.id === controlDeviceId.value) ?? null
);
const openControl = (d: BroadcastDevice) => {
  controlDeviceId.value = d.id;
  controlOpen.value = true;
};

// --- Picture settings of a device's cameras ---
const pictureOpen = ref(false);
const pictureDeviceId = ref<string | undefined>(undefined);
const pictureDevice = computed(
  () => devices.value.find((d) => d.id === pictureDeviceId.value) ?? null
);
const pictureDeviceRecording = computed(() =>
  sessions.value.some(
    (s) => s.deviceId === pictureDeviceId.value && s.status === 'recording'
  )
);
const canSetPicture = (d: BroadcastDevice) =>
  isManageable(d) &&
  live.value[d.id]?.connected === true &&
  realCameras(d).length > 0;
const openPicture = (d: BroadcastDevice) => {
  pictureDeviceId.value = d.id;
  pictureOpen.value = true;
};

// --- Room screen (the appliance's HDMI output) ---
// Only for appliances that have the feature; without any, nothing is shown.
const hasScreen = (d: BroadcastDevice) =>
  isManageable(d) && (d.capabilities?.display ?? 0) >= 1;
const anyScreen = computed(() => devices.value.some(hasScreen));
const canManageTown = computed(() => authStore.hasPermission('config:manage'));
const screens = ref<Record<string, DeviceDisplay>>({});
// Never fails the page: a screen that cannot be read shows no state.
async function loadScreens() {
  const found = await Promise.all(
    devices.value
      .filter(hasScreen)
      .map(async (d) => [
        d.id,
        await bb.getDeviceDisplay(d.id).catch(() => null),
      ])
  );
  screens.value = Object.fromEntries(found.filter(([, view]) => view));
}
type ScreenBadge = {
  key: string;
  color: 'neutral' | 'success' | 'warning' | 'error';
};
const SCREEN_COLORS: Record<string, ScreenBadge['color']> = {
  recording: 'success',
  live: 'success',
  recording_live: 'success',
  no_tv: 'warning',
  interrupted: 'warning',
  no_camera: 'warning',
  error: 'error',
};
// What the screen shows, and whether the appliance still has to take over the
// last change. Nothing while it is offline: what it shows is then not known.
const screenBadges = (d: BroadcastDevice): ScreenBadge[] => {
  const view = screens.value[d.id];
  if (!view?.supported || !live.value[d.id]?.connected) return [];
  const { status } = view;
  const badges: ScreenBadge[] = [];
  if (status?.state) {
    badges.push({
      key: `states.${status.state}`,
      color: SCREEN_COLORS[status.state] ?? 'neutral',
    });
  }
  if (status?.error) {
    badges.push({ key: `errors.${status.error}`, color: 'error' });
  }
  if (!view.applied) badges.push({ key: 'notApplied', color: 'warning' });
  return badges;
};
const screenOpen = ref(false);
// No id: the town default.
const screenDeviceId = ref<string | undefined>(undefined);
const screenDevice = computed(
  () => devices.value.find((d) => d.id === screenDeviceId.value) ?? null
);
const screenDeviceRecording = computed(() =>
  sessions.value.some(
    (s) => s.deviceId === screenDeviceId.value && s.status === 'recording'
  )
);
const openScreen = (d?: BroadcastDevice) => {
  screenDeviceId.value = d?.id;
  screenOpen.value = true;
};

// --- Rename a device / say where it is ---
// The name shown here is CivicPress's own: the appliance does not report one,
// so a name set on the appliance itself never arrives. This is where it is set.
const editOpen = ref(false);
const editId = ref<string | undefined>(undefined);
const editName = ref('');
const editRoom = ref('');
const editBusy = ref(false);
const editError = ref('');
const openEdit = (d: BroadcastDevice) => {
  editId.value = d.id;
  editName.value = d.name;
  editRoom.value = d.roomLocation ?? '';
  editError.value = '';
  editOpen.value = true;
};
// Nothing to save until the name or the room differs from what is stored.
const editChanged = computed(() => {
  const d = devices.value.find((x) => x.id === editId.value);
  return (
    !!d &&
    (editName.value.trim() !== d.name ||
      editRoom.value.trim() !== (d.roomLocation ?? ''))
  );
});
const submitEdit = async () => {
  const name = editName.value.trim();
  if (!editId.value || !name || editBusy.value || !editChanged.value) return;
  editBusy.value = true;
  editError.value = '';
  try {
    const saved = await bb.updateDevice(editId.value, {
      name,
      roomLocation: editRoom.value.trim(),
    });
    const d = devices.value.find((x) => x.id === editId.value);
    if (d) {
      d.name = saved?.name ?? name;
      d.roomLocation = saved?.roomLocation ?? editRoom.value.trim();
    }
    editOpen.value = false;
  } catch (err: unknown) {
    console.error('Updating device failed:', err);
    editError.value =
      (err as { message?: string })?.message ||
      t('settings.broadcastBox.editDevice.notSaved');
  } finally {
    editBusy.value = false;
  }
};

// --- Start a session ---
const startOpen = ref(false);
const startDeviceId = ref<string | undefined>(undefined);
const startTitle = ref('');
const startBusy = ref(false);
// Where the recording goes: a new session record ('new'), or a session draft
// already written (its agenda), by id.
const startTarget = ref('new');
const sessionDrafts = ref<Array<{ id: string; title: string }>>([]);
const startTargetOptions = computed(() => [
  { label: t('settings.broadcastBox.newSessionRecord'), value: 'new' },
  ...sessionDrafts.value.map((d) => ({ label: d.title, value: d.id })),
]);
const deviceOptions = computed(() =>
  devices.value.map((d) => ({
    label: `${d.name} (${statusLabel('device', d.status)})`,
    value: d.id,
  }))
);

// A device records one session at a time. Say so before the operator tries —
// the server refuses a second start, and the useful next step is the live
// controls of the recording already running.
const busySession = computed(() =>
  sessions.value.find(
    (s) => s.deviceId === startDeviceId.value && s.status === 'recording'
  )
);

const startDevice = computed(() =>
  devices.value.find((d) => d.id === startDeviceId.value)
);
// Why the last try was refused: a camera or microphone, or something else.
const refusal = ref<SourceMissing | null>(null);
const startError = ref('');
// What the last try asked for instead of the saved choice.
const override = ref<SourceOverride>();
const clearRefusal = () => {
  refusal.value = null;
  startError.value = '';
};
watch(startDeviceId, clearRefusal);
const changeStartSources = () => {
  if (!startDevice.value) return;
  startOpen.value = false;
  openSources(startDevice.value);
};

const openStart = async () => {
  // A refused start made a draft; the dialog was then closed (to plug a
  // cable back in) without a start. Reopened, it offers that draft instead
  // of making a second record of the same meeting.
  const leftover = refusedDraft.value;
  startDeviceId.value = devices.value[0]?.id;
  startTitle.value = '';
  startTarget.value = 'new';
  refusedDraft.value = undefined;
  clearRefusal();
  startOpen.value = true;
  if (canViewDevices.value) void refreshReadiness();
  sessionDrafts.value = await bb.listRecordableSessionDrafts();
  if (leftover && sessionDrafts.value.some((d) => d.id === leftover)) {
    startTarget.value = leftover;
  }
};

// The draft a refused quick-start already made: the next try goes into it.
const refusedDraft = ref<string>();
const submitStart = async (sourceOverride?: SourceOverride) => {
  if (!startDeviceId.value || busySession.value || startBusy.value) return;
  startBusy.value = true;
  startError.value = '';
  override.value = sourceOverride;
  try {
    let civicpressSessionId: string;
    const draft =
      startTarget.value !== 'new' ? startTarget.value : refusedDraft.value;
    if (draft) {
      // Into the draft: the agenda stays, and there is one record.
      civicpressSessionId = draft;
      await bb.startSessionOnRecord({
        deviceId: startDeviceId.value,
        civicpressSessionId,
        sourceOverride,
      });
    } else {
      ({ civicpressSessionId } = await bb.quickStartSession({
        deviceId: startDeviceId.value,
        title: startTitle.value.trim() || undefined,
        sourceOverride,
      }));
    }
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sessionStarted'),
      color: 'primary',
    });
    startOpen.value = false;
    refusedDraft.value = undefined; // used: the next meeting gets its own
    // The meeting is run from the session record's own page (live controls).
    await navigateTo(sessionRecordPath(civicpressSessionId));
  } catch (err: unknown) {
    // The dialog stays open and says why.
    console.error('Start session failed:', err);
    refusal.value = sourceMissingOf(err);
    refusedDraft.value = refusedRecordOf(err) ?? refusedDraft.value;
    if (!refusal.value) {
      startError.value =
        (err as { message?: string })?.message ||
        t('settings.broadcastBox.notStarted');
    }
  } finally {
    startBusy.value = false;
  }
};

// --- Stop a session ---
const stopBusyId = ref<string | null>(null);
const stop = async (sess: BroadcastSession) => {
  stopBusyId.value = sess.id;
  try {
    await bb.stopSession(sess.id);
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sessionStopped'),
      color: 'primary',
    });
    await refresh();
  } catch (err: unknown) {
    console.error('Stop session failed:', err);
  } finally {
    stopBusyId.value = null;
  }
};

const sessionRecordPath = (civicpressSessionId: string) =>
  `/records/session/${civicpressSessionId}`;

// --- A recording held before publication (redaction): Retry / Publish ---
const canManageStorage = computed(() =>
  authStore.hasPermission('storage:manage')
);
const heldRedaction = (s: BroadcastSession) => {
  const st = redactionStates.value[s.civicpressSessionId];
  return st && REDACTION_HELD_STATUSES.includes(st.status ?? '') ? st : null;
};
const holdReasonText = (st: RedactionState) =>
  st.holdReason === 'attempts_exhausted' || st.status === 'needs_attention'
    ? t('settings.broadcastBox.redactionHold.attemptsExhausted', {
        attempts: st.attempts ?? '?',
      })
    : t('settings.broadcastBox.redactionHold.visibilityUnknown');
const redactionBusy = ref<string | null>(null);
const publishConfirmFor = ref<BroadcastSession | null>(null);
const publishConfirmOpen = computed({
  get: () => publishConfirmFor.value !== null,
  set: (open: boolean) => {
    if (!open) publishConfirmFor.value = null;
  },
});
const overrideRedaction = async (
  s: BroadcastSession,
  action: 'retry' | 'publish_public'
) => {
  if (redactionBusy.value) return;
  redactionBusy.value = s.civicpressSessionId;
  try {
    await bb.overrideRedaction(s.civicpressSessionId, action);
    publishConfirmFor.value = null;
    toast.add({
      title: t('common.success'),
      description:
        action === 'retry'
          ? t('settings.broadcastBox.redactionHold.retried')
          : t('settings.broadcastBox.redactionHold.published'),
      color: 'primary',
    });
    await refresh();
  } catch (err: unknown) {
    console.error('Redaction override failed:', err);
    toast.add({
      title: t('common.error'),
      description: redactionErrorText(err, t),
      color: 'error',
    });
  } finally {
    redactionBusy.value = null;
  }
};

// --- Recording delivery: stopped recordings on their way from the device ---
const DELIVERY_STATUSES = ['stopping', 'encoding', 'uploading'];
const inDelivery = (s: BroadcastSession) => {
  if (s.metadata?.abandoned || s.status === 'complete') return false;
  if (DELIVERY_STATUSES.includes(s.status)) return true;
  const rec = s.metadata?.deviceRecording;
  // A session the server gave up on whose file the device still holds.
  return (
    s.status === 'failed' &&
    ((!!rec && rec.state !== 'confirmed') || !!s.metadata?.deviceUploadFailed)
  );
};
const deliverySessions = computed(() => sessions.value.filter(inDelivery));
/** One word for where the recording is (device outbox state, or ours). */
const deliveryState = (s: BroadcastSession) =>
  s.metadata?.deviceRecording?.state ??
  (s.metadata?.deviceUploadFailed
    ? 'gave_up'
    : s.metadata?.uploadMissing || s.metadata?.stuckStoppingAlert
      ? 'missing'
      : 'waiting');
const deliveryColor = (state: string) =>
  state === 'needs_attention' || state === 'gave_up' || state === 'missing'
    ? 'error'
    : state === 'uploading' || state === 'finalized'
      ? 'info'
      : 'neutral';
const deviceName = (id: string) =>
  devices.value.find((d) => d.id === id)?.name ?? '';
const deviceHasOutbox = (id: string) =>
  (devices.value.find((d) => d.id === id)?.capabilities?.protocol?.outbox ??
    0) >= 1;
const lastCaptureAlert = (s: BroadcastSession) => {
  const list = s.metadata?.captureAlerts ?? [];
  return list.length ? list[list.length - 1] : null;
};
const formatBytes = (n?: number) => {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

const retryBusyId = ref<string | null>(null);
const retryUpload = async (s: BroadcastSession) => {
  if (retryBusyId.value) return;
  retryBusyId.value = s.id;
  try {
    const rearmed = await bb.retryUploads(s.deviceId, s.id);
    toast.add({
      title: t('common.success'),
      description:
        rearmed === 0
          ? t('settings.broadcastBox.delivery.retryNothing')
          : t('settings.broadcastBox.delivery.retrySent'),
      color: 'primary',
    });
    await refresh();
  } catch (err: unknown) {
    console.error('Upload retry failed:', err);
  } finally {
    retryBusyId.value = null;
  }
};

const abandonFor = ref<BroadcastSession | null>(null);
const abandonOpen = computed({
  get: () => abandonFor.value !== null,
  set: (open: boolean) => {
    if (!open) abandonFor.value = null;
  },
});
const abandonBusy = ref(false);
const confirmAbandon = async () => {
  const s = abandonFor.value;
  if (!s || abandonBusy.value) return;
  abandonBusy.value = true;
  try {
    await bb.abandonSession(s.id);
    abandonFor.value = null;
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.delivery.abandoned'),
      color: 'primary',
    });
    await refresh();
  } catch (err: unknown) {
    console.error('Abandon failed:', err);
  } finally {
    abandonBusy.value = false;
  }
};

const isActive = (s: BroadcastSession) =>
  ['pending', 'recording', 'stopping', 'encoding', 'uploading'].includes(
    s.status
  );

const deviceColor = (s: string) =>
  s === 'active'
    ? 'success'
    : s === 'enrolled'
      ? 'info'
      : s === 'revoked' || s === 'decommissioned'
        ? 'error'
        : 'neutral';
const sessionColor = (s: string) =>
  s === 'complete'
    ? 'success'
    : s === 'failed'
      ? 'error'
      : s === 'recording'
        ? 'warning'
        : 'neutral';
const redactionColor = (s?: string) =>
  s === 'complete'
    ? 'success'
    : s === 'awaiting_visibility' || s === 'needs_attention'
      ? 'error'
      : s === 'pending'
        ? 'warning'
        : 'neutral';

const sessionTitle = (s: BroadcastSession) =>
  (s.metadata?.title as string) || s.civicpressSessionId;
// Dates in the site's language, not the browser's default.
const formatDate = (d?: string) =>
  d ? new Date(d).toLocaleString(locale.value) : '—';
// Status words come from the server in English; show a translation when
// there is one, the raw word otherwise (a status added later still shows).
const statusLabel = (
  group: 'device' | 'session' | 'redaction' | 'delivery' | 'captureAlert',
  value?: string
) => {
  if (!value) return '';
  const key = `settings.broadcastBox.statuses.${group}.${value}`;
  return typeof te === 'function' && te(key) ? t(key) : value;
};

const breadcrumbItems = computed(() => [
  { label: t('common.home'), to: '/' },
  { label: t('common.settings'), to: '/settings' },
  { label: t('settings.broadcastBox.title') },
]);

definePageMeta({
  middleware: ['require-auth', 'require-broadcast-box'],
});

onMounted(refresh);
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar>
        <template #title>
          <h1 class="text-2xl font-semibold">
            {{ t('settings.broadcastBox.title') }}
          </h1>
        </template>
        <template #description>
          {{ t('settings.broadcastBox.description') }}
        </template>
        <template #right>
          <UButton
            icon="i-lucide-refresh-cw"
            color="neutral"
            variant="outline"
            :loading="loading"
            @click="refresh"
          >
            {{ t('settings.broadcastBox.refresh') }}
          </UButton>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <UBreadcrumb :items="breadcrumbItems" />

      <div v-if="!ready || loading" class="py-12 text-center text-gray-500">
        {{ t('common.loading') }}
      </div>

      <UAlert
        v-else-if="error"
        :title="error"
        color="error"
        variant="soft"
        class="mb-6"
      />

      <template v-else>
        <!-- Devices -->
        <UCard
          v-if="canViewDevices"
          class="mb-6 overflow-visible"
          data-testid="devices-card"
        >
          <template #header>
            <div class="flex items-center justify-between">
              <div>
                <h3 class="text-lg font-semibold">
                  {{ t('settings.broadcastBox.devices') }}
                </h3>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  {{ t('settings.broadcastBox.devicesDescription') }}
                </p>
              </div>
              <UButton
                v-if="canEnroll"
                icon="i-lucide-plus"
                color="primary"
                @click="openEnroll"
              >
                {{ t('settings.broadcastBox.enrollDevice') }}
              </UButton>
            </div>
          </template>

          <div
            v-if="devices.length === 0"
            class="py-6 text-center text-gray-500"
          >
            {{ t('settings.broadcastBox.noDevices') }}
          </div>
          <div v-else class="grid gap-3">
            <div
              v-for="d in devices"
              :key="d.id"
              class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between rounded-lg border border-gray-200 dark:border-gray-800 p-3"
            >
              <div>
                <div class="font-medium">{{ d.name }}</div>
                <div class="text-xs text-gray-500">
                  <template v-if="d.roomLocation"
                    >{{ d.roomLocation }} ·
                  </template>
                  {{ t('settings.broadcastBox.lastSeen') }}
                  {{ formatDate(d.lastSeenAt) }}
                </div>
                <div
                  v-if="sourcesSummary(d)"
                  class="text-xs text-gray-500"
                  data-testid="device-sources"
                >
                  {{ sourcesSummary(d) }}
                </div>
                <div
                  v-if="live[d.id]"
                  class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                  data-testid="device-live"
                >
                  <UBadge
                    :color="live[d.id]!.connected ? 'success' : 'neutral'"
                    variant="subtle"
                    size="sm"
                    data-testid="device-connection"
                  >
                    {{
                      live[d.id]!.connected
                        ? t('settings.broadcastBox.deviceState.online')
                        : t('settings.broadcastBox.deviceState.offline')
                    }}
                  </UBadge>
                  <UBadge
                    v-if="
                      live[d.id]!.connected &&
                      (live[d.id]!.health === 'unhealthy' ||
                        live[d.id]!.health === 'degraded')
                    "
                    color="error"
                    variant="subtle"
                    size="sm"
                    data-testid="device-unhealthy"
                  >
                    {{ t('settings.broadcastBox.deviceState.needsAttention') }}
                  </UBadge>
                  <span
                    v-if="live[d.id]!.connected && live[d.id]!.metrics"
                    class="text-gray-500"
                    data-testid="device-metrics"
                  >
                    {{
                      t('settings.broadcastBox.deviceState.metrics', {
                        cpu: Math.round(live[d.id]!.metrics!.cpuPercent),
                        memory: Math.round(live[d.id]!.metrics!.memoryPercent),
                        disk: Math.round(live[d.id]!.metrics!.diskPercent),
                      })
                    }}
                  </span>
                </div>
                <MissingSources
                  v-if="isManageable(d)"
                  class="mt-2"
                  :device="d"
                  :can-change="canManageDevices"
                  @change="openSources(d)"
                />
                <div
                  v-if="screenBadges(d).length > 0"
                  class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                  data-testid="device-screen"
                >
                  <span class="text-gray-500"
                    >{{ t('settings.broadcastBox.roomScreen.title')
                    }}{{ t('common.colon') }}</span
                  >
                  <UBadge
                    v-for="badge in screenBadges(d)"
                    :key="badge.key"
                    :color="badge.color"
                    variant="subtle"
                    size="sm"
                  >
                    {{ t(`settings.broadcastBox.roomScreen.${badge.key}`) }}
                  </UBadge>
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <UButton
                  v-if="canManageDevices && isManageable(d)"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  icon="i-lucide-pencil"
                  :aria-label="t('settings.broadcastBox.editDevice.title')"
                  data-testid="open-edit-device"
                  @click="openEdit(d)"
                />
                <UButton
                  v-if="canManageDevices && isManageable(d)"
                  size="xs"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-video"
                  data-testid="open-sources"
                  @click="openSources(d)"
                >
                  {{ t('settings.broadcastBox.sources.button') }}
                </UButton>
                <UButton
                  v-if="canManageDevices && canSetPicture(d)"
                  size="xs"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-sliders-horizontal"
                  data-testid="open-picture"
                  @click="openPicture(d)"
                >
                  {{ t('settings.broadcastBox.picture.title') }}
                </UButton>
                <UButton
                  v-if="canManageDevices && hasScreen(d)"
                  size="xs"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-tv"
                  data-testid="open-room-screen"
                  @click="openScreen(d)"
                >
                  {{ t('settings.broadcastBox.roomScreen.title') }}
                </UButton>
                <UButton
                  v-if="
                    canManageDevices &&
                    isManageable(d) &&
                    hasFeature(d, 'control_page')
                  "
                  size="xs"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-key-round"
                  data-testid="open-control-page"
                  @click="openControl(d)"
                >
                  {{ t('settings.broadcastBox.controlPage.title') }}
                </UButton>
                <UBadge :color="deviceColor(d.status)" variant="soft">
                  {{ statusLabel('device', d.status) }}
                </UBadge>
              </div>
            </div>
          </div>
        </UCard>

        <!-- Room screen: what every appliance shows unless it has its own -->
        <UCard
          v-if="anyScreen && canManageTown"
          class="mb-6 overflow-visible"
          data-testid="room-screen-card"
        >
          <template #header>
            <div class="flex items-center justify-between gap-2">
              <div>
                <h3 class="text-lg font-semibold">
                  {{ t('settings.broadcastBox.roomScreen.defaults.title') }}
                </h3>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  {{
                    t('settings.broadcastBox.roomScreen.defaults.description')
                  }}
                </p>
              </div>
              <UButton
                color="neutral"
                variant="soft"
                icon="i-lucide-tv"
                data-testid="open-room-screen-defaults"
                @click="openScreen()"
              >
                {{ t('settings.broadcastBox.roomScreen.defaults.change') }}
              </UButton>
            </div>
          </template>
        </UCard>

        <!-- Recording delivery: stopped recordings on their way -->
        <UCard
          v-if="deliverySessions.length > 0"
          class="mt-6 overflow-visible"
          data-testid="delivery-card"
        >
          <template #header>
            <div>
              <h3 class="text-lg font-semibold">
                {{ t('settings.broadcastBox.delivery.title') }}
              </h3>
              <p class="text-sm text-gray-600 dark:text-gray-400">
                {{ t('settings.broadcastBox.delivery.description') }}
              </p>
            </div>
          </template>
          <div class="grid gap-3">
            <div
              v-for="s in deliverySessions"
              :key="s.id"
              class="flex flex-col gap-2 rounded-lg border border-gray-200 dark:border-gray-800 p-3 sm:flex-row sm:items-start sm:justify-between"
              data-testid="delivery-row"
            >
              <div class="min-w-0 space-y-1">
                <div class="font-medium truncate">{{ sessionTitle(s) }}</div>
                <div class="text-xs text-gray-500">
                  <template v-if="deviceName(s.deviceId)"
                    >{{ deviceName(s.deviceId) }} ·
                  </template>
                  {{ t('settings.broadcastBox.delivery.stoppedAt') }}
                  {{ formatDate(s.stoppedAt) }}
                  <template v-if="s.metadata?.deviceRecording?.fileSize">
                    · {{ formatBytes(s.metadata.deviceRecording.fileSize) }}
                  </template>
                </div>
                <div
                  v-if="s.metadata?.deviceRecording"
                  class="text-xs text-gray-600 dark:text-gray-400"
                  data-testid="delivery-attempts"
                >
                  {{
                    t('settings.broadcastBox.delivery.attempts', {
                      count: s.metadata.deviceRecording.attempts,
                    })
                  }}
                  <template v-if="s.metadata.deviceRecording.nextAttemptAt">
                    ·
                    {{ t('settings.broadcastBox.delivery.nextAttempt') }}
                    {{ formatDate(s.metadata.deviceRecording.nextAttemptAt) }}
                  </template>
                </div>
                <div
                  v-if="
                    s.metadata?.deviceRecording?.lastError ||
                    s.metadata?.deviceUploadFailed?.error
                  "
                  class="font-mono text-xs text-red-700 dark:text-red-300 break-words"
                  data-testid="delivery-error"
                >
                  {{
                    s.metadata?.deviceRecording?.lastError ||
                    s.metadata?.deviceUploadFailed?.error
                  }}
                </div>
                <div
                  v-if="lastCaptureAlert(s)"
                  class="text-xs text-amber-700 dark:text-amber-300"
                  data-testid="delivery-capture-alert"
                >
                  {{ t('settings.broadcastBox.delivery.captureAlert') }}
                  {{ statusLabel('captureAlert', lastCaptureAlert(s)!.kind) }}
                </div>
                <div
                  v-if="s.metadata?.stopResend?.count"
                  class="text-xs text-gray-500"
                  data-testid="delivery-stop-resent"
                >
                  {{
                    t('settings.broadcastBox.delivery.stopResent', {
                      count: s.metadata.stopResend.count,
                    })
                  }}
                </div>
                <div
                  v-if="s.metadata?.stuckStoppingAlert"
                  class="text-xs text-red-700 dark:text-red-300"
                  data-testid="delivery-stuck"
                >
                  {{ t('settings.broadcastBox.delivery.stuck') }}
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <UBadge
                  :color="deliveryColor(deliveryState(s))"
                  variant="soft"
                  data-testid="delivery-state"
                >
                  {{ statusLabel('delivery', deliveryState(s)) }}
                </UBadge>
                <UButton
                  v-if="
                    canManageDevices &&
                    deviceHasOutbox(s.deviceId) &&
                    deliveryState(s) === 'needs_attention'
                  "
                  size="sm"
                  color="primary"
                  variant="soft"
                  icon="i-lucide-upload"
                  :loading="retryBusyId === s.id"
                  data-testid="delivery-retry"
                  @click="retryUpload(s)"
                >
                  {{ t('settings.broadcastBox.delivery.retry') }}
                </UButton>
                <UButton
                  v-if="
                    canManageSessions && DELIVERY_STATUSES.includes(s.status)
                  "
                  size="sm"
                  color="error"
                  variant="ghost"
                  icon="i-lucide-archive-x"
                  data-testid="delivery-abandon"
                  @click="abandonFor = s"
                >
                  {{ t('settings.broadcastBox.delivery.abandon') }}
                </UButton>
              </div>
            </div>
          </div>
        </UCard>

        <!-- Sessions -->
        <UCard class="overflow-visible">
          <template #header>
            <div class="flex items-center justify-between">
              <div>
                <h3 class="text-lg font-semibold">
                  {{ t('settings.broadcastBox.sessions') }}
                </h3>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  {{ t('settings.broadcastBox.sessionsDescription') }}
                </p>
              </div>
              <UButton
                v-if="canCreateSessions"
                icon="i-lucide-circle-play"
                color="primary"
                :disabled="devices.length === 0"
                @click="openStart"
              >
                {{ t('settings.broadcastBox.startSession') }}
              </UButton>
            </div>
          </template>

          <div
            v-if="sessions.length === 0"
            class="py-6 text-center text-gray-500"
          >
            {{ t('settings.broadcastBox.noSessions') }}
          </div>
          <div v-else class="grid gap-3">
            <div
              v-for="s in sessions"
              :key="s.id"
              class="flex flex-col gap-2 rounded-lg border border-gray-200 dark:border-gray-800 p-3 sm:flex-row sm:items-center sm:justify-between"
              data-testid="session-row"
            >
              <div class="min-w-0">
                <div class="font-medium truncate">{{ sessionTitle(s) }}</div>
                <div class="text-xs text-gray-500">
                  {{ t('settings.broadcastBox.started') }}
                  {{ formatDate(s.startedAt) }}
                </div>
                <div
                  v-if="heldRedaction(s)"
                  class="mt-1 space-y-1 text-xs"
                  data-testid="redaction-hold"
                >
                  <div class="text-gray-700 dark:text-gray-300">
                    {{ holdReasonText(heldRedaction(s)!) }}
                  </div>
                  <div
                    v-if="heldRedaction(s)!.lastError"
                    class="font-mono text-gray-500 break-words"
                    data-testid="redaction-hold-error"
                  >
                    {{ heldRedaction(s)!.lastError }}
                  </div>
                  <div v-if="canManageStorage" class="flex flex-wrap gap-2">
                    <UButton
                      size="xs"
                      color="primary"
                      variant="soft"
                      icon="i-lucide-rotate-ccw"
                      :loading="redactionBusy === s.civicpressSessionId"
                      data-testid="redaction-retry"
                      @click="overrideRedaction(s, 'retry')"
                    >
                      {{ t('settings.broadcastBox.redactionHold.retry') }}
                    </UButton>
                    <UButton
                      size="xs"
                      color="warning"
                      variant="soft"
                      icon="i-lucide-globe"
                      data-testid="redaction-publish"
                      @click="publishConfirmFor = s"
                    >
                      {{ t('settings.broadcastBox.redactionHold.publish') }}
                    </UButton>
                  </div>
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <UBadge :color="sessionColor(s.status)" variant="soft">
                  {{ statusLabel('session', s.status) }}
                </UBadge>
                <UBadge
                  v-if="redaction[s.civicpressSessionId]"
                  :color="redactionColor(redaction[s.civicpressSessionId])"
                  variant="soft"
                >
                  {{ t('settings.broadcastBox.redaction')
                  }}{{ t('common.colon') }}
                  {{
                    statusLabel('redaction', redaction[s.civicpressSessionId])
                  }}
                </UBadge>
                <UButton
                  v-if="s.status === 'recording'"
                  :to="sessionRecordPath(s.civicpressSessionId)"
                  size="sm"
                  color="error"
                  icon="i-lucide-radio"
                  data-testid="open-live"
                >
                  {{ t('settings.broadcastBox.live.openLive') }}
                </UButton>
                <UButton
                  v-else
                  :to="sessionRecordPath(s.civicpressSessionId)"
                  size="sm"
                  variant="ghost"
                  icon="i-lucide-external-link"
                >
                  {{ t('settings.broadcastBox.viewRecord') }}
                </UButton>
                <UButton
                  v-if="canManageSessions && isActive(s)"
                  size="sm"
                  color="error"
                  variant="soft"
                  icon="i-lucide-circle-stop"
                  :loading="stopBusyId === s.id"
                  @click="stop(s)"
                >
                  {{ t('settings.broadcastBox.stop') }}
                </UButton>
              </div>
            </div>
          </div>
        </UCard>
      </template>

      <!-- Abandon a stopped session whose recording never arrived -->
      <UModal
        v-model:open="abandonOpen"
        :title="t('settings.broadcastBox.delivery.abandonTitle')"
        :description="t('settings.broadcastBox.delivery.abandonDescription')"
      >
        <template #body>
          <div class="flex justify-end gap-2" data-testid="abandon-confirm">
            <UButton
              color="neutral"
              variant="ghost"
              @click="abandonOpen = false"
            >
              {{ t('common.cancel') }}
            </UButton>
            <UButton
              color="error"
              :loading="abandonBusy"
              data-testid="abandon-submit"
              @click="confirmAbandon"
            >
              {{ t('settings.broadcastBox.delivery.abandon') }}
            </UButton>
          </div>
        </template>
      </UModal>

      <!-- Publish a held recording as fully public -->
      <UModal
        v-model:open="publishConfirmOpen"
        :title="t('settings.broadcastBox.redactionHold.publishTitle')"
        :description="
          t('settings.broadcastBox.redactionHold.publishDescription')
        "
      >
        <template #body>
          <div class="flex justify-end gap-2" data-testid="publish-confirm">
            <UButton
              color="neutral"
              variant="ghost"
              @click="publishConfirmOpen = false"
            >
              {{ t('common.cancel') }}
            </UButton>
            <UButton
              color="warning"
              :loading="!!redactionBusy"
              data-testid="publish-submit"
              @click="
                publishConfirmFor &&
                overrideRedaction(publishConfirmFor, 'publish_public')
              "
            >
              {{ t('settings.broadcastBox.redactionHold.publish') }}
            </UButton>
          </div>
        </template>
      </UModal>

      <!-- Enroll device modal -->
      <UModal
        v-model:open="enrollOpen"
        :title="t('settings.broadcastBox.enrollDevice')"
        :description="t('settings.broadcastBox.enrollDescription')"
      >
        <template #body>
          <div v-if="!enrollResult" class="space-y-4">
            <UFormField :label="t('settings.broadcastBox.deviceName')" required>
              <UInput
                v-model="enrollName"
                :placeholder="t('settings.broadcastBox.deviceNamePlaceholder')"
              />
            </UFormField>
            <UFormField :label="t('settings.broadcastBox.roomLocation')">
              <UInput v-model="enrollRoom" />
            </UFormField>
            <div class="flex justify-end gap-2">
              <UButton
                color="neutral"
                variant="ghost"
                @click="enrollOpen = false"
              >
                {{ t('common.cancel') }}
              </UButton>
              <UButton
                color="primary"
                :loading="enrollBusy"
                :disabled="!enrollName.trim()"
                @click="submitEnroll"
              >
                {{ t('settings.broadcastBox.enroll') }}
              </UButton>
            </div>
          </div>

          <div v-else class="space-y-3">
            <p class="text-sm text-gray-600 dark:text-gray-400">
              {{ t('settings.broadcastBox.enrollResultHelp') }}
            </p>
            <div class="rounded-lg bg-gray-50 dark:bg-gray-900 p-3 space-y-2">
              <div>
                <div class="text-xs text-gray-500">
                  {{ t('settings.broadcastBox.enrollmentCode') }}
                </div>
                <code class="font-mono text-sm break-all">{{
                  enrollResult.enrollmentCode
                }}</code>
              </div>
              <div>
                <div class="text-xs text-gray-500">
                  {{ t('settings.broadcastBox.deviceUuid') }}
                </div>
                <code class="font-mono text-sm break-all">{{
                  enrollResult.deviceUuid
                }}</code>
              </div>
              <div class="text-xs text-gray-500">
                {{ t('settings.broadcastBox.expires') }}
                {{ formatDate(enrollResult.expiresAt) }}
              </div>
            </div>
            <div class="flex justify-end">
              <UButton color="primary" @click="enrollOpen = false">
                {{ t('settings.broadcastBox.done') }}
              </UButton>
            </div>
          </div>
        </template>
      </UModal>

      <DeviceSourcesDialog
        v-model:open="sourcesOpen"
        :device="sourcesDevice"
        :recording="sourcesDeviceRecording"
        @saved="onSourcesSaved"
      />

      <PictureSettingsDialog
        v-model:open="pictureOpen"
        :device="pictureDevice"
        :recording="pictureDeviceRecording"
      />

      <RoomScreenDialog
        v-model:open="screenOpen"
        :device="screenDevice"
        :recording="screenDeviceRecording"
        @saved="loadScreens"
      />

      <ControlPageDialog
        v-model:open="controlOpen"
        :device="controlDevice"
        :connected="
          !!controlDevice && live[controlDevice.id]?.connected === true
        "
        @changed="refreshReadiness"
      />

      <UModal
        v-model:open="editOpen"
        :title="t('settings.broadcastBox.editDevice.title')"
        :description="t('settings.broadcastBox.editDevice.description')"
      >
        <template #body>
          <div class="space-y-4" data-testid="edit-device">
            <UFormField :label="t('settings.broadcastBox.deviceName')" required>
              <UInput v-model="editName" data-testid="edit-device-name" />
            </UFormField>
            <UFormField :label="t('settings.broadcastBox.roomLocation')">
              <UInput v-model="editRoom" data-testid="edit-device-room" />
            </UFormField>
            <UAlert
              v-if="editError"
              :title="editError"
              color="error"
              variant="subtle"
              data-testid="edit-device-error"
            />
            <div class="flex justify-end gap-2">
              <UButton
                color="neutral"
                variant="ghost"
                @click="editOpen = false"
              >
                {{ t('common.cancel') }}
              </UButton>
              <UButton
                color="primary"
                :loading="editBusy"
                :disabled="!editName.trim() || !editChanged"
                data-testid="edit-device-save"
                @click="submitEdit"
              >
                {{ t('common.save') }}
              </UButton>
            </div>
          </div>
        </template>
      </UModal>

      <!-- Start session modal -->
      <UModal
        v-model:open="startOpen"
        :title="t('settings.broadcastBox.startSession')"
        :description="t('settings.broadcastBox.startDescription')"
      >
        <template #body>
          <div class="space-y-4">
            <UFormField :label="t('settings.broadcastBox.device')" required>
              <USelectMenu
                v-model="startDeviceId"
                :items="deviceOptions"
                :disabled="startBusy"
                value-key="value"
                :placeholder="t('settings.broadcastBox.selectDevice')"
              />
            </UFormField>
            <UFormField
              v-if="sessionDrafts.length > 0"
              :label="t('settings.broadcastBox.recordInto')"
              :help="t('settings.broadcastBox.recordIntoHelp')"
            >
              <USelectMenu
                v-model="startTarget"
                :items="startTargetOptions"
                value-key="value"
                data-testid="start-target"
              />
            </UFormField>
            <UFormField
              v-if="startTarget === 'new'"
              :label="t('settings.broadcastBox.sessionTitle')"
            >
              <UInput v-model="startTitle" :disabled="!!refusedDraft" />
            </UFormField>
            <UAlert
              v-if="busySession"
              :title="t('settings.broadcastBox.deviceBusy')"
              color="warning"
              variant="subtle"
              icon="i-lucide-circle-dot"
              data-testid="device-busy"
            >
              <template v-if="busySession.civicpressSessionId" #description>
                <NuxtLink
                  class="underline"
                  :to="sessionRecordPath(busySession.civicpressSessionId)"
                  data-testid="device-busy-open-live"
                >
                  {{ t('settings.broadcastBox.live.openLive') }}
                </NuxtLink>
              </template>
            </UAlert>
            <MissingSources
              v-if="!refusal"
              :device="startDevice"
              :can-change="canManageDevices"
              @change="changeStartSources"
            />
            <StartRefused
              v-if="refusal"
              :refusal="refusal"
              :device="startDevice"
              :busy="startBusy"
              :previous="override"
              @start="submitStart"
            />
            <UAlert
              v-if="startError"
              :title="startError"
              color="error"
              variant="subtle"
              data-testid="start-error"
            />
            <div class="flex justify-end gap-2">
              <UButton
                color="neutral"
                variant="ghost"
                @click="startOpen = false"
              >
                {{ t('common.cancel') }}
              </UButton>
              <UButton
                color="primary"
                :loading="startBusy"
                :disabled="!startDeviceId || !!busySession"
                data-testid="start-submit"
                @click="submitStart()"
              >
                {{
                  refusal
                    ? t('settings.broadcastBox.startRefused.retry')
                    : t('settings.broadcastBox.start')
                }}
              </UButton>
            </div>
          </div>
        </template>
      </UModal>

      <SystemFooter />
    </template>
  </UDashboardPanel>
</template>
