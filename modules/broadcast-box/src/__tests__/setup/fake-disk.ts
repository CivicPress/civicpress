/**
 * Every test in this module sees a healthy disk (1 TiB, half used) unless it
 * injects its own statfs: the result must not depend on how full the disk
 * of the machine running the tests is. A test about the real probe calls
 * setDefaultStatfsForTests(null).
 */
import { beforeEach } from 'vitest';
import { setDefaultStatfsForTests } from '../../utils/disk-admission.js';

const BSIZE = 4096;
const BLOCKS = 2 ** 40 / BSIZE;
const USED_PERCENT = Number(process.env.BB_TEST_FAKE_DISK_USED_PERCENT ?? 50);

const healthyDisk = async () => ({
  bsize: BSIZE,
  blocks: BLOCKS,
  bavail: Math.floor(BLOCKS * (1 - USED_PERCENT / 100)),
});

beforeEach(() => {
  setDefaultStatfsForTests(healthyDisk);
});
