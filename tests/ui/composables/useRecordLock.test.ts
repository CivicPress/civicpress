import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useRecordLock } from '~/composables/useRecordLock';

// useRecordLock imports useNuxtApp from '#app', which the config aliases to the
// nuxt-imports shim — the shim delegates to global.useNuxtApp, so overriding it
// here controls $civicApi. setup.ts's auth user is { id: 1, username: 'test-user' }.
const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

const URL = '/api/v1/records/r1/lock';

/** The object $civicApi throws for a 409 (plugins/01-civicApi.ts). */
const lockedBy = (holder: string, name?: string) => ({
  status: 409,
  statusText: 'Conflict',
  message: `Record is locked by ${holder}`,
  errorCode: 'RECORD_LOCKED',
  data: {
    success: false,
    error: {
      code: 'RECORD_LOCKED',
      message: `Record is locked by ${holder}`,
      details: { lockedBy: holder, lockedByName: name, expiresAt: 'e' },
    },
  },
});

type Handler = (url: string, opts: any) => unknown;
function server(h: { post?: Handler; get?: Handler; del?: Handler }) {
  civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
    const m = opts.method ?? 'GET';
    const fn = m === 'POST' ? h.post : m === 'DELETE' ? h.del : h.get;
    if (!fn) return { success: true, data: { locked: false } };
    return fn(url, opts);
  });
}
const calls = (method: string) =>
  civicApiMock.mock.calls.filter(
    ([, o]) => ((o as any)?.method ?? 'GET') === method
  );

