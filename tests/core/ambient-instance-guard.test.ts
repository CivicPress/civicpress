import { describe, it, expect } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getInstanceContext, CentralConfigManager } from '@civicpress/core';
import { getInstanceContext as getSrcInstanceContext } from '../../core/src/config/instance-context.js';

// tests/fixtures/ambient-instance-guard.ts: a test that boots core without an
// instance of its own must not end up in the repository's own instance.
describe('the ambient instance during tests', () => {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..'
  );
  const tmp = fsRealTmp();

  function fsRealTmp(): string {
    return path.resolve(os.tmpdir());
  }

  it('is a throwaway directory, not the repository (built core)', () => {
    const context = getInstanceContext();
    expect(context.root).not.toBe(repoRoot);
    expect(context.systemDataDir.startsWith(tmp)).toBe(true);
    expect(CentralConfigManager.getSystemDataDir().startsWith(tmp)).toBe(true);
  });

  it('is a throwaway directory, not the repository (core source)', () => {
    const context = getSrcInstanceContext();
    expect(context.root).not.toBe(repoRoot);
    expect(context.systemDataDir.startsWith(tmp)).toBe(true);
  });
});
