/**
 * `civic doctor` — does the instance's workflow have a way into a public
 * status? Every write into one is gated (S2, 2026-12-29), so a workflows.yml
 * without such an edge (the file shipped before 2026-09-30) leaves nothing
 * publishable. These tests write real files into a tmpdir instance.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import yaml from 'js-yaml';
import { collectWorkflowStatus, workflowChecks } from '../workflow-status.js';

const SHIPPED = readFileSync(
  path.resolve(__dirname, '../../../../core/src/defaults/workflows.yml'),
  'utf8'
);
const LEGACY = readFileSync(
  path.resolve(
    __dirname,
    '../../../../tests/fixtures/legacy-workflows-2026-09.yml'
  ),
  'utf8'
);
const PUBLIC = ['published', 'archived', 'expired'];

let dataDir: string;
const writeWorkflow = (yml: string) => {
  mkdirSync(path.join(dataDir, '.civic'), { recursive: true });
  writeFileSync(path.join(dataDir, '.civic', 'workflows.yml'), yml);
};

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'civic-workflow-'));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('collectWorkflowStatus / workflowChecks', () => {
  it('warns on the legacy file and names the edges to add', async () => {
    writeWorkflow(LEGACY);
    const status = await collectWorkflowStatus(dataDir, PUBLIC);
    expect(status.hasFile).toBe(true);
    expect(status.missingPublic).toHaveLength(1);
    const [check] = workflowChecks(status);
    expect(check.label).toBe('Publishing workflow');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain("'published'");
    expect(check.hint).toContain('approved -> published');
    expect(check.hint).toContain('civic config:reset workflows');
  });

  it('is ok on the shipped file, noting expired is set by no transition', async () => {
    writeWorkflow(SHIPPED);
    const checks = workflowChecks(await collectWorkflowStatus(dataDir, PUBLIC));
    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('ok');
    expect(checks[0].detail).toContain("'expired'");
  });

  it('is ok with no workflows.yml (the built-in default publishes)', async () => {
    const status = await collectWorkflowStatus(dataDir, PUBLIC);
    expect(status.hasFile).toBe(false);
    expect(workflowChecks(status)[0].status).toBe('ok');
  });

  it('honours a custom public status', async () => {
    // A municipality whose public status is `in_force`, reached by approval.
    writeWorkflow(
      yaml.dump({
        statuses: ['draft', 'approved', 'in_force', 'archived'],
        transitions: { draft: ['approved'], approved: ['in_force'] },
        roles: {
          clerk: { can_transition: { draft: ['approved'] } },
        },
      })
    );
    const ok = await collectWorkflowStatus(dataDir, ['in_force', 'archived']);
    expect(workflowChecks(ok)[0].status).toBe('ok');
    const missing = await collectWorkflowStatus(dataDir, [
      'gazetted',
      'archived',
    ]);
    expect(workflowChecks(missing)[0].status).toBe('warn');
    expect(workflowChecks(missing)[0].detail).toContain("'gazetted'");
  });

  it('reports a role grant whose edge the graph lacks', async () => {
    const config = yaml.load(LEGACY) as {
      roles: Record<string, { can_transition: Record<string, unknown> }>;
    };
    config.roles.clerk.can_transition.draft = ['proposed', 'published'];
    writeWorkflow(yaml.dump(config));
    const checks = workflowChecks(await collectWorkflowStatus(dataDir, PUBLIC));
    const grants = checks.find((c) => c.label === 'Workflow role grants');
    expect(grants?.status).toBe('warn');
    expect(grants?.detail).toContain('clerk: draft -> published');
  });

  it('reports nothing when the status could not be read', () => {
    expect(workflowChecks(null)).toEqual([]);
  });
});
