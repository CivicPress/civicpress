/**
 * Resilience P0-A (G06): one floating promise used to kill the whole server,
 * because nothing handled `unhandledRejection` and Node's default is to throw.
 *
 * The child-process tests run a real Node under `--unhandled-rejections=throw`
 * (the strictest mode, and Node's default) and assert the process survives a
 * rejection but exits 1 on an uncaught exception, logging the error text in
 * both cases. process-safety.ts has no imports and only erasable TypeScript,
 * so Node's own type stripping can load it without a build step.
 */
import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installProcessSafetyNet } from '../process-safety.js';

const moduleUrl = pathToFileURL(
  path.resolve(__dirname, '..', 'process-safety.ts')
).href;

function runChild(body: string) {
  const script = `
    const { installProcessSafetyNet } = await import(${JSON.stringify(moduleUrl)});
    const logger = { error: (m, d) => console.error(m, d.error.name, d.error.message, d.error.code) };
    installProcessSafetyNet({ logger, shutdownTimeoutMs: 500 });
    ${body}
  `;
  return spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      '--unhandled-rejections=throw',
      '--input-type=module',
      '-e',
      script,
    ],
    { encoding: 'utf8', timeout: 20_000 }
  );
}

describe('process safety net (real process, --unhandled-rejections=throw)', () => {
  it('survives an unhandled rejection and logs its error text', () => {
    const r = runChild(`
      // The PP-04 shape: a disconnect bookkeeping insert that fails.
      Promise.reject(Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }));
      setTimeout(() => { console.log('still-serving'); process.exit(0); }, 100);
    `);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('still-serving');
    expect(r.stderr).toContain('Unhandled promise rejection');
    expect(r.stderr).toContain('database or disk is full');
    expect(r.stderr).toContain('SQLITE_FULL');
  });

  it('exits 1 on an uncaught exception (so the supervisor restarts it), after logging', () => {
    const r = runChild(`
      setTimeout(() => { throw new Error('state is corrupt'); }, 10);
      setTimeout(() => { console.log('should-not-print'); }, 2000);
    `);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('should-not-print');
    expect(r.stderr).toContain('Uncaught exception');
    expect(r.stderr).toContain('state is corrupt');
  });

  it('without the safety net the same rejection kills the process (control)', () => {
    const r = spawnSync(
      process.execPath,
      [
        '--unhandled-rejections=throw',
        '-e',
        `Promise.reject(new Error('boom')); setTimeout(() => console.log('alive'), 100);`,
      ],
      { encoding: 'utf8', timeout: 20_000 }
    );
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('alive');
  });
});

describe('installProcessSafetyNet (in-process)', () => {
  it('runs a bounded graceful shutdown before exiting on an uncaught exception', async () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const exit = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const logger = { error: vi.fn() };
    const net = installProcessSafetyNet({ logger, shutdown, exit, proc });

    proc.emit('uncaughtException', new Error('x'));
    proc.emit('uncaughtException', new Error('y')); // re-entry: no 2nd shutdown
    await new Promise((r) => setTimeout(r, 0));

    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    net.uninstall();
  });

  it('exits even when graceful shutdown hangs', async () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const exit = vi.fn();
    installProcessSafetyNet({
      logger: { error: vi.fn() },
      shutdown: () => new Promise(() => {}),
      shutdownTimeoutMs: 20,
      exit,
      proc,
    });
    proc.emit('uncaughtException', new Error('x'));
    await new Promise((r) => setTimeout(r, 60));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('counts rejections and survives a throwing logger', () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const net = installProcessSafetyNet({
      logger: {
        error: () => {
          throw new Error('logger broken');
        },
      },
      proc,
      exit: vi.fn(),
    });
    expect(() => proc.emit('unhandledRejection', 'plain string')).not.toThrow();
    expect(net.unhandledRejections).toBe(1);
  });
});
