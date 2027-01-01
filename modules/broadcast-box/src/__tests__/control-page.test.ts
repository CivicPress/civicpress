/**
 * The control page on a box: its PIN is shown once and sent only as a hash,
 * and its certificate is given out only when it is the one the box named.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { execFileSync } from 'node:child_process';
import { scryptSync, X509Certificate } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer, type Server as TlsServer } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { initializeRoleManager } from '@civicpress/core';
import { createControlPageRouter } from '../api/control-page.js';
import { createDevicesRouter } from '../api/devices.js';
import { isLimitedToBox } from '../services/control-certificate.js';
import { FIRMWARE_CERTIFICATE } from './helpers/firmware-certificate.js';
import {
  controlAck,
  fetchControlCertificate,
  newControlPin,
  parseControlStatus,
} from '../services/control-page.js';

const UUID = '11111111-2222-4333-8444-555555555555';
let dir: string;
let box: TlsServer;
let boxPort: number;
let fingerprint: string;
let pem: string;
let visits = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-control-page-'));
  mkdirSync(join(dir, '.civic'));
  cpSync(
    join(__dirname, '../../../../core/src/defaults/roles.yml'),
    join(dir, '.civic', 'roles.yml')
  );
  initializeRoleManager(dir);
  const { key, crt } = certificate('box');
  pem = readFileSync(crt, 'utf8');
  fingerprint = execFileSync(
    'openssl',
    ['x509', '-in', crt, '-noout', '-fingerprint', '-sha256'],
    { encoding: 'utf8' }
  )
    .trim()
    .split('=')[1]!;
  box = createServer({ key: readFileSync(key), cert: pem });
  box.on('connection', () => visits++);
  box.on('tlsClientError', () => {});
  await new Promise<void>((r) => box.listen(0, '127.0.0.1', () => r()));
  boxPort = (box.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((r) => box.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const SAN = 'subjectAltName=IP:127.0.0.1';
const LIMITED =
  'nameConstraints=critical,permitted;IP:127.0.0.1/255.255.255.255,permitted;DNS:box.invalid';

/** A self-signed certificate; by default as a box on 127.0.0.1 makes it. */
function certificate(name: string, extensions = [SAN, LIMITED], days = 820) {
  const [key, crt] = [join(dir, `${name}.key`), join(dir, `${name}.pem`)];
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', String(days), '-subj', '/CN=box', '-keyout', key, '-out', crt,
      ...extensions.flatMap((e) => ['-addext', e])],
    { stdio: 'ignore' }
  );
  return { key, crt };
}

const normal = () => fingerprint.replace(/:/g, '').toLowerCase();

describe('what the box reports', () => {
  it('keeps addresses on the network only, and a real fingerprint', () => {
    expect(
      parseControlStatus({
        enabled: true,
        running: true,
        wrong_pins: true,
        port: 8792,
        addresses: [
          '192.0.2.10',
          '127.0.0.1',
          '0.0.0.0',
          '169.254.169.254',
          '::1',
          '::ffff:127.0.0.1',
          'fe80::1',
          'example.org',
          '192.0.2.10:22',
          7,
          '2001:db8::5',
        ],
        fingerprint,
        error: null,
      })
    ).toEqual({
      enabled: true,
      running: true,
      wrong_pins: true,
      port: 8792,
      addresses: ['192.0.2.10', '2001:db8::5'],
      fingerprint: normal(),
      error: null,
    });
    expect(
      parseControlStatus({ enabled: false, port: -1, fingerprint: 'abc' })
    ).toEqual({
      enabled: false,
      running: false,
      wrong_pins: false,
      port: 0,
      addresses: [],
      fingerprint: null,
      error: null,
    });
    expect(parseControlStatus({ port: 8792 })).toBeNull();
    expect(parseControlStatus(null)).toBeNull();
  });

  it('reads the ack wherever the box puts it', () => {
    expect(controlAck({ enabled: true, port: 8792 })).toEqual({
      enabled: true,
      port: 8792,
    });
    expect(controlAck({ result: { enabled: false } })).toEqual({
      enabled: false,
    });
    expect(controlAck({ status: 'ok' })).toBeNull();
  });
});

