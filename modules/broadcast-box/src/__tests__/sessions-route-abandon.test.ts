/**
 * POST /api/v1/broadcast-box/sessions/:id/abandon (P0 contract section 7):
 * gated like the other session controls (broadcast-box:sessions:manage), and
 * each refusal mapped to its status.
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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { initializeRoleManager } from '@civicpress/core';
import { createSessionsRouter } from '../api/sessions.js';

const SESSION = '99999999-8888-4777-8666-555555555555';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

let roleDir: string;
let server: Server;
let base: string;
let role = 'admin';
const controller = { abandonSession: vi.fn() } as any;

beforeAll(async () => {
  roleDir = mkdtempSync(join(tmpdir(), 'bb-route-abandon-'));
  initializeRoleManager(roleDir);
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { id: 7, username: 'op-1', role };
    next();
  });
  app.use('/sessions', createSessionsRouter(controller, logger));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(roleDir, { recursive: true, force: true });
});

beforeEach(() => {
  role = 'admin';
  controller.abandonSession.mockReset();
});

const abandon = (id = SESSION) =>
  fetch(`${base}/sessions/${id}/abandon`, { method: 'POST' });

describe('POST /sessions/:id/abandon', () => {
  it('abandons and returns the session; the actor is the signed-in user', async () => {
    controller.abandonSession.mockResolvedValue({
      id: SESSION,
      status: 'failed',
    });
    const res = await abandon();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      session: { status: 'failed' },
    });
    expect(controller.abandonSession).toHaveBeenCalledWith(SESSION, 'op-1');
  });

  it.each([
    [`Session not found: ${SESSION}`, 404],
    [`Session ${SESSION} cannot be abandoned: its status is recording`, 409],
    ['database is locked', 500],
  ])('answers "%s" with %i', async (message, status) => {
    controller.abandonSession.mockRejectedValue(new Error(message));
    const res = await abandon();
    expect(res.status).toBe(status);
    expect(((await res.json()) as any).error.message).toBe(message);
  });

  it('400 for an id that is not a UUID', async () => {
    const res = await abandon('not-a-uuid');
    expect(res.status).toBe(400);
    expect(controller.abandonSession).not.toHaveBeenCalled();
  });

  it('403 without broadcast-box:sessions:manage', async () => {
    role = 'public';
    const res = await abandon();
    expect(res.status).toBe(403);
    expect(controller.abandonSession).not.toHaveBeenCalled();
  });
});
