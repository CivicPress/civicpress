/**
 * Resilience P0-A (G06): `civic serve` exited when its API child exited, so a
 * crash left the platform down. The supervisor restarts the child with capped
 * backoff. These tests use REAL child processes (a tiny idle Node script) and
 * kill them the way a crash would.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import {
  superviseChild,
  formatDelay,
  type ChildSupervisor,
} from '../child-supervisor.js';

const idleChild = (): ChildProcess =>
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let active: ChildSupervisor | null = null;
afterEach(async () => {
  // Never leave a child running.
  if (active?.child) {
    const c = active.child;
    active.stop('SIGKILL');
    await new Promise((r) =>
      c.exitCode !== null ? r(null) : c.once('exit', r)
    );
  }
  active = null;
});

describe('superviseChild', () => {
  it('restarts the child after it is killed (crash)', async () => {
    const pids: number[] = [];
    const logs: string[] = [];
    let finished: number | null = null;
    active = superviseChild({
      spawnChild: () => {
        const c = idleChild();
        pids.push(c.pid!);
        return c;
      },
      onFinish: (code) => (finished = code),
      log: (m) => logs.push(m),
      initialBackoffMs: 20,
    });

    await waitFor(() => active!.child?.pid !== undefined);
    process.kill(pids[0], 'SIGKILL');

    await waitFor(() => active!.starts === 2);
    expect(pids[1]).toBeDefined();
    expect(pids[1]).not.toBe(pids[0]);
    expect(finished).toBeNull();
    expect(logs.join('\n')).toMatch(
      /exited unexpectedly \(signal SIGKILL\); restarting/
    );
  });

  it('backs off exponentially up to the cap on a crash loop', async () => {
    const logs: string[] = [];
    active = superviseChild({
      // exits immediately with code 3, every time
      spawnChild: () =>
        spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: 'ignore' }),
      onFinish: () => {},
      log: (m) => logs.push(m),
      initialBackoffMs: 10,
      maxBackoffMs: 40,
    });
    await waitFor(() => active!.starts >= 5, 10_000);
    active.stop();
    const delays = logs
      .map((l) => /restarting in (\d+)ms/.exec(l)?.[1])
      .filter((d): d is string => d !== undefined)
      .map(Number);
    // Doubles from the initial delay, then holds at the cap.
    expect(delays.slice(0, 4)).toEqual([10, 20, 40, 40]);
    expect(logs[0]).toContain('code 3');
  });

  it('stop() forwards the signal and never restarts', async () => {
    let finished: number | null = null;
    active = superviseChild({
      spawnChild: idleChild,
      onFinish: (code) => (finished = code),
      initialBackoffMs: 10,
    });
    await waitFor(() => active!.child?.pid !== undefined);
    active.stop('SIGTERM');
    await waitFor(() => finished !== null);
    await new Promise((r) => setTimeout(r, 50));
    expect(active.starts).toBe(1);
  });

  it('stop() during the backoff wait starts no new child and finishes', async () => {
    let finished: number | null = null;
    active = superviseChild({
      spawnChild: () =>
        spawn(process.execPath, ['-e', 'process.exit(2)'], { stdio: 'ignore' }),
      onFinish: (code) => (finished = code),
      initialBackoffMs: 5_000, // the restart would come long after the stop
    });
    // Wait for the first child to exit; the supervisor is now in its backoff.
    await waitFor(() => active!.child === null);
    active.stop();
    expect(finished).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(active.starts).toBe(1);
  });

  it('resets the backoff once a child stayed up for stableAfterMs', async () => {
    const logs: string[] = [];
    let n = 0;
    active = superviseChild({
      // 1st and 2nd children crash at once; the 3rd runs 150 ms, then crashes.
      spawnChild: () => {
        n += 1;
        const body =
          n === 3
            ? 'setTimeout(() => process.exit(4), 150)'
            : 'process.exit(4)';
        return spawn(process.execPath, ['-e', body], { stdio: 'ignore' });
      },
      onFinish: () => {},
      log: (m) => logs.push(m),
      initialBackoffMs: 10,
      maxBackoffMs: 1_000,
      stableAfterMs: 100,
    });
    await waitFor(() => active!.starts >= 4, 10_000);
    active.stop();
    const delays = logs
      .map((l) => /restarting in (\d+)ms/.exec(l)?.[1])
      .filter((d): d is string => d !== undefined)
      .map(Number);
    // 10, 20 for the quick crashes; back to 10 after the stable run.
    expect(delays.slice(0, 3)).toEqual([10, 20, 10]);
  });

  it('with restart disabled, finishes with the child exit code (old behaviour)', async () => {
    let finished: number | null = null;
    active = superviseChild({
      spawnChild: () =>
        spawn(process.execPath, ['-e', 'process.exit(7)'], { stdio: 'ignore' }),
      onFinish: (code) => (finished = code),
      restart: false,
    });
    await waitFor(() => finished !== null);
    expect(finished).toBe(7);
    expect(active.starts).toBe(1);
  });
});

describe('formatDelay', () => {
  it('prints whole milliseconds below a second and seconds above', () => {
    expect(formatDelay(250)).toBe('250ms');
    expect(formatDelay(1000)).toBe('1s');
    expect(formatDelay(1500)).toBe('1.5s');
    expect(formatDelay(30_000)).toBe('30s');
  });
});