it('a PIN is eight digits, and the hash is of that PIN', async () => {
  const { pin, pinHash } = await newControlPin();
  expect(pin).toMatch(/^\d{8}$/);
  const [name, n, r, p, salt, hash] = pinHash.split('$');
  expect(name).toBe('scrypt');
  const expected = scryptSync(pin, Buffer.from(salt!, 'base64'), 32, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  expect(hash).toBe(expected.toString('base64'));
  expect((await newControlPin()).pin).not.toBe(pin);
});

describe('the certificate', () => {
  const ask = (over: object = {}) =>
    fetchControlCertificate({
      addresses: ['127.0.0.1'],
      port: boxPort,
      fingerprint: normal(),
      ...over,
    });

  it('is the one the box named', async () => {
    const got = await ask();
    expect('pem' in got && got.pem.trim()).toBe(pem.trim());
  });

  it('is refused when it is another one, and when nobody answers', async () => {
    expect(await ask({ fingerprint: 'a'.repeat(64) })).toEqual({
      error: 'mismatch',
    });
    expect(await ask({ fingerprint: null })).toEqual({ error: 'mismatch' });
    expect(await ask({ port: 1 })).toEqual({ error: 'unreachable' });
  });

  it('made by the firmware: limited to the addresses in it', () => {
    const made = new X509Certificate(FIRMWARE_CERTIFICATE);
    expect(isLimitedToBox(made, '192.0.2.10')).toBe(true);
    expect(isLimitedToBox(made, '198.51.100.7')).toBe(true);
    expect(isLimitedToBox(made, '192.0.2.11')).toBe(false);
  });

  const noSite = 'permitted;DNS:box.invalid';
  const own = 'permitted;IP:127.0.0.1/255.255.255.255';
  it.each([
    ['no limits', [SAN], 820],
    [
      'limits that may be ignored',
      [SAN, LIMITED.replace('critical,', '')],
      820,
    ],
    [
      'a whole network',
      [
        SAN,
        `nameConstraints=critical,permitted;IP:127.0.0.0/255.0.0.0,${noSite}`,
      ],
      820,
    ],
    [
      'another address',
      [SAN, `${LIMITED},permitted;IP:192.0.2.1/255.255.255.255`],
      820,
    ],
    ['names not shut out', [SAN, `nameConstraints=critical,${own}`], 820],
    ['another site', [SAN, `${LIMITED},permitted;DNS:example.org`], 820],
    [
      'only an exclusion',
      [SAN, 'nameConstraints=critical,excluded;DNS:example.org'],
      820,
    ],
    ['a name of its own', [`${SAN},DNS:example.org`, LIMITED], 820],
    ['too long a life', [SAN, LIMITED], 900],
  ])('with %s is refused', (_what, extensions, days) => {
    const { crt } = certificate('other', extensions, days);
    const made = new X509Certificate(readFileSync(crt));
    expect(isLimitedToBox(made, '127.0.0.1')).toBe(false);
  });
});

describe('routes', () => {
  let server: Server;
  let base: string;
  let live: any;
  let connected: boolean;
  let status: string;
  let lastControl: any;
  const logged: unknown[] = [];
  const log = (...a: unknown[]) => void logged.push(a);
  const logger = { info: log, warn: log, error: log, debug: log } as any;
  const commands = { executeCommand: vi.fn() };
  const device = () => ({
    id: UUID,
    deviceUuid: UUID,
    status,
    lastControl,
    capabilities: { protocol: { control_page: 1 } },
  });
  const devices = {
    getDeviceByUuid: async (id: string) => (id === UUID ? device() : null),
    getDevice: async () => null,
    listDevices: async () => [device()],
  } as any;
  const tracker = {
    isConnected: () => connected,
    getConnectionState: () => live,
    updateExtendedStatus: (_id: string, s: any) => Object.assign(live, s),
  } as any;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const role = req.headers['x-role'];
      if (role) req.user = { id: 7, username: 'op', role };
      next();
    });
    app.use(
      '/devices',
      createDevicesRouter(
        devices,
        {} as any,
        logger,
        tracker,
        undefined,
        commands as any
      )
    );
    app.use(
      '/devices',
      createControlPageRouter(devices, tracker, commands as any, logger)
    );
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', () => r());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/devices`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  beforeEach(() => {
    connected = true;
    status = 'active';
    lastControl = undefined;
    logged.length = 0;
    visits = 0;
    live = {
      connected: true,
      protocol: { control_page: 1 },
      control: {
        enabled: true,
        running: true,
        wrong_pins: false,
        port: boxPort,
        addresses: ['127.0.0.1'],
        fingerprint: normal(),
        error: null,
      },
    };
    commands.executeCommand.mockReset();
    commands.executeCommand.mockResolvedValue({
      success: true,
      ack: { payload: { enabled: true, port: 8792 } },
    });
  });
  const call = (method: string, path: string, role = 'admin') =>
    fetch(`${base}/${path}`, { method, headers: { 'x-role': role } });
  const PIN = `${UUID}/control-pin`;
  const CERT = `${UUID}/control-certificate`;

  it('only who manages devices', async () => {
    for (const [method, path] of [
      ['POST', PIN],
      ['DELETE', PIN],
      ['GET', CERT],
    ] as const) {
      expect((await call(method, path, 'clerk')).status).toBe(403);
      expect((await call(method, path, 'public')).status).toBe(403);
    }
    expect(commands.executeCommand).not.toHaveBeenCalled();
    expect(visits).toBe(0);
  });

  it('creates a PIN: shown in the answer, a hash to the box, in no log', async () => {
    live.control = null;
    const res = await call('POST', PIN);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toEqual({
      success: true,
      pin: expect.stringMatching(/^\d{8}$/),
      enabled: true,
    });
    const sent = commands.executeCommand.mock.lastCall![0];
    expect(sent).toMatchObject({
      deviceId: UUID,
      action: 'control.set_pin',
      payload: { pin_hash: expect.stringMatching(/^scrypt\$16384\$8\$1\$/) },
      source: { type: 'user', userId: 7 },
    });
    expect(JSON.stringify([sent, logged, live])).not.toContain(body.pin);
    // The page knows at once, before the next report.
    expect(live.control).toMatchObject({ enabled: true, port: 8792 });
  });

  it('gives no PIN the box did not confirm', async () => {
    commands.executeCommand.mockResolvedValue({ success: false, error: 'x' });
    const res = await call('POST', PIN);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toMatch(/\d{8}/);
  });

  it('removes the PIN, and says so only when the page is off', async () => {
    expect((await call('DELETE', PIN)).status).toBe(502); // still on
    commands.executeCommand.mockResolvedValue({
      success: true,
      ack: { payload: { enabled: false, port: 8792 } },
    });
    expect((await call('DELETE', PIN)).status).toBe(200);
    expect(commands.executeCommand.mock.lastCall![0].payload).toEqual({
      pin_hash: null,
    });
    expect(live.control.enabled).toBe(false);
  });

  it('refuses a box that is offline, revoked, unknown or too old', async () => {
    connected = false;
    expect((await call('POST', PIN)).status).toBe(409);
    connected = true;
    status = 'revoked';
    expect((await call('POST', PIN)).status).toBe(409);
    status = 'active';
    live.protocol = { outbox: 1 };
    expect((await call('POST', PIN)).status).toBe(409);
    expect(
      (await call('POST', `${UUID.replace('1', '2')}/control-pin`)).status
    ).toBe(404);
    expect(commands.executeCommand).not.toHaveBeenCalled();
  });

  it('gives the certificate; an address in the request is ignored', async () => {
    const res = await call(
      'GET',
      `${CERT}?address=192.0.2.1&port=1&fingerprint=x`
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('x-x509-ca-cert');
    expect((await res.text()).trim()).toBe(pem.trim());

    live.control.fingerprint = 'b'.repeat(64);
    const other = await call('GET', CERT);
    expect(other.status).toBe(502);
    const text = await other.text();
    expect(text).toContain('CERTIFICATE_MISMATCH');
    expect(text).not.toContain('BEGIN CERTIFICATE');
  });

  it('connects nowhere without a fingerprint from the box', async () => {
    live.control.fingerprint = null;
    expect((await call('GET', CERT)).status).toBe(409);
    live.control = { ...live.control, fingerprint: normal(), running: false };
    expect((await call('GET', CERT)).status).toBe(409);
    live.control = undefined;
    expect((await call('GET', CERT)).status).toBe(409);
    expect(visits).toBe(0);
  });

  it('a switch sent as a device command is told where to go', async () => {
    const res = await fetch(`${base}/${UUID}/command`, {
      method: 'POST',
      headers: { 'x-role': 'admin', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_visibility', payload: {} }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain(
      '/sessions/:id/visibility'
    );
    expect(commands.executeCommand).not.toHaveBeenCalled();
  });

  it('gives out no certificate that is not limited to the box', async () => {
    const { key, crt } = certificate('open', [SAN]);
    const cert = readFileSync(crt);
    const open = createServer({ key: readFileSync(key), cert });
    await new Promise<void>((r) => open.listen(0, '127.0.0.1', () => r()));
    live.control.port = (open.address() as AddressInfo).port;
    live.control.fingerprint = new X509Certificate(cert).fingerprint256
      .replace(/:/g, '')
      .toLowerCase();
    const res = await call('GET', CERT);
    await new Promise((r) => open.close(r));
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).toContain('CERTIFICATE_NOT_LIMITED');
    expect(text).not.toContain('BEGIN CERTIFICATE');
    expect(JSON.stringify(logged)).toContain('not_limited');
  });

  it('gives the last known address only while there is no report', async () => {
    const seen = async () => (await (await call('GET', '')).json()).devices[0];
    lastControl = {
      running: true,
      port: 8792,
      addresses: ['192.0.2.7'],
      wrongPins: true,
      notOpen: false,
    };
    expect((await seen()).lastControl).toBeUndefined();
    live.connected = false;
    expect((await seen()).lastControl).toEqual({
      running: true,
      port: 8792,
      addresses: ['192.0.2.7'],
    });
    lastControl.running = false;
    expect((await seen()).lastControl).toBeUndefined();
  });

  it('the page is part of the device while it is connected', async () => {
    const control = async () =>
      (await (await call('GET', '')).json()).devices[0].control;
    expect(await control()).toMatchObject({ enabled: true, port: boxPort });
    live.connected = false;
    expect(await control()).toBeUndefined();
  });
});
