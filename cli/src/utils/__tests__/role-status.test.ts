/**
 * `civic doctor` — recording permissions of the clerk role.
 *
 * An instance whose roles.yml predates the BroadcastBox permissions keeps a
 * clerk who cannot open the page a new recording lands on. The check reads
 * the real roles file through RoleManager, so these tests write real files.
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
import {
  CLERK_RECORDING_PERMISSIONS,
  collectClerkRecordingStatus,
  roleChecks,
} from '../role-status.js';

const SHIPPED = path.resolve(
  __dirname,
  '../../../../core/src/defaults/roles.yml'
);

let dataDir: string;
const writeRoles = (yml: string) => {
  mkdirSync(path.join(dataDir, '.civic'), { recursive: true });
  writeFileSync(path.join(dataDir, '.civic', 'roles.yml'), yml);
};
const role = (name: string, permissions: string[]) =>
  `  ${name}:\n    name:\n      value: '${name}'\n    permissions:\n      value:\n${permissions.map((p) => `        - '${p}'`).join('\n')}\n`;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'civic-roles-'));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('collectClerkRecordingStatus', () => {
  it('the shipped roles file gives the clerk everything', async () => {
    writeRoles(readFileSync(SHIPPED, 'utf8'));
    expect(await collectClerkRecordingStatus(dataDir)).toEqual({
      role: 'clerk',
      exists: true,
      missing: [],
    });
  });

  it('an instance with no roles file falls back to defaults that are complete', async () => {
    expect((await collectClerkRecordingStatus(dataDir)).missing).toEqual([]);
  });

  it('names exactly what an older clerk role lacks', async () => {
    writeRoles(
      `default_role: 'public'\nroles:\n${role('clerk', [
        'records:create',
        'records:view',
        'broadcast-box:sessions:view',
      ])}${role('public', ['records:view'])}role_hierarchy: {}\n`
    );
    expect(await collectClerkRecordingStatus(dataDir)).toEqual({
      role: 'clerk',
      exists: true,
      missing: [
        'records:view_unpublished',
        'broadcast-box:devices:view',
        'broadcast-box:sessions:create',
        'broadcast-box:sessions:manage',
      ],
    });
  });

  it('counts a wildcard as having them all', async () => {
    writeRoles(
      `default_role: 'public'\nroles:\n${role('clerk', ['*'])}role_hierarchy: {}\n`
    );
    expect((await collectClerkRecordingStatus(dataDir)).missing).toEqual([]);
  });

  it('says so when the instance has no clerk role at all', async () => {
    writeRoles(
      `default_role: 'public'\nroles:\n${role('greffier', ['records:view'])}role_hierarchy: {}\n`
    );
    expect(await collectClerkRecordingStatus(dataDir)).toEqual({
      role: 'clerk',
      exists: false,
      missing: [],
    });
  });
});

describe('roleChecks', () => {
  const complete = { role: 'clerk', exists: true, missing: [] };

  it('is absent when BroadcastBox is not enabled', () => {
    expect(roleChecks(false, complete)).toEqual([]);
  });

  it('is absent when the roles could not be read', () => {
    expect(roleChecks(true, null)).toEqual([]);
  });

  it('is OK when nothing is missing', () => {
    expect(roleChecks(true, complete)[0]?.status).toBe('ok');
  });

  it('warns, lists the permissions and says where to add them', () => {
    const [check] = roleChecks(true, {
      role: 'clerk',
      exists: true,
      missing: ['records:view_unpublished', 'broadcast-box:sessions:create'],
    });
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('records:view_unpublished');
    expect(check?.detail).toContain('broadcast-box:sessions:create');
    expect(check?.hint).toContain('roles.yml');
  });

  it('does not warn about an instance with its own role names', () => {
    const [check] = roleChecks(true, {
      role: 'clerk',
      exists: false,
      missing: [],
    });
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('not checked');
  });
});

describe('the permission list', () => {
  it('covers what the recording workflow checks', () => {
    expect([...CLERK_RECORDING_PERMISSIONS].sort()).toEqual(
      [
        'broadcast-box:devices:view',
        'broadcast-box:sessions:create',
        'broadcast-box:sessions:manage',
        'broadcast-box:sessions:view',
        'records:view_unpublished',
      ].sort()
    );
  });
});
