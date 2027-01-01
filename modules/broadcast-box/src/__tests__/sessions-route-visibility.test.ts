/**
 * POST /api/v1/broadcast-box/sessions/:id/visibility: what the route asks of
 * the controller, and how a refused return is answered.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { initializeRoleManager } from '@civicpress/core';
import { createSessionsRouter } from '../api/sessions.js';
import {
  SourceMissingError,
  SwitchRefusedError,
} from '../services/session-controller.js';

const ID = '11111111-2222-4333-8444-555555555555';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
const setSessionVisibility = vi.fn();

let roleDir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  roleDir = mkdtempSync(join(tmpdir(), 'bb-route-visibility-'));
  initializeRoleManager(roleDir);
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { id: 7, username: 'test-clerk', role: 'clerk' };
    next();
  });
  app.use(
    '/sessions',
    createSessionsRouter({ setSessionVisibility } as any, logger)
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(roleDir, { recursive: true, force: true });
});

const post = async (body: unknown) => {
  const res = await fetch(`${base}/sessions/${ID}/visibility`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

describe('POST /sessions/:id/visibility', () => {
  it('a closing records privately only for a strict true, and is never refused', async () => {
    setSessionVisibility.mockResolvedValue({ id: ID, metadata: {} });
    for (const [record_private, recordPrivate] of [
      [true, true],
      ['true', false],
      [1, false],
      [undefined, false],
    ]) {
      const res = await post({
        visibility: 'in_camera',
        record_private,
        after_seq: 'x',
      });
      expect(res.status).toBe(200);
      expect(setSessionVisibility).toHaveBeenLastCalledWith(
        ID,
        'in_camera',
        7,
        { recordPrivate }
      );
    }
  });

  it('a return carries the number the page shows and the chosen inputs', async () => {
    setSessionVisibility.mockResolvedValue({ id: ID, metadata: {} });
    await post({
      visibility: 'public',
      after_seq: 3,
      source_override: { video: ' cam-2 ', other: 'x' },
    });
    expect(setSessionVisibility).toHaveBeenLastCalledWith(ID, 'public', 7, {
      afterSeq: 3,
      sourceOverride: { video: 'cam-2' },
    });
    expect((await post({ visibility: 'public', after_seq: -1 })).status).toBe(
      400
    );
  });

  it.each([
    new SourceMissingError('Not connected', { missing: [], available: {} }),
    new SwitchRefusedError('ERR_CLOSED_ON_BOX', { switch: { seq: 2 } }),
    new SwitchRefusedError('ERR_SUPERSEDED'),
    new SwitchRefusedError('ERR_STATE_CHANGED'),
  ])('a refused return is a 409 with its code: $code', async (error) => {
    setSessionVisibility.mockRejectedValue(error);
    expect(await post({ visibility: 'public' })).toEqual({
      status: 409,
      body: {
        success: false,
        error: {
          code: error.code,
          message: error.message,
          details: error.details ?? null,
        },
      },
    });
  });
});
