import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { watchParent } from '../process-safety.js';

const logger = { error: vi.fn(), warn: vi.fn() };

afterEach(() => {
  vi.useRealTimers();
});

describe('watchParent (orphaned API child under civic serve)', () => {
  it('does nothing while the parent is alive and still our parent', () => {
    vi.useFakeTimers();
    const onParentGone = vi.fn();
    const proc = { ppid: 4242, pid: 1 } as unknown as NodeJS.Process;
    const w = watchParent({
      parentPid: 4242,
      logger,
      onParentGone,
      isAlive: () => true,
      proc,
    });
    vi.advanceTimersByTime(10_000);
    expect(onParentGone).not.toHaveBeenCalled();
    w.stop();
  });

  it('fires once when the parent dies', () => {
    vi.useFakeTimers();
    const onParentGone = vi.fn();
    let alive = true;
    const proc = { ppid: 4242, pid: 1 } as unknown as NodeJS.Process;
    watchParent({
      parentPid: 4242,
      logger,
      onParentGone,
      isAlive: () => alive,
      proc,
    });
    vi.advanceTimersByTime(4_000);
    alive = false;
    vi.advanceTimersByTime(10_000);
    expect(onParentGone).toHaveBeenCalledTimes(1);
  });

  it('fires when re-parented even if the old pid was reused', () => {
    vi.useFakeTimers();
    const onParentGone = vi.fn();
    const proc = { ppid: 4242, pid: 1 } as unknown as NodeJS.Process;
    watchParent({
      parentPid: 4242,
      logger,
      onParentGone,
      isAlive: () => true,
      proc,
    });
    (proc as any).ppid = 1;
    vi.advanceTimersByTime(2_000);
    expect(onParentGone).toHaveBeenCalledTimes(1);
  });

  it('a real child exits when its supervisor is SIGKILLed', async () => {
    // supervisor.js spawns child.js (which runs watchParent with a SIGTERM
    // handler that exits) and prints the child pid; we SIGKILL the
    // supervisor and expect the child to be gone within a few seconds.
    const dir = mkdtempSync(join(tmpdir(), 'cp-parent-watch-'));
    const mod = join(__dirname, '..', 'process-safety.ts');
    writeFileSync(
      join(dir, 'child.mjs'),
      `const { watchParent } = await import(${JSON.stringify('file://' + mod)});
process.on('SIGTERM', () => process.exit(0));
watchParent({ parentPid: Number(process.env.PARENT), logger: { error() {}, warn() {} }, intervalMs: 200 });
setInterval(() => {}, 1000);
`
    );
    writeFileSync(
      join(dir, 'supervisor.mjs'),
      `import { spawn } from 'child_process';
const c = spawn(process.execPath, ['--import', 'tsx', ${JSON.stringify(
        join(dir, 'child.mjs')
      )}], { stdio: 'ignore', env: { ...process.env, PARENT: String(process.pid) } });
console.log(c.pid);
setInterval(() => {}, 1000);
`
    );
    const sup = spawn(process.execPath, [join(dir, 'supervisor.mjs')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      cwd: join(__dirname, '..', '..'),
    });
    try {
      const childPid = await new Promise<number>((resolve, reject) => {
        sup.stdout!.once('data', (b) => resolve(Number(String(b).trim())));
        setTimeout(() => reject(new Error('no child pid')), 10_000);
      });
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      // Let the child load and arm its watch.
      await new Promise((r) => setTimeout(r, 3_000));
      expect(alive(childPid)).toBe(true);
      sup.kill('SIGKILL');
      const deadline = Date.now() + 8_000;
      while (alive(childPid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const survived = alive(childPid);
      if (survived) process.kill(childPid, 'SIGKILL');
      expect(survived).toBe(false);
    } finally {
      try {
        sup.kill('SIGKILL');
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
