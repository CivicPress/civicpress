import { apiErrorCode, useBroadcastBox } from './useBroadcastBox';

/** What there is to show, or why there is no picture. */
export type CameraPreviewState =
  | 'loading'
  | 'live'
  | 'recording' // no request is made
  | 'unavailable' // the appliance says a recording or broadcast is on
  | 'unsupported' // an appliance from before this feature
  | 'cameraNotConnected'
  | 'deviceNotConnected'
  | 'noAnswer'
  | 'failed';

const REASONS: Record<string, CameraPreviewState> = {
  ERR_PREVIEW_UNAVAILABLE: 'unavailable',
  ERR_INVALID_COMMAND: 'unsupported',
  // What appliances from before this feature answer to its unknown command.
  ERR_PREVIEW_NOT_ACTIVE: 'unsupported',
  ERR_CAMERA_NOT_CONNECTED: 'cameraNotConnected',
  DEVICE_NOT_CONNECTED: 'deviceNotConnected',
  TIMEOUT: 'noAnswer',
};
/** At most five pictures per second. */
const FRAME_MS = 200;
const RETRY_MS = 3000;
const RETRY_UNAVAILABLE_MS = 5000;

/** One camera, from choosing it until leaving it. */
interface Watch {
  deviceId: string;
  camera: string;
  /** The appliance was asked, so it may have the camera open. */
  asked: boolean;
  /** When the last picture was asked for. */
  askedAt: number;
  /** The browser tab was hidden when the next picture was due. */
  waiting: boolean;
}

/**
 * The picture of one camera, one still after the other: the next is asked for
 * when the last one is on the screen. `target` is null while nobody looks.
 */
export function useCameraPreview(
  target: () => { deviceId: string; camera: string } | null,
  recording: () => boolean
) {
  const bb = useBroadcastBox();
  const src = ref('');
  const state = ref<CameraPreviewState>('loading');
  let watching: Watch | null = null;
  /** The appliance that does not know previews: not asked again per camera. */
  let tooOld: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // One request at a time. It also keeps a stop behind the picture asked for
  // before it, which would open the camera again.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(request: () => Promise<T>): Promise<T> => {
    const answer = queue.then(request);
    queue = answer.catch(() => undefined);
    return answer;
  };

  const askAgain = (mine: Watch, ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void ask(mine), Math.max(0, ms));
  };
  const noPicture = (mine: Watch, reason: CameraPreviewState) => {
    // The last picture would pass for a live one.
    src.value = '';
    state.value = reason;
    if (reason === 'unsupported') {
      tooOld = mine.deviceId;
      return;
    }
    askAgain(mine, reason === 'unavailable' ? RETRY_UNAVAILABLE_MS : RETRY_MS);
  };
  const ask = async (mine: Watch) => {
    if (document.hidden) {
      mine.waiting = true;
      return;
    }
    try {
      const jpeg = await inTurn(async () => {
        if (watching !== mine) return null;
        mine.asked = true;
        mine.askedAt = Date.now();
        return bb.cameraPreviewFrame(mine.deviceId, mine.camera);
      });
      // No longer the chosen camera.
      if (!jpeg || watching !== mine) return;
      const picture = `data:image/jpeg;base64,${jpeg}`;
      const same = picture === src.value;
      src.value = picture;
      // The same picture again: the browser does not load it a second time.
      if (same) onShown();
    } catch (err: unknown) {
      if (watching !== mine) return;
      noPicture(mine, REASONS[apiErrorCode(err) ?? ''] ?? 'failed');
    }
  };

  /** The picture is on the screen. */
  const onShown = () => {
    if (!watching || !src.value) return;
    state.value = 'live';
    askAgain(watching, watching.askedAt + FRAME_MS - Date.now());
  };
  /** The browser cannot show what the appliance sent. */
  const onBroken = () => {
    if (watching && src.value) noPicture(watching, 'failed');
  };

  const leave = (stop = true) => {
    const left = watching;
    watching = null;
    clearTimeout(timer);
    src.value = '';
    if (!left || !stop || left.deviceId === tooOld) return;
    void inTurn(async () => {
      if (left.asked) await bb.cameraPreviewStop(left.deviceId);
    }).catch((err: unknown) => {
      // It closes the camera by itself a few seconds later.
      console.warn('Stopping the camera preview failed:', err);
    });
  };

  watch(
    [() => target()?.deviceId, () => target()?.camera, recording],
    ([deviceId, camera, isRecording]) => {
      // A recording has taken the camera already: nothing left to stop.
      leave(!isRecording);
      if (!deviceId) tooOld = undefined;
      if (deviceId && deviceId === tooOld) return;
      state.value = isRecording ? 'recording' : 'loading';
      if (!deviceId || !camera || isRecording) return;
      watching = {
        deviceId,
        camera,
        asked: false,
        askedAt: 0,
        waiting: false,
      };
      void ask(watching);
    },
    { immediate: true }
  );

  const onVisibility = () => {
    if (document.hidden || !watching?.waiting) return;
    watching.waiting = false;
    void ask(watching);
  };
  onMounted(() => document.addEventListener('visibilitychange', onVisibility));
  onUnmounted(() => {
    document.removeEventListener('visibilitychange', onVisibility);
    leave();
  });

  return { src, state, onShown, onBroken };
}
