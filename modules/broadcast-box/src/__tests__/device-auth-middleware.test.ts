/**
 * deviceAuthMiddleware Unit Tests
 *
 * The HTTP device-auth middleware guards the upload routes. It mirrors the WS
 * device-auth path (validate token → load device → status check, via the shared
 * authenticateDeviceToken) and attaches the authenticated device to req.device.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { deviceAuthMiddleware } from '../middleware/device-auth.js';

function makeRes() {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe('deviceAuthMiddleware', () => {
  let deviceAuth: any;
  let deviceManager: any;
  let logger: any;
  let mw: (req: any, res: any, next: any) => Promise<void>;

  const activeDevice = {
    id: 'device-1',
    deviceUuid: 'uuid-1',
    organizationId: 'org-1',
    status: 'active',
  };

  beforeEach(() => {
    deviceAuth = { validateToken: vi.fn() };
    deviceManager = { getDeviceByUuid: vi.fn() };
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    mw = deviceAuthMiddleware(deviceAuth, deviceManager, logger);
  });

  it('rejects a request with no Authorization header (401 UNAUTHENTICATED)', async () => {
    const res = makeRes();
    const next = vi.fn();
    await mw({ headers: {} }, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: 'UNAUTHENTICATED' }),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a non-Bearer scheme (401 INVALID_AUTH_SCHEME)', async () => {
    const res = makeRes();
    const next = vi.fn();
    await mw({ headers: { authorization: 'Basic abc123' } }, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'INVALID_AUTH_SCHEME' }),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects an invalid token (401)', async () => {
    deviceAuth.validateToken.mockResolvedValue(null);
    const res = makeRes();
    const next = vi.fn();
    await mw({ headers: { authorization: 'Bearer bad' } }, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(deviceManager.getDeviceByUuid).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a valid token for an unknown device (401 TOKEN_INVALID, P2 §4)', async () => {
    deviceAuth.validateToken.mockResolvedValue({ deviceUuid: 'uuid-x' });
    deviceManager.getDeviceByUuid.mockResolvedValue(null);
    const res = makeRes();
    const next = vi.fn();
    await mw({ headers: { authorization: 'Bearer ok' } }, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'TOKEN_INVALID' }),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a device whose status does not allow connections (401 INVALID_STATUS)', async () => {
    deviceAuth.validateToken.mockResolvedValue({ deviceUuid: 'uuid-1' });
    deviceManager.getDeviceByUuid.mockResolvedValue({
      ...activeDevice,
      status: 'suspended',
    });
    const res = makeRes();
    const next = vi.fn();
    await mw({ headers: { authorization: 'Bearer ok' } }, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'INVALID_STATUS' }),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('authenticates a valid token + active device and attaches req.device', async () => {
    deviceAuth.validateToken.mockResolvedValue({ deviceUuid: 'uuid-1' });
    deviceManager.getDeviceByUuid.mockResolvedValue(activeDevice);
    const req: any = { headers: { authorization: 'Bearer good' } };
    const res = makeRes();
    const next = vi.fn();
    await mw(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.device).toEqual({
      deviceId: 'device-1',
      deviceUuid: 'uuid-1',
      organizationId: 'org-1',
    });
  });

  // Token renewal needs to know how old the presented token is and which
  // signing key the device registered, so the gate hands on what it has just
  // validated and read instead of making the route do both a second time.
  it("attaches the token's issue time and expiry and the row's public key", async () => {
    const publicKey =
      '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAf5iFfDYRUgG+Ni7fP5dEys7DJ+YbdaNvuErqO1pw2fA=\n-----END PUBLIC KEY-----\n';
    deviceAuth.validateToken.mockResolvedValue({
      deviceUuid: 'uuid-1',
      iat: 1798502400,
      exp: 1798502400 + 91 * 24 * 60 * 60,
    });
    deviceManager.getDeviceByUuid.mockResolvedValue({
      ...activeDevice,
      publicKey,
    });
    const req: any = { headers: { authorization: 'Bearer good' } };
    const res = makeRes();
    const next = vi.fn();
    await mw(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.device).toEqual({
      deviceId: 'device-1',
      deviceUuid: 'uuid-1',
      organizationId: 'org-1',
      tokenIssuedAt: 1798502400,
      tokenExpiresAt: 1798502400 + 91 * 24 * 60 * 60,
      publicKey,
    });
  });

  it('never puts the public key of a refused device into the answer', async () => {
    const publicKey =
      '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAf5iFfDYRUgG+Ni7fP5dEys7DJ+YbdaNvuErqO1pw2fA=\n-----END PUBLIC KEY-----\n';
    deviceAuth.validateToken.mockResolvedValue({
      deviceUuid: 'uuid-1',
      iat: 1798502400,
      exp: 1798502400 + 91 * 24 * 60 * 60,
    });
    deviceManager.getDeviceByUuid.mockResolvedValue({
      ...activeDevice,
      status: 'suspended',
      publicKey,
    });
    const req: any = { headers: { authorization: 'Bearer good' } };
    const res = makeRes();
    const next = vi.fn();
    await mw(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(req.device).toBeUndefined();
    const answered = JSON.stringify(res.json.mock.calls);
    expect(answered).toContain('INVALID_STATUS');
    expect(answered).not.toContain('PUBLIC KEY');
    expect(answered).not.toContain('MCowBQYDK2VwAyEA');
  });

  it('accepts an enrolled (not yet active) device', async () => {
    deviceAuth.validateToken.mockResolvedValue({ deviceUuid: 'uuid-1' });
    deviceManager.getDeviceByUuid.mockResolvedValue({
      ...activeDevice,
      status: 'enrolled',
    });
    const req: any = { headers: { authorization: 'Bearer good' } };
    const res = makeRes();
    const next = vi.fn();
    await mw(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.device?.deviceId).toBe('device-1');
  });
});
