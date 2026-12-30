/**
 * One per-session write lock for the whole process (resilience P0 review).
 *
 * `BroadcastSessionModel.update` replaces `metadata` as one JSON value, so
 * every metadata writer is a read-modify-write. RecordingStatusService (device
 * outbox reports, capture alerts, the unconfirmed sweep) and SessionController
 * (stop re-sends, adoption, the stuck-stopping marker, abandon) both write the
 * same row; with separate locks a stop re-send could write back metadata read
 * before a `confirmed` report and silently drop `deviceRecording`.
 *
 * Every such writer re-reads the row INSIDE `withSessionLock` and writes from
 * that copy. Keep the critical sections to DB reads and writes: nothing in a
 * section may take the lock for the same session again (it would wait on
 * itself).
 */
const locks = new Map<string, Promise<unknown>>();

export async function withSessionLock<T>(
  sessionId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prior = locks.get(sessionId) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  const settled = run.catch(() => undefined);
  locks.set(sessionId, settled);
  try {
    return await run;
  } finally {
    if (locks.get(sessionId) === settled) locks.delete(sessionId);
  }
}

/** Sessions with a queued or running section (tests). */
export function sessionLocksHeld(): number {
  return locks.size;
}
