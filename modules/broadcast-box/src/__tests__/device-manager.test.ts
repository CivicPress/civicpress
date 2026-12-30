/**
 * DeviceManager Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  DeviceManager,
  DeviceRevokedError,
} from '../services/device-manager.js';
import { DeviceAuthService } from '../services/device-auth.js';
import type { DatabaseService, Logger } from '@civicpress/core';

describe('DeviceManager', () => {
  let deviceManager: DeviceManager;
  let mockDb: any;
  let mockLogger: Logger;
  let mockDeviceAuth: DeviceAuthService;

  beforeEach(() => {
    // Mock database with getAdapter
    mockDb = {
      getAdapter: vi.fn().mockReturnValue({
        execute: vi.fn(),
        query: vi.fn(),
      }),
      execute: vi.fn(),
      query: vi.fn(),
    };

    // Mock logger
    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as any;

    // Mock device auth
    mockDeviceAuth = {
      generateToken: vi
        .fn()
        .mockResolvedValue({ token: 'mock-token', expiresAt: new Date() }),
      validateToken: vi.fn(),
    } as any;

    deviceManager = new DeviceManager(mockDb, mockLogger);
    (deviceManager as any).deviceAuthService = mockDeviceAuth;
  });

  describe('enrollDevice', () => {
    it('should enroll a new device', async () => {
      const name = 'Test Device';
      const roomLocation = 'Council Chamber';

      const result = await deviceManager.enrollDevice({
        name,
        roomLocation,
      });

      expect(result.deviceUuid).toBeDefined();
      expect(result.enrollmentCode).toBeDefined();
      expect(typeof result.deviceUuid).toBe('string');
      expect(typeof result.enrollmentCode).toBe('string');
      expect(result.enrollmentCode.length).toBeGreaterThan(0);
    });
  });

  // One-time, revocable enrollment (BB-HW-013): a code is consumed on first use
  // and a used/expired code can never register again. `findByCode` only returns
  // UNUSED codes (its SQL filters `used_at IS NULL`), so a consumed code stops
  // resolving — modelled below by returning null for the used case.
  describe('registerDevice', () => {
    const enrollmentCode = 'ABCD-EFGH-JKLM';

    /** A persisted code fixture whose hash matches `enrollmentCode`. */
    async function freshCode(deviceUuid: string) {
      const bcrypt = await import('bcrypt');
      return {
        id: 'enrollment-code-id',
        deviceUuid,
        enrollmentCodeHash: await bcrypt.hash(
          enrollmentCode.trim().toUpperCase(),
          4 // low cost: test-only fixture, real codes use 12
        ),
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        usedAt: null as Date | null,
      };
    }

    it('consumes a fresh code and registers a new device', async () => {
      const deviceUuid = 'test-device-uuid';
      const name = 'Test Device';
      const code = await freshCode(deviceUuid);

      const mockEnrollmentCodeModel = {
        findByCode: vi.fn().mockResolvedValue(code),
        isExpired: vi.fn().mockReturnValue(false),
        isUsed: vi.fn().mockReturnValue(false),
        markAsUsed: vi.fn().mockResolvedValue(undefined),
      };
      const mockDeviceModel = {
        getByDeviceUuid: vi.fn().mockResolvedValue(null), // new device
        create: vi.fn().mockResolvedValue({
          id: 'device-id',
          deviceUuid,
          name,
          status: 'enrolled',
          capabilities: {},
          config: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      };
      const mockDeviceEventModel = {
        create: vi.fn().mockResolvedValue(undefined),
      };

      (deviceManager as any).enrollmentCodeModel = mockEnrollmentCodeModel;
      (deviceManager as any).deviceModel = mockDeviceModel;
      (deviceManager as any).deviceEventModel = mockDeviceEventModel;

      const result = await deviceManager.registerDevice({
        deviceUuid,
        enrollmentCode,
        name,
      });

      expect(result.status).toBe('enrolled');
      expect(mockDeviceModel.create).toHaveBeenCalled();
      // The one-time guarantee: the code is consumed on success.
      expect(mockEnrollmentCodeModel.markAsUsed).toHaveBeenCalledWith(
        code.id,
        null
      );
    });

    it('rejects an expired enrollment code and does not register', async () => {
      const deviceUuid = 'test-device-uuid';
      const code = await freshCode(deviceUuid);
      code.expiresAt = new Date(Date.now() - 60 * 1000); // expired

      const mockEnrollmentCodeModel = {
        findByCode: vi.fn().mockResolvedValue(code),
        isExpired: vi.fn().mockReturnValue(true),
        isUsed: vi.fn().mockReturnValue(false),
        markAsUsed: vi.fn().mockResolvedValue(undefined),
      };
      const mockDeviceModel = {
        getByDeviceUuid: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      };

      (deviceManager as any).enrollmentCodeModel = mockEnrollmentCodeModel;
      (deviceManager as any).deviceModel = mockDeviceModel;

      await expect(
        deviceManager.registerDevice({ deviceUuid, enrollmentCode, name: 'X' })
      ).rejects.toThrow('expired');
      expect(mockDeviceModel.create).not.toHaveBeenCalled();
      expect(mockEnrollmentCodeModel.markAsUsed).not.toHaveBeenCalled();
    });

    it('FA-BB-004: rejects a valid code presented with a DIFFERENT device UUID', async () => {
      // The intercepted-code attack: a rogue device races the real appliance
      // with the stolen one-time code and its OWN UUID. The code is bound to
      // the UUID it was issued for; the mismatch must fail with the same
      // generic error as an unknown code (no binding-existence oracle) and
      // must neither register nor consume anything.
      const code = await freshCode('real-appliance-uuid');
      const mockEnrollmentCodeModel = {
        findByCode: vi.fn().mockResolvedValue(code),
        isExpired: vi.fn().mockReturnValue(false),
        isUsed: vi.fn().mockReturnValue(false),
        markAsUsed: vi.fn().mockResolvedValue(undefined),
      };
      const mockDeviceModel = {
        getByDeviceUuid: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      };

      (deviceManager as any).enrollmentCodeModel = mockEnrollmentCodeModel;
      (deviceManager as any).deviceModel = mockDeviceModel;

      await expect(
        deviceManager.registerDevice({
          deviceUuid: 'attacker-rogue-uuid',
          enrollmentCode,
          name: 'Rogue Device',
        })
      ).rejects.toThrow('Invalid enrollment code');
      expect(mockDeviceModel.create).not.toHaveBeenCalled();
      expect(mockEnrollmentCodeModel.markAsUsed).not.toHaveBeenCalled();
    });

    it('rejects an already-used code (a consumed code no longer resolves)', async () => {
      const deviceUuid = 'test-device-uuid';
      // A used code is filtered out by findByCode's `used_at IS NULL` query.
      const mockEnrollmentCodeModel = {
        findByCode: vi.fn().mockResolvedValue(null),
      };
      const mockDeviceModel = {
        getByDeviceUuid: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      };

      (deviceManager as any).enrollmentCodeModel = mockEnrollmentCodeModel;
      (deviceManager as any).deviceModel = mockDeviceModel;

      await expect(
        deviceManager.registerDevice({ deviceUuid, enrollmentCode, name: 'X' })
      ).rejects.toThrow('Invalid enrollment code');
      expect(mockDeviceModel.create).not.toHaveBeenCalled();
    });

    it('re-registers an existing device only with a fresh code, consuming it', async () => {
      const deviceUuid = 'test-device-uuid';
      const code = await freshCode(deviceUuid);
      const existing = {
        id: 'device-id',
        deviceUuid,
        name: 'Existing Device',
        status: 'active',
        capabilities: {},
        config: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockEnrollmentCodeModel = {
        findByCode: vi.fn().mockResolvedValue(code),
        isExpired: vi.fn().mockReturnValue(false),
        isUsed: vi.fn().mockReturnValue(false),
        markAsUsed: vi.fn().mockResolvedValue(undefined),
      };
      const mockDeviceModel = {
        getByDeviceUuid: vi.fn().mockResolvedValue(existing),
        create: vi.fn(),
      };

      (deviceManager as any).enrollmentCodeModel = mockEnrollmentCodeModel;
      (deviceManager as any).deviceModel = mockDeviceModel;

      const result = await deviceManager.registerDevice({
        deviceUuid,
        enrollmentCode,
        name: 'Test Device',
      });

      expect(result.id).toBe(existing.id);
      expect(result.deviceUuid).toBe(deviceUuid);
      // Re-pairing consumes the fresh code; no duplicate device is created.
      expect(mockEnrollmentCodeModel.markAsUsed).toHaveBeenCalledWith(
        code.id,
        null
      );
      expect(mockDeviceModel.create).not.toHaveBeenCalled();
    });
  });

  describe('updateDevice', () => {
    it('should update device configuration', async () => {
      const deviceId = 'device-id';
      const updates = {
        name: 'Updated Name',
        config: { quality: 'high' },
      };

      const mockDeviceModel = {
        getById: vi.fn().mockResolvedValue({
          id: deviceId,
          deviceUuid: 'test-uuid',
          name: 'Old Name',
          status: 'active',
          capabilities: {},
          config: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        update: vi.fn().mockResolvedValue({
          id: deviceId,
          deviceUuid: 'test-uuid',
          name: updates.name,
          status: 'active',
          capabilities: {},
          config: updates.config,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      };

      (deviceManager as any).deviceModel = mockDeviceModel;

      const result = await deviceManager.updateDevice(deviceId, updates);

      expect(result.name).toBe(updates.name);
      expect(result.config).toEqual(updates.config);
      expect(mockDeviceModel.update).toHaveBeenCalled();
    });

    it('should throw error if device not found', async () => {
      const mockDeviceModel = {
        getById: vi.fn().mockResolvedValue(null),
      };

      (deviceManager as any).deviceModel = mockDeviceModel;

      await expect(
        deviceManager.updateDevice('unknown-id', { name: 'Test' })
      ).rejects.toThrow('Device not found');
    });
  });

  // 'revoked' is final: every unexpired token of a device is refused because
  // its row is revoked, so switching the row back on would revive all of
  // them. The way back for the hardware is a new enrollment (a new device row
  // and UUID). Everything except the status of a revoked row stays editable.
  describe('updateDevice on a revoked device', () => {
    const deviceId = 'device-id';

    /** One stored row and a model that reads and writes it, as the real one does. */
    function storedRow(status: string) {
      const row: any = {
        id: deviceId,
        deviceUuid: 'test-uuid',
        name: 'Council Chamber',
        roomLocation: 'First floor',
        status,
        capabilities: {},
        config: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const deviceModel = {
        getById: vi.fn(async () => ({ ...row })),
        update: vi.fn(async (_id: string, updates: any) => {
          Object.assign(row, updates);
          return { ...row };
        }),
      };
      const deviceEventModel = {
        create: vi.fn().mockResolvedValue(undefined),
      };
      // A status change to anything but 'revoked' goes to the database as one
      // conditional UPDATE; this stand-in applies it as SQLite would.
      mockDb
        .getAdapter()
        .execute.mockImplementation(async (sql: string, params: any[]) => {
          if (
            /^UPDATE broadcast_devices SET status = \?, updated_at = \? WHERE id = \? AND status != \?$/.test(
              sql
            )
          ) {
            if (params[2] !== row.id || row.status === params[3]) {
              return { changes: 0 };
            }
            row.status = params[0];
            return { changes: 1 };
          }
          return { changes: 0 };
        });
      (deviceManager as any).deviceModel = deviceModel;
      (deviceManager as any).deviceEventModel = deviceEventModel;
      return { row, deviceModel, deviceEventModel };
    }

    it('refuses a status change that loses the race to a revoke, and writes nothing', async () => {
      // The PATCH read the row while it was still active; a DELETE revoked it
      // before the PATCH wrote. Both reads of this request see 'active'.
      const { row, deviceModel, deviceEventModel } = storedRow('revoked');
      deviceModel.getById.mockImplementation(async () => ({
        ...row,
        status: 'active',
      }));

      const attempt = deviceManager.updateDevice(deviceId, {
        name: 'Renamed',
        status: 'active',
      });

      await expect(attempt).rejects.toBeInstanceOf(DeviceRevokedError);
      expect(row.status).toBe('revoked');
      expect(row.name).toBe('Council Chamber');
      expect(deviceModel.update).not.toHaveBeenCalled();
      expect(deviceEventModel.create).not.toHaveBeenCalled();
    });

    it.each(['active', 'enrolled', 'suspended', 'decommissioned'] as const)(
      'refuses to change the status to %s and leaves the row revoked',
      async (status) => {
        const { row, deviceModel, deviceEventModel } = storedRow('revoked');

        const attempt = deviceManager.updateDevice(deviceId, { status });

        await expect(attempt).rejects.toBeInstanceOf(DeviceRevokedError);
        await expect(attempt).rejects.toMatchObject({
          name: 'DeviceRevokedError',
          code: 'DEVICE_REVOKED',
          deviceId,
        });
        expect(row.status).toBe('revoked');
        expect(deviceModel.update).not.toHaveBeenCalled();
        expect(deviceEventModel.create).not.toHaveBeenCalled();
      }
    );

    it('writes nothing at all when a status change rides along with other fields', async () => {
      const { row, deviceModel } = storedRow('revoked');

      await expect(
        deviceManager.updateDevice(deviceId, {
          name: 'Renamed',
          status: 'active',
        })
      ).rejects.toBeInstanceOf(DeviceRevokedError);

      expect(row.status).toBe('revoked');
      expect(row.name).toBe('Council Chamber');
      expect(deviceModel.update).not.toHaveBeenCalled();
    });

    it('does not answer with a message the PATCH route would read as 404', async () => {
      storedRow('revoked');

      const error: Error = await deviceManager
        .updateDevice(deviceId, { status: 'active' })
        .then(
          () => {
            throw new Error('expected updateDevice to refuse');
          },
          (e) => e
        );

      // api/devices.ts maps any message containing 'not found' to 404.
      expect(error.message).not.toContain('not found');
      expect(error.message).toContain('revoked');
    });

    it('still renames a revoked device (a name-only update succeeds)', async () => {
      const { row, deviceModel, deviceEventModel } = storedRow('revoked');

      const result = await deviceManager.updateDevice(deviceId, {
        name: 'Old box (revoked)',
      });

      expect(result.name).toBe('Old box (revoked)');
      expect(result.status).toBe('revoked');
      expect(row.status).toBe('revoked');
      expect(deviceModel.update).toHaveBeenCalledWith(deviceId, {
        name: 'Old box (revoked)',
      });
      expect(deviceEventModel.create).toHaveBeenCalledTimes(1);
    });

    it('accepts an update that repeats the status revoked', async () => {
      const { row } = storedRow('revoked');

      const result = await deviceManager.updateDevice(deviceId, {
        roomLocation: 'Storage',
        status: 'revoked',
      });

      expect(result.status).toBe('revoked');
      expect(row.roomLocation).toBe('Storage');
    });

    it('leaves status changes of devices that are not revoked alone', async () => {
      // Suspend is a pause, not a security action: it can be lifted.
      const { row } = storedRow('suspended');

      const result = await deviceManager.updateDevice(deviceId, {
        status: 'active',
      });

      expect(result.status).toBe('active');
      expect(row.status).toBe('active');
    });

    it('can still revoke a device through an update', async () => {
      const { row } = storedRow('active');

      await deviceManager.updateDevice(deviceId, { status: 'revoked' });

      expect(row.status).toBe('revoked');
    });
  });

  // A revoked device is not offered a new enrollment code: registering with
  // it would consume the code and answer 201 with a token the gate refuses on
  // every use. The way back is a new device (enrollDevice).
  describe('regenerateEnrollmentCode on a revoked device', () => {
    it('throws DeviceRevokedError and neither deletes nor creates a code', async () => {
      (deviceManager as any).deviceModel = {
        getById: vi.fn().mockResolvedValue({
          id: 'device-id',
          deviceUuid: 'test-uuid',
          status: 'revoked',
        }),
      };
      const enrollmentCodeModel = {
        deleteAllByDeviceUuid: vi.fn().mockResolvedValue(1),
        findByDeviceUuid: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(undefined),
      };
      (deviceManager as any).enrollmentCodeModel = enrollmentCodeModel;

      const attempt = deviceManager.regenerateEnrollmentCode('device-id', {});

      await expect(attempt).rejects.toBeInstanceOf(DeviceRevokedError);
      await expect(attempt).rejects.toMatchObject({
        code: 'DEVICE_REVOKED',
        deviceId: 'device-id',
      });
      expect(enrollmentCodeModel.deleteAllByDeviceUuid).not.toHaveBeenCalled();
      expect(enrollmentCodeModel.create).not.toHaveBeenCalled();
    });

    it('still issues a code for a device that is not revoked', async () => {
      (deviceManager as any).deviceModel = {
        getById: vi.fn().mockResolvedValue({
          id: 'device-id',
          deviceUuid: 'test-uuid',
          status: 'suspended',
        }),
      };
      const enrollmentCodeModel = {
        deleteAllByDeviceUuid: vi.fn().mockResolvedValue(1),
        findByDeviceUuid: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(undefined),
      };
      (deviceManager as any).enrollmentCodeModel = enrollmentCodeModel;

      const result = await deviceManager.regenerateEnrollmentCode(
        'device-id',
        {}
      );

      expect(result.deviceUuid).toBe('test-uuid');
      expect(enrollmentCodeModel.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('recordDeviceEvent', () => {
    it('inserts one event row with the given type and data', async () => {
      const execute = mockDb.getAdapter().execute;

      await deviceManager.recordDeviceEvent(
        'device-id',
        'device.token_issued',
        {
          expiresAt: '2027-03-30T10:00:00.000Z',
          reissue: false,
        }
      );

      expect(execute).toHaveBeenCalledTimes(1);
      const [sql, params] = execute.mock.calls[0];
      expect(sql).toContain('INSERT INTO broadcast_device_events');
      const [id, deviceId, eventType, eventData, createdAt] = params;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(deviceId).toBe('device-id');
      expect(eventType).toBe('device.token_issued');
      expect(JSON.parse(eventData)).toEqual({
        expiresAt: '2027-03-30T10:00:00.000Z',
        reissue: false,
      });
      expect(Number.isNaN(Date.parse(createdAt))).toBe(false);
    });

    it('gives every event its own id', async () => {
      const execute = mockDb.getAdapter().execute;

      await deviceManager.recordDeviceEvent('device-id', 'a.b', {});
      await deviceManager.recordDeviceEvent('device-id', 'a.b', {});

      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[0][1][0]).not.toBe(execute.mock.calls[1][1][0]);
    });

    it('lets a failing insert reach the caller', async () => {
      mockDb
        .getAdapter()
        .execute.mockRejectedValueOnce(new Error('database is locked'));

      await expect(
        deviceManager.recordDeviceEvent('device-id', 'a.b', {})
      ).rejects.toThrow('database is locked');
    });
  });

  describe('revokeDevice', () => {
    it('should revoke a device', async () => {
      const deviceId = 'device-id';

      const mockDeviceModel = {
        getById: vi.fn().mockResolvedValue({
          id: deviceId,
          deviceUuid: 'test-uuid',
          name: 'Test Device',
          status: 'active',
          capabilities: {},
          config: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        update: vi.fn().mockResolvedValue({
          id: deviceId,
          status: 'revoked',
        }),
      };

      (deviceManager as any).deviceModel = mockDeviceModel;

      await deviceManager.revokeDevice(deviceId);

      expect(mockDeviceModel.update).toHaveBeenCalledWith(deviceId, {
        status: 'revoked',
      });
    });
  });

  describe('listDevices', () => {
    it('should list devices with filters', async () => {
      const filters = { status: 'active' };

      const mockDeviceModel = {
        list: vi.fn().mockResolvedValue([
          {
            id: 'device-1',
            deviceUuid: 'uuid-1',
            name: 'Device 1',
            status: 'active',
            capabilities: {},
            config: {},
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: 'device-2',
            deviceUuid: 'uuid-2',
            name: 'Device 2',
            status: 'active',
            capabilities: {},
            config: {},
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      };

      (deviceManager as any).deviceModel = mockDeviceModel;

      const result = await deviceManager.listDevices(filters);

      expect(result).toHaveLength(2);
      expect(mockDeviceModel.list).toHaveBeenCalledWith(filters);
    });
  });
});
