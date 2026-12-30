/**
 * POST /api/v1/broadcast-box/sessions — record into an existing session
 * record (S1, UI test 2026-12-28). The route is what the record page's
 * "Start recording" calls; these tests pin what it asks of the controller and
 * how it answers each refusal.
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

const DEVICE = '11111111-2222-4333-8444-555555555555';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

let roleDir: string;
let server: Server;
let base: string;
const controller = { startSession: vi.fn() } as any;

beforeAll(async () => {
  roleDir = mkdtempSync(join(tmpdir(), 'bb-route-start-'));
  initializeRoleManager(roleDir);
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { id: 7, username: 'test-clerk', role: 'clerk' };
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
  controller.startSession.mockReset();
});

const start = (body: unknown) =>
  fetch(`${base}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /sessions (start into an existing record)', () => {
  it('asks the controller to refuse a record that already has a recording', async () => {
    controller.startSession.mockResolvedValue({
      id: 's1',
      status: 'recording',
    });

    const res = await start({ deviceId: DEVICE, civicpressSessionId: 'rec-1' });

    expect(res.status).toBe(201);
    expect(controller.startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: DEVICE,
        civicpressSessionId: 'rec-1',
      }),
      { refuseIfRecorded: true }
    );
  });

  it.each([
    ['Record rec-1 is already being recorded (broadcast session x)', 409],
    ['Record rec-1 already has a recording', 409],
    ['Record rec-1 cannot be recorded: its status is archived', 409],
    ['Device d is already recording session: x', 409],
    ['Device d is not connected', 409],
    ['Record rec-1 is not a session record (type: bylaw)', 400],
    ['CivicPress session record not found: rec-1', 404],
  ])('answers "%s" with %i', async (message, status) => {
    controller.startSession.mockRejectedValue(new Error(message));

    const res = await start({ deviceId: DEVICE, civicpressSessionId: 'rec-1' });

    expect(res.status).toBe(status);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.error.message).toBe(message);
  });
});