beforeEach(() => {
  civicApiMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useRecordLock', () => {
  it('acquiring takes the lock as mine, quietly (no generic error toast)', async () => {
    server({
      post: () => ({
        success: true,
        data: {
          locked: true,
          heldByMe: true,
          lockedBy: '1',
          lockedByName: 'test-user',
        },
      }),
    });
    const onLockAcquired = vi.fn();
    const lock = useRecordLock({ recordId: 'r1', onLockAcquired });

    expect(await lock.acquireLock()).toBe(true);
    expect(civicApiMock).toHaveBeenCalledWith(URL, {
      method: 'POST',
      suppressErrorToast: true,
    });
    expect(lock.lockInfo.value).toMatchObject({ locked: true, heldByMe: true });
    expect(lock.lockedByOther.value).toBe(false);
    expect(onLockAcquired).toHaveBeenCalled();
    expect(lock.isAcquiring.value).toBe(false);
  });

  it('a 409 (as the api plugin throws it) records who holds the lock', async () => {
    server({ post: () => Promise.reject(lockedBy('2', 'clerk')) });
    const onLockError = vi.fn();
    const lock = useRecordLock({ recordId: 'r1', onLockError });

    expect(await lock.acquireLock()).toBe(false);
    expect(lock.lockInfo.value).toMatchObject({
      locked: true,
      lockedBy: '2',
      lockedByName: 'clerk',
      expiresAt: 'e',
      heldByMe: false,
    });
    expect(lock.lockedByOther.value).toBe(true);
    expect(onLockError).toHaveBeenCalledWith(expect.any(Error));
    expect(onLockError.mock.calls[0][0].message).toBe(
      'Record is locked by clerk'
    );
  });

  it('my own lock keyed by user id is mine, even without heldByMe', async () => {
    server({
      get: () => ({ success: true, data: { locked: true, lockedBy: '1' } }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    await lock.checkLock();
    expect(lock.lockInfo.value.heldByMe).toBe(true);
    expect(lock.lockedByOther.value).toBe(false);
  });

  it('my own lock keyed by username is mine, too', async () => {
    server({
      get: () => ({
        success: true,
        data: { locked: true, lockedBy: 'test-user' },
      }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    await lock.checkLock();
    expect(lock.lockInfo.value.heldByMe).toBe(true);
    expect(lock.lockedByOther.value).toBe(false);
  });

  it("the server's heldByMe wins over the local guess", async () => {
    server({
      get: () => ({
        success: true,
        data: { locked: true, lockedBy: '1', heldByMe: false },
      }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    await lock.checkLock();
    expect(lock.lockedByOther.value).toBe(true);
  });

  it("someone else's lock is not refreshed (no POST into a 409)", async () => {
    server({
      get: () => ({ success: true, data: { locked: true, lockedBy: '2' } }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    await lock.checkLock();
    expect(lock.lockedByOther.value).toBe(true);

    await lock.refreshLock();
    expect(calls('POST')).toHaveLength(0);
  });

  it('refreshLock renews a lock I hold', async () => {
    server({
      post: () => ({ success: true, data: { locked: true, heldByMe: true } }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    await lock.refreshLock();
    expect(calls('POST')).toHaveLength(0); // not held yet

    await lock.acquireLock();
    await lock.refreshLock();
    expect(calls('POST')).toHaveLength(2);
  });

  it('fires onLockLost when an id-keyed lock I held disappears', async () => {
    server({
      get: () => ({ success: true, data: { locked: false, lockedBy: null } }),
    });
    const onLockLost = vi.fn();
    const lock = useRecordLock({ recordId: 'r1', onLockLost });
    lock.lockInfo.value = {
      locked: true,
      lockedBy: '1',
      lockedByName: null,
      lockedAt: 't',
      expiresAt: 'e',
      heldByMe: true,
    };

    await lock.checkLock();

    expect(lock.lockInfo.value.locked).toBe(false);
    expect(onLockLost).toHaveBeenCalled();
  });

  it('fires onLockLost when a renewal finds someone else took it', async () => {
    let first = true;
    server({
      post: () => {
        if (first) {
          first = false;
          return { success: true, data: { locked: true, heldByMe: true } };
        }
        return Promise.reject(lockedBy('2'));
      },
    });
    const onLockLost = vi.fn();
    const lock = useRecordLock({ recordId: 'r1', onLockLost });
    await lock.acquireLock();
    await lock.refreshLock();
    expect(onLockLost).toHaveBeenCalledTimes(1);
    expect(lock.lockedByOther.value).toBe(true);
  });

  it('releases a lock I hold, and only one I hold', async () => {
    server({
      post: () => ({ success: true, data: { locked: true, heldByMe: true } }),
      del: () => ({ success: true, data: { locked: false } }),
    });
    const notMine = useRecordLock({ recordId: 'r1' });
    await notMine.releaseLock();
    expect(calls('DELETE')).toHaveLength(0);

    const lock = useRecordLock({ recordId: 'r1' });
    await lock.acquireLock();
    await lock.releaseLock();
    expect(civicApiMock).toHaveBeenCalledWith(URL, {
      method: 'DELETE',
      suppressErrorToast: true,
    });
    expect(lock.lockInfo.value.locked).toBe(false);
    expect(lock.lockInfo.value.heldByMe).toBe(false);
  });

  it('release waits for an acquire still in flight', async () => {
    let resolvePost!: (v: unknown) => void;
    server({
      post: () => new Promise((r) => (resolvePost = r)),
      del: () => ({ success: true, data: { locked: false } }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    void lock.start();
    lock.stop();
    const released = lock.releaseLock();
    resolvePost({ success: true, data: { locked: true, heldByMe: true } });
    await released;
    expect(calls('DELETE')).toHaveLength(1);
  });

  it('release waits for a renewal still in flight before the DELETE', async () => {
    // A renewal the server handles after the DELETE would re-create the lock
    // (30 min) for a tab that has left the editor.
    const order: string[] = [];
    let resolveRenewal: ((v: unknown) => void) | null = null;
    let posts = 0;
    server({
      post: () => {
        posts += 1;
        const answer = {
          success: true,
          data: { locked: true, heldByMe: true },
        };
        if (posts === 1) return answer;
        return new Promise((r) => {
          resolveRenewal = (v) => {
            order.push('renewal');
            r(v);
          };
        });
      },
      del: () => {
        order.push('delete');
        return { success: true, data: { locked: false } };
      },
    });
    const lock = useRecordLock({ recordId: 'r1' });
    await lock.acquireLock();
    const renewing = lock.refreshLock();
    const released = lock.releaseLock();
    await Promise.resolve();
    expect(calls('DELETE')).toHaveLength(0);
    resolveRenewal!({ success: true, data: { locked: true, heldByMe: true } });
    await renewing;
    await released;
    expect(order).toEqual(['renewal', 'delete']);
  });

  it('reads the record id lazily from a getter', async () => {
    let id = '';
    server({
      post: () => ({ success: true, data: { locked: true, heldByMe: true } }),
    });
    const lock = useRecordLock({ recordId: () => id });
    expect(await lock.acquireLock()).toBe(false);
    expect(civicApiMock).not.toHaveBeenCalled();
    id = 'r1';
    expect(await lock.acquireLock()).toBe(true);
    expect(civicApiMock).toHaveBeenCalledWith(URL, expect.anything());
  });

  it('start() after an await, outside any component: renews my lock until stop()', async () => {
    vi.useFakeTimers();
    server({
      post: () => ({ success: true, data: { locked: true, heldByMe: true } }),
    });
    const lock = useRecordLock({ recordId: 'r1', pollIntervalMs: 1000 });
    await Promise.resolve(); // no component instance, as in RecordForm's onMounted

    await lock.start();
    expect(calls('POST')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls('POST')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls('POST')).toHaveLength(3);

    lock.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls('POST')).toHaveLength(3);
  });

  it('while someone else holds it: polls, then takes it once it is free', async () => {
    vi.useFakeTimers();
    let holder: string | null = '2';
    server({
      post: () =>
        holder && holder !== '1'
          ? Promise.reject(lockedBy(holder))
          : ((holder = '1'),
            {
              success: true,
              data: { locked: true, heldByMe: true, lockedBy: '1' },
            }),
      get: () => ({
        success: true,
        data: holder ? { locked: true, lockedBy: holder } : { locked: false },
      }),
    });
    const onLockAcquired = vi.fn();
    const lock = useRecordLock({
      recordId: 'r1',
      pollIntervalMs: 1000,
      onLockAcquired,
    });

    expect(await lock.start()).toBe(false);
    expect(lock.lockedByOther.value).toBe(true);

    // Still held: the poll looks (GET) and does not POST into the 409.
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls('GET')).toHaveLength(1);
    expect(calls('POST')).toHaveLength(1);
    expect(lock.lockedByOther.value).toBe(true);

    // The other user lets go: the next poll takes it.
    holder = null;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls('POST')).toHaveLength(2);
    expect(lock.lockInfo.value.heldByMe).toBe(true);
    expect(lock.lockedByOther.value).toBe(false);
    expect(onLockAcquired).toHaveBeenCalledTimes(1);
    lock.stop();
  });

  it('a slow status answer does not overwrite a later acquire', async () => {
    let resolveGet!: (v: unknown) => void;
    server({
      get: () => new Promise((r) => (resolveGet = r)),
      post: () => ({ success: true, data: { locked: true, heldByMe: true } }),
    });
    const lock = useRecordLock({ recordId: 'r1' });
    const check = lock.checkLock();
    await lock.acquireLock();
    resolveGet({ success: true, data: { locked: true, lockedBy: '2' } });
    await check;
    expect(lock.lockInfo.value.heldByMe).toBe(true);
    expect(lock.lockedByOther.value).toBe(false);
  });
});
