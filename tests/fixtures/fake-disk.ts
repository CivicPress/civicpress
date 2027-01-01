/**
 * Every test sees a healthy disk (1 TiB, half used) in the Broadcast Box
 * module's disk admission, unless it injects its own statfs: an upload or a
 * media job must not be refused because the machine running the tests is
 * nearly full (a developer's 97 % full disk failed upload-e2e,
 * device-to-worker-e2e and the ENOSPC health test with "Disk 96.7% full").
 *
 * The module's BUILT disk-admission file: the API loads the module from
 * dist, and that one file instance is what its upload processor and media
 * jobs read. When the module is not built (or built before this hook) the
 * fixture installs nothing and prints one warning per test worker.
 */
import { beforeEach } from 'vitest';

const BSIZE = 4096;
const BLOCKS = 2 ** 40 / BSIZE;
const USED_PERCENT = Number(process.env.BB_TEST_FAKE_DISK_USED_PERCENT ?? 50);

const healthyDisk = async () => ({
  bsize: BSIZE,
  blocks: BLOCKS,
  bavail: Math.floor(BLOCKS * (1 - USED_PERCENT / 100)),
});

let install: ((statfs: typeof healthyDisk | null) => void) | null = null;
try {
  const mod =
    (await import('../../modules/broadcast-box/dist/utils/disk-admission.js')) as {
      setDefaultStatfsForTests?: typeof install;
    };
  install = mod.setDefaultStatfsForTests ?? null;
} catch {
  install = null;
}
if (!install) {
  // Say so: without it, a nearly full disk on this machine brings back the
  // "Disk … full" refusals, with nothing pointing here (Mac check).
  console.warn(
    '[fake-disk] not installed: modules/broadcast-box/dist is missing or ' +
      'older than setDefaultStatfsForTests. Build the module ' +
      '(pnpm -C modules/broadcast-box run build), or uploads and media jobs ' +
      'may be refused on a nearly full disk.'
  );
}

beforeEach(() => {
  install?.(healthyDisk);
});
