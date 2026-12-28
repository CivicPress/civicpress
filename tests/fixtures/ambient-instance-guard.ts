/**
 * Keep tests out of the developer's own instance.
 *
 * A test that boots core without `createTestInstance` / `setInstanceContext`
 * inherits the ambient instance context, which is found by walking up from
 * the working directory — the repository itself. Its audit and notification
 * writes then land in the repository's `.system-data` (eleven core test files
 * did this on 2026-12-12: `activity.log` and `notification-audit.jsonl` grew
 * on every run).
 *
 * Before each test, if the ambient context is the repository, it is replaced
 * by an empty throwaway instance. A test that set its own context is left
 * alone. Both copies of core are covered, because tests import `core/src`
 * and `core/dist` (the `@civicpress/core` alias) side by side and each has
 * its own cached context.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach } from 'vitest';
import * as distCore from '@civicpress/core';
import * as srcContext from '../../core/src/config/instance-context.js';
import { CentralConfigManager as SrcConfig } from '../../core/src/config/central-config.js';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);

let throwaway: string | null = null;
const throwawayRoot = (): string => {
  if (!throwaway) {
    throwaway = fs.mkdtempSync(path.join(os.tmpdir(), 'civic-ambient-'));
  }
  return throwaway;
};

interface CoreCopy {
  getInstanceContext: () => { root: string };
  setInstanceContext: (context: never) => unknown;
  resolveInstanceContext: (options: { root: string }) => unknown;
  reset: () => void;
}

const copies: CoreCopy[] = [
  {
    getInstanceContext: distCore.getInstanceContext,
    setInstanceContext: distCore.setInstanceContext as never,
    resolveInstanceContext: distCore.resolveInstanceContext,
    reset: () => distCore.CentralConfigManager.reset(),
  },
  {
    getInstanceContext: srcContext.getInstanceContext,
    setInstanceContext: srcContext.setInstanceContext as never,
    resolveInstanceContext: srcContext.resolveInstanceContext,
    reset: () => SrcConfig.reset(),
  },
];

/** True when `dir` is the repository or inside it (but not a temp copy). */
const isRepository = (dir: string): boolean => path.resolve(dir) === repoRoot;

beforeEach(() => {
  for (const core of copies) {
    let root: string;
    try {
      root = core.getInstanceContext().root;
    } catch {
      continue; // a test that deliberately has an unresolvable context
    }
    if (!isRepository(root)) continue;
    core.reset();
    core.setInstanceContext(
      core.resolveInstanceContext({ root: throwawayRoot() }) as never
    );
  }
});

afterAll(() => {
  if (throwaway) {
    fs.rmSync(throwaway, { recursive: true, force: true });
    throwaway = null;
  }
});
