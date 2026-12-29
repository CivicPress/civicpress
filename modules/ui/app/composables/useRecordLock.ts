import { ref, computed } from 'vue';
import type { ApiResponse } from '~/utils/api-response';
import type { RecordLockResponse } from '~/types/api-responses';
import { useNuxtApp } from '#app';

/**
 * Advisory edit lock on a record (the server does not refuse a save from
 * someone who does not hold it; the draft-version check guards lost updates).
 *
 * Lifecycle is explicit: call `start()` once the record id is known and
 * `stop()` + `releaseLock()` when the editor goes away. The composable does
 * not hook into the component lifecycle itself, because its caller creates it
 * in setup but only knows the record id after an await.
 *
 * A lock you hold yourself is never "locked": `lockedByOther` is the only
 * thing an editor should disable on.
 */

export interface LockInfo {
  locked: boolean;
  /** The server's holder key: a user id as a string (older rows: a username). */
  lockedBy: string | null;
  /** Display name or username of the holder, when the server could find it. */
  lockedByName: string | null;
  lockedAt: string | null;
  expiresAt: string | null;
  /** The current user holds this lock. */
  heldByMe: boolean;
}

interface UseRecordLockOptions {
  /** The record id, or a getter for it (read on every request). */
  recordId: string | (() => string | null | undefined);
  lockDurationMinutes?: number;
  /** How often to renew a held lock, or look again at someone else's. */
  pollIntervalMs?: number;
  onLockAcquired?: () => void;
  /** A lock this user held is gone (expired and taken, or removed). */
  onLockLost?: () => void;
  onLockError?: (error: Error) => void;
}

/** The plain object $civicApi throws on an HTTP error (plugins/01-civicApi). */
interface CivicApiError {
  status?: number;
  errorCode?: string;
  message?: string;
  data?: {
    error?: {
      code?: string;
      message?: string;
      details?: Partial<RecordLockResponse>;
    };
  };
}

const UNLOCKED: LockInfo = {
  locked: false,
  lockedBy: null,
  lockedByName: null,
  lockedAt: null,
  expiresAt: null,
  heldByMe: false,
};

// Lock failures are explained by the editor (banner, lock-lost toast), and a
// contended lock is looked at every poll: no generic "Request failed" toast.
const QUIET = { suppressErrorToast: true } as const;

