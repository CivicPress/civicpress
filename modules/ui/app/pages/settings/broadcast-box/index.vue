<script setup lang="ts">
import SystemFooter from '~/components/SystemFooter.vue';
import DeviceSourcesDialog from './_components/DeviceSourcesDialog.vue';
// Import the composable explicitly (not via auto-import): pulling `type`s from
// this file below would otherwise suppress the auto-import of useBroadcastBox.
import {
  useBroadcastBox,
  pipCameraId,
  type BroadcastDevice,
  type BroadcastSession,
  type CaptureSource,
  type PipLayout,
  type DeviceLiveState,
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
const redaction = ref<Record<string, string>>({});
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
    const statuses = await Promise.all(
      s.map((sess: BroadcastSession) =>
        bb.getRedactionStatus(sess.civicpressSessionId)
      )
    );
    const next: Record<string, string> = {};
    s.forEach((sess: BroadcastSession, i: number) => {
      const st = statuses[i];
      if (st) next[sess.civicpressSessionId] = st;
    });
    redaction.value = next;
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
// What the device is set to record from, for its row. The appliance's own
// names end with a colon ("Razer Kiyo Pro (usb-…):"); that is not shown.
const sourceName = (src: CaptureSource | null | undefined) =>
  (src?.name || src?.identifier || '').replace(/:\s*$/, '');
const sourcesSummary = (d: BroadcastDevice) => {
  if (!isManageable(d)) return '';
  const byId = (id: string | null | undefined) =>
    d.capabilities?.videoSourceObjects?.find((s) => s.identifier === id) ??
    (id ? { identifier: id } : null);
  const main = pipCameraId(d.pipConfig?.mainSource);
  const inset = pipCameraId(d.pipConfig?.pipSource);
  const video =
    d.pipConfig?.configured && main && inset
      ? t('settings.broadcastBox.sources.rowPip', {
          main: sourceName(byId(main)),
          inset: sourceName(byId(inset)),
        })
      : sourceName(d.activeSources?.video);
  return [video, sourceName(d.activeSources?.audio)]
    .filter(Boolean)
    .join(' · ');
};
const openSources = (d: BroadcastDevice) => {
  sourcesDeviceId.value = d.id;
  sourcesOpen.value = true;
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

const openStart = async () => {
  startDeviceId.value = devices.value[0]?.id;
  startTitle.value = '';
  startTarget.value = 'new';
  startOpen.value = true;
  sessionDrafts.value = await bb.listRecordableSessionDrafts();
};

const submitStart = async () => {
  if (!startDeviceId.value || busySession.value) return;
  startBusy.value = true;
  try {
    let civicpressSessionId: string;
    if (startTarget.value !== 'new') {
      // Into the draft: the agenda stays, and there is one record.
      civicpressSessionId = startTarget.value;
      await bb.startSessionOnRecord({
        deviceId: startDeviceId.value,
        civicpressSessionId,
      });
    } else {
      ({ civicpressSessionId } = await bb.quickStartSession({
        deviceId: startDeviceId.value,
        title: startTitle.value.trim() || undefined,
      }));
    }
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sessionStarted'),
      color: 'primary',
    });
    startOpen.value = false;
    // The meeting is run from the session record's own page (live controls).
    await navigateTo(sessionRecordPath(civicpressSessionId));
  } catch (err: unknown) {
    console.error('Start session failed:', err);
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
    : s === 'awaiting_visibility'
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
  group: 'device' | 'session' | 'redaction',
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
              </div>
              <div class="flex items-center gap-2">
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
                <UBadge :color="deviceColor(d.status)" variant="soft">
                  {{ statusLabel('device', d.status) }}
                </UBadge>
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
              <UInput v-model="startTitle" />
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
                @click="submitStart"
              >
                {{ t('settings.broadcastBox.start') }}
              </UButton>
            </div>
          </div>
        </template>
      </UModal>

      <SystemFooter />
    </template>
  </UDashboardPanel>
</template>
