import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CentralConfigManager } from '../central-config.js';
import {
  resolveInstanceContext,
  setInstanceContext,
} from '../instance-context.js';

/**
 * `org-config.yml` exists in two formats: plain values, and the form
 * editor's `{ value, type, description, required }` per field with a
 * `_metadata` header (the shipped default, and what a save through the
 * settings form writes). `getOrgConfig` returned the file as parsed, so after
 * a form save the public `/info` answered `organization.name` as an object.
 */
describe('CentralConfigManager.getOrgConfig — file formats', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'civic-org-config-'));
    mkdirSync(join(root, 'data', '.civic'), { recursive: true });
    writeFileSync(join(root, '.civicrc'), 'dataDir: data\n');
    CentralConfigManager.reset();
    setInstanceContext(resolveInstanceContext({ root }));
  });

  afterEach(() => {
    CentralConfigManager.reset();
    rmSync(root, { recursive: true, force: true });
  });

  const write = (yaml: string) =>
    writeFileSync(join(root, 'data', '.civic', 'org-config.yml'), yaml);

  it('returns plain values from a plain file', () => {
    write('name: Civic Records\ncity: Richmond\nwebsite: null\n');
    expect(CentralConfigManager.getOrgConfig()).toEqual({
      name: 'Civic Records',
      city: 'Richmond',
      website: null,
    });
  });

  it('returns the same plain values from a form-saved file', () => {
    write(
      [
        '_metadata:',
        '  updated: 2026-12-13T03:43:39.634Z',
        'name:',
        '  value: Civic Records',
        '  type: string',
        '  description: name',
        '  required: false',
        'city:',
        '  value: Richmond',
        '  type: string',
        'website:',
        '  value: null',
        '  type: string',
        'social:',
        '  twitter:',
        '    value: null',
        '    type: string',
        '',
      ].join('\n')
    );
    expect(CentralConfigManager.getOrgConfig()).toEqual({
      name: 'Civic Records',
      city: 'Richmond',
      website: null,
      social: { twitter: null },
    });
  });
});
