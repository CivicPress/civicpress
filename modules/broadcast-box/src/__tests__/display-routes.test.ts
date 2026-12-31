/**
 * Room screen API: who may see and change what (with the roles CivicPress
 * ships), what is refused, and that a box gets its own image only.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import sharp from 'sharp';
import { initializeRoleManager } from '@civicpress/core';
import {
  createDeviceDisplayRouter,
  createDisplayDefaultsRouter,
  createDisplayImageRouter,
} from '../api/display.js';
import {
  displayFixture,
  type DisplayFixture,
} from './helpers/display-fixture.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
let roleDir: string;
let f: DisplayFixture;
let server: Server;
let base: string;

beforeAll(() => {
  // The roles.yml a new instance gets.
  roleDir = mkdtempSync(join(tmpdir(), 'bb-display-roles-'));
  mkdirSync(join(roleDir, '.civic'));
  cpSync(
    join(__dirname, '../../../../core/src/defaults/roles.yml'),
    join(roleDir, '.civic', 'roles.yml')
  );
  initializeRoleManager(roleDir);
});
afterAll(() => rmSync(roleDir, { recursive: true, force: true }));

beforeEach(async () => {
  f = await displayFixture();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.headers['x-role'];
    if (role) req.user = { id: 7, username: `the-${role}`, role };
    next();
  });
  app.use('/defaults', createDisplayDefaultsRouter(f.service, logger));
  app.use('/devices', createDeviceDisplayRouter(f.service, f.devices, logger));
  app.use(
    '/image',
    createDisplayImageRouter(
      f.service,
      (req: any, res, next) => {
        const deviceId = req.headers['x-device'];
        if (!deviceId) return void res.status(401).end();
        req.device = { deviceId };
        next();
      },
      logger
    )
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  await f.close();
});

const call = (role: string, method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      ...(role ? { 'x-role': role } : {}),
      ...(body instanceof FormData || body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
    },
    body:
      body === undefined
        ? undefined
        : body instanceof FormData
          ? body
          : JSON.stringify(body),
  });

const png = (colour: string) =>
  sharp({ create: { width: 16, height: 9, channels: 3, background: colour } })
    .png()
    .toBuffer();
const form = (data: Buffer | string, name = 'x.png', field = 'image') => {
  const out = new FormData();
  out.append(field, new Blob([data as BlobPart], { type: 'image/png' }), name);
  return out;
};

describe('permissions with the shipped roles', () => {
  const changes = (id: string): Array<[string, string, unknown?]> => [
    ['PUT', '/defaults', { ended_seconds: 5 }],
    ['POST', '/defaults/image', form('x')],
    ['DELETE', '/defaults/image'],
    ['PUT', `/devices/${id}/display`, { enabled: true }],
    ['POST', `/devices/${id}/display/image`, form('x')],
    ['DELETE', `/devices/${id}/display/image`],
  ];

  it('a clerk sees everything and changes nothing', async () => {
    const { id } = await f.addDevice('A');
    for (const path of ['/defaults', `/devices/${id}/display`]) {
      expect((await call('clerk', 'GET', path)).status).toBe(200);
    }
    for (const [method, path, body] of changes(id)) {
      const res = await call('clerk', method, path, body);
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    expect(
      (await f.service.getDevice((await f.devices.getDevice(id))!)).enabled
    ).toBe(false);
  });

  it('the public and a caller without a session see nothing', async () => {
    const { id } = await f.addDevice('A');
    for (const [role, status] of [
      ['public', 403],
      ['', 401],
    ] as const) {
      for (const path of [
        '/defaults',
        '/defaults/image',
        `/devices/${id}/display`,
        `/devices/${id}/display/image`,
      ]) {
        expect((await call(role, 'GET', path)).status).toBe(status);
      }
      for (const [method, path, body] of changes(id)) {
        expect((await call(role, method, path, body)).status).toBe(status);
      }
    }
  });

  it('an administrator changes both levels', async () => {
    const { id } = await f.addDevice('A');
    const town = await call('admin', 'PUT', '/defaults', {
      ended_seconds: 5,
      language: 'fr',
    });
    expect(town.status).toBe(200);
    expect((await town.json()).defaults).toMatchObject({
      settings: { ended_seconds: 5, language: 'fr' },
      updated_by: 'the-admin',
    });
    const box = await call('admin', 'PUT', `/devices/${id}/display`, {
      enabled: true,
      overrides: { image_fit: 'fit' },
    });
    expect(box.status).toBe(200);
    expect(await box.json()).toMatchObject({
      success: true,
      delivery: 'not_connected',
      display: {
        enabled: true,
        overrides: { image_fit: 'fit' },
        effective: { settings: { ended_seconds: 5, image_fit: 'fit' } },
      },
    });
  });
});

describe('refusals', () => {
  it('a bad value is 400 and says which', async () => {
    const res = await call('admin', 'PUT', '/defaults', {
      ended_seconds: 9999,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/ended_seconds/);
  });

  it.each([
    ['SVG called .png', form('<svg xmlns="http://www.w3.org/2000/svg"/>'), 415],
    ['over 10 MB', form(Buffer.alloc(10 * 1024 * 1024 + 1)), 413],
    ['another field name', form('x', 'x.png', 'file'), 400],
    ['no file', new FormData(), 400],
  ])('image: %s', async (_what, body, status) => {
    const res = await call('admin', 'POST', '/defaults/image', body);
    expect(res.status).toBe(status);
    expect((await res.json()).success).toBe(false);
    expect(await f.imageFiles()).toEqual([]);
  });

  it('a box without a room screen, a retired one, an unknown one', async () => {
    const old = await f.addDevice('old', {});
    const gone = await f.addDevice('gone');
    await f.devices.revokeDevice(gone.id);
    const put = async (id: string) => {
      const res = await call('admin', 'PUT', `/devices/${id}/display`, {
        enabled: true,
      });
      return [res.status, (await res.json()).error.code];
    };
    expect(await put(old.id)).toEqual([409, 'DISPLAY_NOT_SUPPORTED']);
    expect(await put(gone.id)).toEqual([409, 'DEVICE_REVOKED']);
    expect(await put('99999999-2222-4333-8444-555555555555')).toEqual([
      404,
      'NOT_FOUND',
    ]);
    expect(await put('nonsense')).toEqual([404, 'NOT_FOUND']);
    const seen = await call('clerk', 'GET', `/devices/${old.id}/display`);
    expect((await seen.json()).display.supported).toBe(false);
  });
});

describe('the image a box downloads', () => {
  const fetchAs = (device: string, sha: string) =>
    fetch(`${base}/image/${sha}`, {
      headers: device ? { 'x-device': device } : {},
    });

  it('is its own current one, with type and length; every other hash is the same 404', async () => {
    const a = await f.addDevice('A');
    const b = await f.addDevice('B');
    await call('admin', 'POST', '/defaults/image', form(await png('red')));
    const post = await call(
      'admin',
      'POST',
      `/devices/${a.id}/display/image`,
      form(await png('blue'))
    );
    expect(post.status).toBe(200);
    const own = (await post.json()).display.image;
    const town = (await f.service.getDefaults()).image!;

    const ok = await fetchAs(a.id, own.sha256);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('content-length')).toBe(String(own.size));
    const bytes = Buffer.from(await ok.arrayBuffer());
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(own.sha256);

    // B shows the town's image: it gets that one, not A's.
    expect((await fetchAs(b.id, town.sha256)).status).toBe(200);
    const refused = await Promise.all([
      fetchAs(b.id, own.sha256), // exists, but is A's
      fetchAs(a.id, town.sha256), // exists, but A replaced it
      fetchAs(b.id, 'f'.repeat(64)), // does not exist
      fetchAs(b.id, '..%2f..%2fetc%2fpasswd'),
    ]);
    const answers = await Promise.all(
      refused.map(async (r) => [r.status, await r.text()])
    );
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0][0]).toBe(404);
  });

  it('needs the device token', async () => {
    expect((await fetchAs('', 'a'.repeat(64))).status).toBe(401);
  });

  it('operators can look at it for the preview', async () => {
    const box = await f.addDevice('A');
    expect((await call('clerk', 'GET', '/defaults/image')).status).toBe(404);
    await call('admin', 'POST', '/defaults/image', form(await png('red')));
    for (const path of [
      '/defaults/image',
      `/devices/${box.id}/display/image`,
    ]) {
      const res = await call('clerk', 'GET', path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });
});
