/**
 * P0-E unclean-boot detection: a marker written at start and removed on a
 * graceful shutdown; one left behind means the last process died. Also a real
 * child process that is SIGKILLed while its marker is armed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as path from 'node:path';
import {
  armRunMarker,
  clearRunMarker,
  reportUncleanBoot,
  UNCLEAN_BOOT_KEY,
} from '../run-marker.js';

describe('run marker', () => {
  let dir: string;
  let marker: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'api-run-marker-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    marker = join(dir, 'run', 'api.marker');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('first boot: nothing to report; the marker is written', async () => {
    expect(await armRunMarker(marker, { pid: 100 })).toEqual({ unclean: null });
    expect(JSON.parse(readFileSync(marker, 'utf8')).pid).toBe(100);
  });

  it('clean shutdown then boot: nothing to report', async () => {
    await armRunMarker(marker, { pid: 100 });
    clearRunMarker(marker);
    expect(existsSync(marker)).toBe(false);
    expect((await armRunMarker(marker, { pid: 101 })).unclean).toBeNull();
    clearRunMarker(marker);
    clearRunMarker(marker); // idempotent
  });

  it('a marker left behind by a dead process is an unclean boot', async () => {
    await armRunMarker(marker, {
      pid: 100,
      now: new Date('2026-12-30T08:00:00Z'),
    });
    const { unclean } = await armRunMarker(marker, {
      pid: 101,
      isAlive: () => false,
    });
    expect(unclean).toEqual({
      pid: 100,
      startedAt: '2026-12-30T08:00:00.000Z',
    });
  });

  it('a marker of a process that is still alive (a second API) is not', async () => {
    await armRunMarker(marker, { pid: 100 });
    expect(
      (await armRunMarker(marker, { pid: 101, isAlive: () => true })).unclean
    ).toBeNull();
  });

  it('a corrupt marker still counts as unclean', async () => {
    await armRunMarker(marker, { pid: 1 });
    writeFileSync(marker, '{not json');
    expect((await armRunMarker(marker, { pid: 2 })).unclean).toEqual({
      pid: 0,
      startedAt: '',
    });
  });

  it('an unwritable marker location never throws', async () => {
    writeFileSync(join(dir, 'run'), 'a file where the dir should be');
    await expect(armRunMarker(marker)).resolves.toEqual({ unclean: null });
  });

  it('reports under bb:unclean-boot as a warning; never throws', async () => {
    const systemError = vi.fn(async () => 3);
    expect(
      await reportUncleanBoot({ systemError }, { pid: 5, startedAt: 'x' })
    ).toBe(3);
    expect(systemError.mock.calls[0][0]).toMatchObject({
      dedupeKey: UNCLEAN_BOOT_KEY,
      severity: 'warning',
    });
    expect(UNCLEAN_BOOT_KEY).toBe('bb:unclean-boot');
    expect(await reportUncleanBoot(null, { pid: 5, startedAt: '' })).toBeNull();
    expect(
      await reportUncleanBoot(
        {
          systemError: async () => {
            throw new Error('SQLITE_FULL');
          },
        },
        { pid: 5, startedAt: '' }
      )
    ).toBeNull();
  });

  it('fault: a real process SIGKILLed while running leaves the marker; the next boot sees it', async () => {
    const moduleUrl = pathToFileURL(
      path.resolve(__dirname, '..', 'run-marker.ts')
    ).href;
    const script = `
      const { armRunMarker } = await import(${JSON.stringify(moduleUrl)});
      await armRunMarker(${JSON.stringify(marker)});
      process.stdout.write('armed\\n');
      setInterval(() => {}, 1000);
    `;
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--no-warnings',
        '--input-type=module',
        '-e',
        script,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('child never armed')),
        15_000
      );
      child.stdout.on('data', (d) => {
        if (String(d).includes('armed')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => reject(new Error(`child exited ${code}`)));
    });
    const childPid = child.pid!;
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));

    const { unclean } = await armRunMarker(marker);
    expect(unclean?.pid).toBe(childPid);
  });
});