export function useRecordLock(options: UseRecordLockOptions) {
  const {
    lockDurationMinutes: _lockDurationMinutes = 30,
    pollIntervalMs = 30000,
    onLockAcquired,
    onLockLost,
    onLockError,
  } = options;

  const lockInfo = ref<LockInfo>({ ...UNLOCKED });
  const lockedByOther = computed(
    () => lockInfo.value.locked && !lockInfo.value.heldByMe
  );
  const isAcquiring = ref(false);
  const error = ref<Error | null>(null);

  const $civicApi = useNuxtApp().$civicApi;

  let timer: ReturnType<typeof setInterval> | null = null;
  let started = false;
  // Only the newest answer may set lockInfo: a slow GET must not overwrite
  // a later successful acquire.
  let generation = 0;
  let pendingPost: Promise<boolean> | null = null;
  // The server may hold a lock for us (a POST succeeded and no DELETE since).
  let serverMayHoldMine = false;

  const resolveId = (): string | null => {
    const id =
      typeof options.recordId === 'function'
        ? options.recordId()
        : options.recordId;
    return id ? String(id) : null;
  };
  const lockUrl = (id: string) => `/api/v1/records/${id}/lock`;

  /** Does a holder key name the current user? Ids and usernames both count. */
  const isMe = (lockedBy: string | null | undefined): boolean => {
    if (!lockedBy) return false;
    const user = useAuthStore().user;
    if (!user) return false;
    return (
      (user.id !== undefined &&
        user.id !== null &&
        lockedBy === String(user.id)) ||
      (!!user.username && lockedBy === user.username)
    );
  };

  const toLockInfo = (
    data: Partial<RecordLockResponse> | undefined,
    fallbackHeldByMe?: boolean
  ): LockInfo => {
    const locked = !!data?.locked;
    if (!locked) return { ...UNLOCKED };
    const lockedBy = data?.lockedBy ?? null;
    const heldByMe =
      typeof data?.heldByMe === 'boolean'
        ? data.heldByMe
        : (fallbackHeldByMe ?? isMe(lockedBy));
    return {
      locked: true,
      lockedBy,
      lockedByName: data?.lockedByName ?? null,
      lockedAt: data?.lockedAt ?? null,
      expiresAt: data?.expiresAt ?? null,
      heldByMe,
    };
  };

  /** Set lockInfo; tell the caller if a lock this user held is gone. */
  const apply = (next: LockInfo) => {
    const wasMine = lockInfo.value.locked && lockInfo.value.heldByMe;
    lockInfo.value = next;
    if (wasMine && !next.heldByMe && onLockLost) onLockLost();
  };

  const isLockConflict = (err: unknown): err is CivicApiError => {
    const e = err as CivicApiError | null;
    return (
      !!e &&
      (e.status === 409 ||
        e.errorCode === 'RECORD_LOCKED' ||
        e.data?.error?.code === 'RECORD_LOCKED')
    );
  };

  const holderLabel = (info: LockInfo) =>
    info.lockedByName || info.lockedBy || 'another user';

  /**
   * POST the lock (also renews one already held). `notify` fires the
   * acquired/error callbacks; a renewal stays quiet.
   */
  const postLock = async (notify: boolean): Promise<boolean> => {
    const id = resolveId();
    if (!id) return false;
    const gen = ++generation;
    isAcquiring.value = true;
    try {
      const response = (await $civicApi(lockUrl(id), {
        method: 'POST',
        ...QUIET,
      })) as ApiResponse<RecordLockResponse>;
      if (!response?.success) return false;
      serverMayHoldMine = true;
      if (gen === generation) {
        // A success means this user holds it, whatever the answer carries.
        apply({
          ...toLockInfo({ ...response.data, locked: true }, true),
          heldByMe: true,
        });
      }
      error.value = null;
      if (notify && onLockAcquired) onLockAcquired();
      return true;
    } catch (err) {
      if (isLockConflict(err)) {
        const details = err.data?.error?.details;
        const next = toLockInfo({ ...details, locked: true }, false);
        // A 409 is never this user's own lock.
        next.heldByMe = false;
        serverMayHoldMine = false;
        if (gen === generation) apply(next);
        const lockError = new Error(`Record is locked by ${holderLabel(next)}`);
        error.value = lockError;
        if (notify && onLockError) onLockError(lockError);
        return false;
      }
      const lockError =
        err instanceof Error
          ? err
          : new Error(
              (err as CivicApiError | null)?.message || 'Failed to acquire lock'
            );
      error.value = lockError;
      if (notify && onLockError) onLockError(lockError);
      return false;
    } finally {
      isAcquiring.value = false;
    }
  };

  // Every lock POST in flight — acquire AND renewal: releaseLock waits for
  // it, or a renewal the server handles after the DELETE re-creates the lock.
  const trackPost = (p: Promise<boolean>): Promise<boolean> => {
    pendingPost = p;
    void p.finally(() => {
      if (pendingPost === p) pendingPost = null;
    });
    return p;
  };

  const acquireLock = (): Promise<boolean> => trackPost(postLock(true));

  const releaseLock = async () => {
    const id = resolveId();
    if (!id) return;
    // A POST still in flight (acquire or renewal) may yet take the lock.
    if (pendingPost) await pendingPost.catch(() => false);
    if (!serverMayHoldMine && !lockInfo.value.heldByMe) return;
    ++generation;
    try {
      await $civicApi(lockUrl(id), { method: 'DELETE', ...QUIET });
      serverMayHoldMine = false;
      lockInfo.value = { ...UNLOCKED };
    } catch (err) {
      console.error('Failed to release lock:', err);
    }
  };

  const checkLock = async () => {
    const id = resolveId();
    if (!id) return;
    const gen = ++generation;
    try {
      const response = (await $civicApi(lockUrl(id), {
        ...QUIET,
      })) as ApiResponse<RecordLockResponse>;
      if (!response?.success || !response?.data) return;
      if (gen !== generation) return;
      const next = toLockInfo(response.data);
      apply(next);
      if (!next.heldByMe) serverMayHoldMine = false;
      // Someone else's lock is gone: take it.
      if (started && !next.locked) await acquireLock();
    } catch (err) {
      console.error('Failed to check lock:', err);
    }
  };

  /** Renew the lock. Only ever for a lock this user holds. */
  const refreshLock = async () => {
    if (!resolveId() || !lockInfo.value.heldByMe) return;
    await trackPost(postLock(false));
  };

  const tick = async () => {
    if (lockInfo.value.heldByMe) await refreshLock();
    else if (lockInfo.value.locked) await checkLock();
    else await acquireLock();
  };

  /** Take the lock now and keep it (or keep trying for it) until stop(). */
  const start = async (): Promise<boolean> => {
    if (started) return lockInfo.value.heldByMe;
    started = true;
    if (!timer) {
      timer = setInterval(() => {
        void tick();
      }, pollIntervalMs);
    }
    return acquireLock();
  };

  /** Stop renewing and polling. Does not release: call releaseLock(). */
  const stop = () => {
    started = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    lockInfo,
    lockedByOther,
    isAcquiring,
    error,
    acquireLock,
    releaseLock,
    checkLock,
    refreshLock,
    start,
    stop,
  };
}
