/**
 * Device Manager Service
 *
 * Manages Broadcast Box device lifecycle: enrollment, registration, configuration, revocation
 */

import type { Logger, DatabaseService } from '@civicpress/core';
import { coreInfo, coreWarn, coreError } from '@civicpress/core';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import { DeviceModel } from '../models/device.js';
import { DeviceEventModel } from '../models/device-event.js';
import { EnrollmentCodeModel } from '../models/enrollment-code.js';
import type {
  BroadcastDevice,
  DeviceStatus,
  DeviceCapabilities,
  DeviceConfig,
  ActiveSources,
  PiPConfiguration,
  CreateDeviceRequest,
  UpdateDeviceRequest,
  LastControl,
} from '../types/index.js';

/**
 * Thrown by `updateDevice` when it is asked to move a revoked device to any
 * other status, and by `regenerateEnrollmentCode` for a revoked device.
 * 'revoked' is final: every unexpired token of a device is refused only
 * because its row is revoked, so switching the row back on would revive all
 * of them at once. The way back for the hardware is a new enrollment, which
 * creates a new device row. Callers answer 409 `DEVICE_REVOKED`.
 */
export class DeviceRevokedError extends Error {
  public readonly code = 'DEVICE_REVOKED';

  constructor(
    public readonly deviceId: string,
    message = `Device ${deviceId} is revoked; its status cannot be changed (enroll the hardware again as a new device)`
  ) {
    super(message);
    this.name = 'DeviceRevokedError';
  }
}

export class DeviceManager {
  private deviceModel: DeviceModel;
  private deviceEventModel: DeviceEventModel;
  private enrollmentCodeModel: EnrollmentCodeModel;

  // Enrollment code expiration (15 minutes)
  private readonly ENROLLMENT_EXPIRY_MINUTES = 15;

  /** Called after a device is revoked (P2: close its open sockets). */
  private revocationListeners: Array<
    (device: { id: string; deviceUuid: string }) => void
  > = [];

  constructor(
    private db: DatabaseService,
    private logger: Logger
  ) {
    this.deviceModel = new DeviceModel(db, logger);
    this.deviceEventModel = new DeviceEventModel(db, logger);
    this.enrollmentCodeModel = new EnrollmentCodeModel(db, logger);
  }

  /**
   * Enroll a new device (generate enrollment code and device UUID)
   * This is the first step before device registration
   */
  async enrollDevice(data: {
    name: string;
    roomLocation?: string;
    organizationId?: string;
    createdByUserId?: number | null;
    ipAddress?: string | null;
  }): Promise<{
    deviceUuid: string;
    enrollmentCode: string;
    expiresAt: Date;
  }> {
    // Generate device UUID (this is what the device will use to identify itself)
    const deviceUuid = uuidv4();

    // Generate enrollment code (short-lived code for initial registration)
    // Format: 12-character alphanumeric code (grouped as XXXX-XXXX-XXXX)
    const enrollmentCode = this.generateEnrollmentCode();

    // Hash the enrollment code before storing
    const bcrypt = await import('bcrypt');
    const saltRounds = 12;
    const enrollmentCodeHash = await bcrypt.hash(enrollmentCode, saltRounds);

    // Calculate expiration time (15 minutes from now)
    const expiresAt = new Date();
    expiresAt.setMinutes(
      expiresAt.getMinutes() + this.ENROLLMENT_EXPIRY_MINUTES
    );

    // Store enrollment code in database
    const enrollmentId = uuidv4();
    await this.enrollmentCodeModel.create({
      id: enrollmentId,
      deviceUuid,
      enrollmentCodeHash,
      expiresAt,
      createdByUserId: data.createdByUserId || null,
      ipAddress: data.ipAddress || null,
    });

    coreInfo('Device enrolled', {
      operation: 'broadcast-box:device:enrolled',
      deviceUuid,
      enrollmentId,
      name: data.name,
      expiresAt: expiresAt.toISOString(),
    });

    return {
      deviceUuid,
      enrollmentCode,
      expiresAt,
    };
  }

  /**
   * Register a device (first connection after enrollment)
   */
  async registerDevice(
    data: CreateDeviceRequest & {
      enrollmentCode: string;
      registrationIp?: string | null;
    }
  ): Promise<BroadcastDevice> {
    // Validate enrollment code
    // Find the enrollment code by matching the provided code against stored
    // hashes, then require the caller's deviceUuid to MATCH the UUID the code
    // was issued for (FA-BB-004 — an intercepted code must not let a rogue
    // device register first under its own UUID).
    this.logger.debug('Looking up enrollment code for device', {
      operation: 'broadcast-box:device:registration:lookup',
      deviceUuid: data.deviceUuid,
      enrollmentCodeLength: data.enrollmentCode?.length || 0,
      enrollmentCodeFormat: data.enrollmentCode?.substring(0, 20) || 'empty',
    });

    // Try finding by code match first (supports device-provided UUIDs)
    let enrollmentCode = await this.enrollmentCodeModel.findByCode(
      data.enrollmentCode
    );

    // One-time codes (BB-HW-013): only an UNUSED, recent code (findByCode)
    // enrolls a device. The former findByDeviceUuid fallback re-used codes by
    // UUID (incl. already-used ones) and is removed — re-registration requires
    // a freshly issued code (re-pairing), never silent reuse.

    if (!enrollmentCode) {
      this.logger.warn(
        'Device registration failed: no matching enrollment code found',
        {
          operation: 'broadcast-box:device:registration:invalid-code',
          deviceUuid: data.deviceUuid,
          registrationIp: data.registrationIp || 'unknown',
          note: 'No enrollment code matched in database. Make sure you enrolled the device first.',
        }
      );
      throw new Error('Invalid enrollment code');
    }

    this.logger.debug('Enrollment code found', {
      operation: 'broadcast-box:device:registration:code-found',
      enrollmentCodeId: enrollmentCode.id,
      enrollmentDeviceUuid: enrollmentCode.deviceUuid,
      registrationDeviceUuid: data.deviceUuid,
      expiresAt: enrollmentCode.expiresAt.toISOString(),
      usedAt: enrollmentCode.usedAt?.toISOString() || null,
    });

    // FA-BB-004: the one-time code is BOUND to the device UUID it was issued
    // for. Without this check, an intercepted code let an attacker register a
    // rogue device (their own UUID) FIRST, receive the device token, and lock
    // out the real appliance. Same generic error as an unknown code so the
    // response does not reveal that a valid code exists for another UUID.
    if (enrollmentCode.deviceUuid !== data.deviceUuid) {
      coreWarn(
        'Device registration failed: enrollment code is bound to a different device UUID',
        {
          operation: 'broadcast-box:device:registration:uuid-mismatch',
          enrollmentDeviceUuid: enrollmentCode.deviceUuid,
          registrationDeviceUuid: data.deviceUuid,
          registrationIp: data.registrationIp || 'unknown',
        }
      );
      throw new Error('Invalid enrollment code');
    }

    // Check if device UUID already exists FIRST (before expiration check)
    // This allows recovery for existing devices even with expired codes
    const existing = await this.deviceModel.getByDeviceUuid(data.deviceUuid);

    this.logger.debug('Device lookup result', {
      operation: 'broadcast-box:device:registration:device-lookup',
      deviceUuid: data.deviceUuid,
      deviceExists: !!existing,
      deviceId: existing?.id,
      deviceStatus: existing?.status,
      enrollmentCodeUsed: this.enrollmentCodeModel.isUsed(enrollmentCode),
      enrollmentCodeExpired: this.enrollmentCodeModel.isExpired(enrollmentCode),
      enrollmentCodeUsedAt: enrollmentCode.usedAt?.toISOString() || null,
      enrollmentCodeExpiresAt: enrollmentCode.expiresAt.toISOString(),
    });

    if (existing) {
      // Device already exists - verify the enrollment code is valid for re-registration
      // For existing devices, we allow expired codes (recovery path) but still validate the hash
      // Normalize the enrollment code (remove any whitespace, ensure uppercase)
      const normalizedCode = data.enrollmentCode.trim().toUpperCase();

      // Verify the enrollment code matches the stored hash
      const bcrypt = await import('bcrypt');
      const isValid = await bcrypt.compare(
        normalizedCode,
        enrollmentCode.enrollmentCodeHash
      );

      if (!isValid) {
        this.logger.warn(
          'Re-registration attempt with invalid enrollment code',
          {
            operation: 'broadcast-box:device:registration:invalid-code-reuse',
            deviceId: existing.id,
            deviceUuid: existing.deviceUuid,
            registrationIp: data.registrationIp || 'unknown',
            enrollmentCodeId: enrollmentCode.id,
            enrollmentCodeCreatedAt: enrollmentCode.createdAt.toISOString(),
            enrollmentCodeExpiresAt: enrollmentCode.expiresAt.toISOString(),
            enrollmentCodeUsed: this.enrollmentCodeModel.isUsed(enrollmentCode),
            providedCodeLength: normalizedCode.length,
            note: 'The provided enrollment code does not match the stored hash. This could mean: (1) You are using an old code that was regenerated, (2) The code is for a different device, or (3) There is a typo in the code.',
          }
        );
        throw new Error('Invalid enrollment code');
      }

      // One-time, revocable codes (BB-HW-013): re-registration requires a
      // FRESH (unused, non-expired) code — no silent recovery or reuse. A
      // device that lost its token is re-paired with a newly issued code.
      if (this.enrollmentCodeModel.isExpired(enrollmentCode)) {
        coreWarn('Device re-registration failed: enrollment code expired', {
          operation: 'broadcast-box:device:registration:expired-existing',
          deviceId: existing.id,
          deviceUuid: existing.deviceUuid,
          registrationIp: data.registrationIp || 'unknown',
        });
        throw new Error('Enrollment code expired');
      }
      if (this.enrollmentCodeModel.isUsed(enrollmentCode)) {
        coreWarn(
          'Device re-registration failed: enrollment code already used',
          {
            operation:
              'broadcast-box:device:registration:already-used-existing',
            deviceId: existing.id,
            deviceUuid: existing.deviceUuid,
            registrationIp: data.registrationIp || 'unknown',
          }
        );
        throw new Error('Enrollment code already used');
      }

      // Consume the fresh code (one-time) and re-issue a token for the device.
      await this.enrollmentCodeModel.markAsUsed(
        enrollmentCode.id,
        data.registrationIp || null
      );

      // FA-BB-001: a re-pairing with a fresh code may (re)bind the device's
      // manifest-signing key — this is the key-rotation path (a fresh code is
      // operator-issued, so key replacement is operator-sanctioned).
      if (data.publicKey) {
        await this.updateDevicePublicKey(existing.id, data.publicKey);
        existing.publicKey = data.publicKey;
      }

      coreInfo('Device re-registration with a fresh enrollment code', {
        operation: 'broadcast-box:device:registration:re-registration',
        deviceId: existing.id,
        deviceUuid: existing.deviceUuid,
        status: existing.status,
        signingKey: Boolean(data.publicKey),
      });
      return existing;
    }

    // For NEW device registrations, enforce expiration check strictly
    // New devices must register within the 15-minute validity window
    if (this.enrollmentCodeModel.isExpired(enrollmentCode)) {
      coreWarn('Device registration failed: enrollment code expired', {
        operation: 'broadcast-box:device:registration:expired',
        deviceUuid: data.deviceUuid,
        expiresAt: enrollmentCode.expiresAt.toISOString(),
        registrationIp: data.registrationIp || 'unknown',
        note: 'New device registration requires a valid (non-expired) enrollment code. Please generate a new enrollment code.',
      });
      throw new Error('Enrollment code expired');
    }

    // For NEW device registrations, verify the provided enrollment code matches the stored hash
    // Normalize the enrollment code (remove any whitespace, ensure uppercase)
    const normalizedCode = data.enrollmentCode.trim().toUpperCase();

    this.logger.debug('Comparing enrollment code for new device registration', {
      operation: 'broadcast-box:device:registration:code-compare',
      providedCodeLength: normalizedCode.length,
      providedCodeFormat: normalizedCode.substring(0, 20),
      hashLength: enrollmentCode.enrollmentCodeHash.length,
    });

    const bcrypt = await import('bcrypt');
    const isValid = await bcrypt.compare(
      normalizedCode,
      enrollmentCode.enrollmentCodeHash
    );

    if (!isValid) {
      this.logger.warn(
        'Device registration failed: enrollment code hash mismatch',
        {
          operation: 'broadcast-box:device:registration:hash-mismatch',
          deviceUuid: data.deviceUuid,
          registrationIp: data.registrationIp || 'unknown',
          providedCodeLength: normalizedCode.length,
          note: 'The provided enrollment code does not match the stored hash. Check that you are using the correct code from the enrollment step.',
        }
      );
      throw new Error('Invalid enrollment code');
    }

    this.logger.debug('Enrollment code hash verified successfully', {
      operation: 'broadcast-box:device:registration:code-verified',
    });

    // Now check if code is already used (only if device doesn't exist)
    // This prevents reusing a code that was used for a different device
    if (this.enrollmentCodeModel.isUsed(enrollmentCode)) {
      coreWarn('Device registration failed: enrollment code already used', {
        operation: 'broadcast-box:device:registration:already-used',
        deviceUuid: data.deviceUuid,
        usedAt: enrollmentCode.usedAt?.toISOString(),
        registrationIp: data.registrationIp || 'unknown',
        note: 'This enrollment code was already used. Generate a new enrollment code.',
      });
      throw new Error('Enrollment code already used');
    }

    // Create device record FIRST
    const deviceId = uuidv4();
    const device: Omit<BroadcastDevice, 'createdAt' | 'updatedAt'> = {
      id: deviceId,
      organizationId: 'default', // TODO: Get from user context or config
      deviceUuid: data.deviceUuid,
      name: data.name,
      roomLocation: data.roomLocation,
      status: 'enrolled',
      capabilities: data.capabilities || {
        videoSources: [],
        audioSources: [],
        pipSupported: false,
        maxResolution: '1080p',
      },
      config: data.config || {},
      publicKey: data.publicKey,
    };

    let created: BroadcastDevice;
    try {
      created = await this.deviceModel.create(device);
    } catch (createError: any) {
      // If device creation fails, enrollment code remains unused and can be retried
      throw createError;
    }

    // Only mark enrollment code as used AFTER device is successfully created
    // This ensures the code can be reused if device creation fails
    try {
      await this.enrollmentCodeModel.markAsUsed(
        enrollmentCode.id,
        data.registrationIp || null
      );
    } catch (markError: any) {
      // If marking as used fails, log but don't fail registration (device is already created)
      // This is a non-critical operation - the device is registered
      this.logger.warn(
        'Failed to mark enrollment code as used (non-critical)',
        {
          operation: 'broadcast-box:device:registration:mark-used-failed',
          enrollmentCodeId: enrollmentCode.id,
          deviceId: created.id,
          error:
            markError instanceof Error ? markError.message : String(markError),
        }
      );
    }

    // Log device registration event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: created.id,
      eventType: 'device.registered',
      eventData: {
        name: created.name,
        roomLocation: created.roomLocation,
        enrollmentCodeId: enrollmentCode.id,
      },
    });

    coreInfo('Device registered', {
      operation: 'broadcast-box:device:registered',
      deviceId: created.id,
      deviceUuid: created.deviceUuid,
      enrollmentCodeId: enrollmentCode.id,
    });

    return created;
  }

  /**
   * Activate a device (change status from 'enrolled' to 'active')
   * Only activates if enrollment code is still valid (not expired)
   */
  async activateDevice(deviceId: string): Promise<BroadcastDevice> {
    const device = await this.deviceModel.getById(deviceId);
    if (!device) {
      throw new Error(`Device not found: ${deviceId}`);
    }

    if (device.status !== 'enrolled') {
      throw new Error(
        `Device ${deviceId} cannot be activated. Current status: ${device.status}`
      );
    }

    // Verify enrollment code is still valid (not expired) at activation time
    // This ensures devices connect within the validity window
    const enrollmentCode = await this.enrollmentCodeModel.findByDeviceUuid(
      device.deviceUuid
    );
    if (enrollmentCode) {
      if (this.enrollmentCodeModel.isExpired(enrollmentCode)) {
        coreWarn('Device activation failed: enrollment code expired', {
          operation: 'broadcast-box:device:activation:expired',
          deviceId,
          deviceUuid: device.deviceUuid,
          expiresAt: enrollmentCode.expiresAt.toISOString(),
        });
        throw new Error(
          'Enrollment code expired. Device must connect within the validity window.'
        );
      }
    } else {
      // Enrollment code not found - this shouldn't happen for registered devices
      // but we'll allow activation to proceed (device was already registered)
      this.logger.warn(
        'Enrollment code not found during activation (non-critical)',
        {
          operation: 'broadcast-box:device:activation:code-not-found',
          deviceId,
          deviceUuid: device.deviceUuid,
        }
      );
    }

    const updated = await this.deviceModel.update(deviceId, {
      status: 'active',
    });

    // Log activation event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: updated.id,
      eventType: 'device.activated',
      eventData: {
        enrollmentCodeExpiresAt:
          enrollmentCode?.expiresAt.toISOString() || null,
        activatedAt: new Date().toISOString(),
      },
    });

    coreInfo('Device activated', {
      operation: 'broadcast-box:device:activated',
      deviceId: updated.id,
      deviceUuid: updated.deviceUuid,
    });

    return updated;
  }

  /** Log a refused status change of a revoked device; the error to throw. */
  private refuseStatusChangeOfRevoked(
    deviceId: string,
    requestedStatus: string
  ): DeviceRevokedError {
    coreWarn(
      `Status change refused: device ${deviceId.slice(0, 8)} is revoked, and revoked is final`,
      {
        operation: 'broadcast-box:device:update:revoked-is-final',
        deviceId,
        requestedStatus,
      }
    );
    return new DeviceRevokedError(deviceId);
  }

  /**
   * Update device configuration
   *
   * 'revoked' is final: a status change away from 'revoked' throws
   * `DeviceRevokedError` and writes nothing, also when the device is revoked
   * between this method's read and its write. Every other field of a revoked
   * device (name, room, config, ...) stays editable.
   */
  async updateDevice(
    deviceId: string,
    updates: UpdateDeviceRequest
  ): Promise<BroadcastDevice> {
    const device = await this.deviceModel.getById(deviceId);
    if (!device) {
      throw new Error(`Device not found: ${deviceId}`);
    }

    if (
      device.status === 'revoked' &&
      updates.status !== undefined &&
      updates.status !== 'revoked'
    ) {
      throw this.refuseStatusChangeOfRevoked(device.id, updates.status);
    }

    const updateData: Partial<{
      name: string;
      roomLocation: string;
      status: DeviceStatus;
      capabilities: DeviceCapabilities;
      config: DeviceConfig;
      activeSources: ActiveSources;
      pipConfig: PiPConfiguration;
    }> = {};

    if (updates.name !== undefined) {
      updateData.name = updates.name;
    }

    if (updates.roomLocation !== undefined) {
      updateData.roomLocation = updates.roomLocation;
    }

    if (updates.status === 'revoked') {
      updateData.status = updates.status;
    } else if (updates.status !== undefined) {
      // The check above read the row; a revoke can land between that read
      // and this write. So any other status is written only where the row is
      // still not revoked, in one statement, and before every other field: a
      // status change that loses that race writes nothing at all.
      const result = await this.db
        .getAdapter()
        .execute(
          'UPDATE broadcast_devices SET status = ?, updated_at = ? WHERE id = ? AND status != ?',
          [updates.status, new Date().toISOString(), deviceId, 'revoked']
        );
      if (result?.changes === 0) {
        if (!(await this.deviceModel.getById(deviceId))) {
          throw new Error(`Device not found: ${deviceId}`);
        }
        throw this.refuseStatusChangeOfRevoked(device.id, updates.status);
      }
    }

    if (updates.config !== undefined) {
      updateData.config = { ...device.config, ...updates.config };
    }

    if (updates.capabilities !== undefined) {
      updateData.capabilities = {
        ...device.capabilities,
        ...updates.capabilities,
      };
    }

    if (updates.activeSources !== undefined) {
      updateData.activeSources = updates.activeSources;
    }

    if (updates.pipConfig !== undefined) {
      updateData.pipConfig = updates.pipConfig;
    }

    const updated = await this.deviceModel.update(deviceId, updateData);
    if (updates.status === 'revoked' && device.status !== 'revoked') {
      this.notifyRevoked(device);
    }

    // Log update event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: updated.id,
      eventType: 'device.updated',
      eventData: {
        fields: Object.keys(updates),
      },
    });

    coreInfo('Device updated', {
      operation: 'broadcast-box:device:updated',
      deviceId: updated.id,
    });

    return updated;
  }

  /**
   * Record one device event (a row in broadcast_device_events). Errors reach
   * the caller; a caller for which the event is secondary catches them.
   */
  async recordDeviceEvent(
    deviceId: string,
    eventType: string,
    eventData: Record<string, unknown>
  ): Promise<void> {
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId,
      eventType,
      eventData,
    });
  }

  /**
   * Run `listener` after every revocation (P2 contract section 4: the
   * device's open sockets are closed with 4003 TOKEN_REVOKED). Returns an
   * unsubscribe function. A listener that throws is logged, never fatal.
   */
  onDeviceRevoked(
    listener: (device: { id: string; deviceUuid: string }) => void
  ): () => void {
    this.revocationListeners.push(listener);
    return () => {
      this.revocationListeners = this.revocationListeners.filter(
        (l) => l !== listener
      );
    };
  }

  /**
   * Revoke a device (change status to 'revoked'). Final: `updateDevice`
   * refuses to change the status of a revoked device. Then the revocation
   * listeners run (its open sockets are closed).
   */
  async revokeDevice(deviceId: string): Promise<void> {
    const device = await this.deviceModel.getById(deviceId);
    if (!device) {
      throw new Error(`Device not found: ${deviceId}`);
    }

    await this.deviceModel.update(deviceId, {
      status: 'revoked',
    });

    // The revocation is in force from here: close the open sockets now,
    // before the bookkeeping below (which may fail on a full disk).
    this.notifyRevoked(device);

    // Log revocation event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: device.id,
      eventType: 'device.revoked',
      eventData: {},
    });

    coreInfo('Device revoked', {
      operation: 'broadcast-box:device:revoked',
      deviceId: device.id,
    });
  }

  /** Run the revocation listeners (each guarded). */
  private notifyRevoked(device: { id: string; deviceUuid: string }): void {
    for (const listener of this.revocationListeners) {
      try {
        listener({ id: device.id, deviceUuid: device.deviceUuid });
      } catch (error) {
        coreWarn('Device revocation listener failed', {
          operation: 'broadcast-box:device:revoked-listener-error',
          deviceId: device.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Suspend a device (change status to 'suspended')
   */
  async suspendDevice(deviceId: string): Promise<BroadcastDevice> {
    const device = await this.deviceModel.getById(deviceId);
    if (!device) {
      throw new Error(`Device not found: ${deviceId}`);
    }

    const updated = await this.deviceModel.update(deviceId, {
      status: 'suspended',
    });

    // Log suspension event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: updated.id,
      eventType: 'device.suspended',
      eventData: {},
    });

    coreInfo('Device suspended', {
      operation: 'broadcast-box:device:suspended',
      deviceId: updated.id,
    });

    return updated;
  }

  /**
   * Permanently decommission a device — a terminal state. Unlike `suspendDevice`
   * (reversible via `activateDevice`), a decommissioned device is retired for good.
   * Closes the `DeviceStatus` gap where `decommissioned` was a defined state with
   * no service method ever transitioning to it.
   */
  async decommissionDevice(deviceId: string): Promise<BroadcastDevice> {
    const device = await this.deviceModel.getById(deviceId);
    if (!device) {
      throw new Error(`Device not found: ${deviceId}`);
    }

    const updated = await this.deviceModel.update(deviceId, {
      status: 'decommissioned',
    });

    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: updated.id,
      eventType: 'device.decommissioned',
      eventData: {},
    });

    coreInfo('Device decommissioned', {
      operation: 'broadcast-box:device:decommissioned',
      deviceId: updated.id,
    });

    return updated;
  }

  /**
   * Update device last seen timestamp
   */
  async updateLastSeen(deviceId: string): Promise<void> {
    await this.deviceModel.update(deviceId, {
      lastSeenAt: new Date(),
    });
  }

  /** Keep what the device last said of its control page; null: forget it. */
  async setLastControl(
    deviceId: string,
    lastControl: LastControl | null
  ): Promise<void> {
    await this.deviceModel.update(deviceId, { lastControl });
  }

  /**
   * List devices with optional filters
   */
  async listDevices(filters?: {
    organizationId?: string;
    status?: DeviceStatus;
    limit?: number;
    offset?: number;
  }): Promise<BroadcastDevice[]> {
    return this.deviceModel.list(filters);
  }

  /**
   * Get device by ID
   */
  /** FA-BB-001: (re)bind the device's manifest-signing public key. */
  private async updateDevicePublicKey(
    deviceId: string,
    publicKey: string
  ): Promise<void> {
    await this.deviceModel.update(deviceId, { publicKey });
  }

  async getDevice(deviceId: string): Promise<BroadcastDevice | null> {
    return this.deviceModel.getById(deviceId);
  }

  /**
   * Get device by device UUID
   */
  async getDeviceByUuid(deviceUuid: string): Promise<BroadcastDevice | null> {
    return this.deviceModel.getByDeviceUuid(deviceUuid);
  }

  /**
   * Get enrollment code status for a device
   * Returns status information (not the actual code, which is hashed)
   */
  async getEnrollmentCodeStatus(deviceUuid: string): Promise<{
    exists: boolean;
    isExpired: boolean;
    isUsed: boolean;
    expiresAt: Date | null;
    createdAt: Date | null;
    usedAt: Date | null;
  }> {
    const enrollmentCode =
      await this.enrollmentCodeModel.findByDeviceUuid(deviceUuid);

    if (!enrollmentCode) {
      return {
        exists: false,
        isExpired: false,
        isUsed: false,
        expiresAt: null,
        createdAt: null,
        usedAt: null,
      };
    }

    return {
      exists: true,
      isExpired: this.enrollmentCodeModel.isExpired(enrollmentCode),
      isUsed: this.enrollmentCodeModel.isUsed(enrollmentCode),
      expiresAt: enrollmentCode.expiresAt,
      createdAt: enrollmentCode.createdAt,
      usedAt: enrollmentCode.usedAt,
    };
  }

  /**
   * Regenerate enrollment code for an existing device
   * This invalidates any previous unused codes for the device
   *
   * A revoked device gets no code (`DeviceRevokedError`): registering with it
   * would only hand the box a token that is refused on every use, because
   * revoked is final. The hardware comes back as a new device.
   */
  async regenerateEnrollmentCode(
    deviceId: string,
    data: {
      createdByUserId?: number | null;
      ipAddress?: string | null;
    }
  ): Promise<{
    deviceUuid: string;
    enrollmentCode: string;
    expiresAt: Date;
  }> {
    // Get the device to ensure it exists and get its UUID
    const device = await this.deviceModel.getById(deviceId);
    if (!device) {
      throw new Error(`Device with ID ${deviceId} not found`);
    }
    if (device.status === 'revoked') {
      coreWarn(
        `Enrollment code refused: device ${device.id.slice(0, 8)} is revoked, and revoked is final`,
        {
          operation: 'broadcast-box:device:enrollment:revoked-is-final',
          deviceId: device.id,
        }
      );
      throw new DeviceRevokedError(
        device.id,
        `Device ${device.id} is revoked; no enrollment code is issued for a revoked device (enroll the hardware again as a new device)`
      );
    }

    // Delete any existing enrollment codes for this device
    // (The database has a UNIQUE constraint on device_uuid, so we must delete all codes)
    const deletedCount = await this.enrollmentCodeModel.deleteAllByDeviceUuid(
      device.deviceUuid
    );
    coreInfo('Deleted existing enrollment codes before regeneration', {
      operation: 'broadcast-box:device:enrollment:delete-before-regenerate',
      deviceId,
      deviceUuid: device.deviceUuid,
      deletedCount,
    });

    // Verify deletion succeeded by checking if any codes still exist
    const existingCode = await this.enrollmentCodeModel.findByDeviceUuid(
      device.deviceUuid
    );
    if (existingCode) {
      coreWarn(
        'Enrollment code still exists after deletion attempt, retrying delete',
        {
          operation: 'broadcast-box:device:enrollment:delete-retry',
          deviceId,
          deviceUuid: device.deviceUuid,
          existingCodeId: existingCode.id,
        }
      );
      // Retry deletion
      await this.enrollmentCodeModel.deleteAllByDeviceUuid(device.deviceUuid);

      // Verify again
      const stillExists = await this.enrollmentCodeModel.findByDeviceUuid(
        device.deviceUuid
      );
      if (stillExists) {
        throw new Error(
          `Failed to delete existing enrollment code for device ${device.deviceUuid}. ` +
            `Code ${stillExists.id} still exists after deletion attempt.`
        );
      }
    }

    // Generate new enrollment code
    const enrollmentCode = this.generateEnrollmentCode();

    // Hash the enrollment code before storing
    const bcrypt = await import('bcrypt');
    const saltRounds = 12;
    const enrollmentCodeHash = await bcrypt.hash(enrollmentCode, saltRounds);

    // Calculate expiration time (15 minutes from now)
    const expiresAt = new Date();
    expiresAt.setMinutes(
      expiresAt.getMinutes() + this.ENROLLMENT_EXPIRY_MINUTES
    );

    // Store enrollment code in database
    const enrollmentId = uuidv4();
    try {
      await this.enrollmentCodeModel.create({
        id: enrollmentId,
        deviceUuid: device.deviceUuid,
        enrollmentCodeHash,
        expiresAt,
        createdByUserId: data.createdByUserId || null,
        ipAddress: data.ipAddress || null,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('UNIQUE constraint')
      ) {
        // Check if a code was created by another process
        const conflictingCode = await this.enrollmentCodeModel.findByDeviceUuid(
          device.deviceUuid
        );
        throw new Error(
          `UNIQUE constraint violation: An enrollment code already exists for device ${device.deviceUuid}. ` +
            `This may indicate a race condition. Existing code ID: ${conflictingCode?.id || 'unknown'}`
        );
      }
      throw error;
    }

    coreInfo('Enrollment code regenerated for existing device', {
      operation: 'broadcast-box:device:enrollment:regenerated',
      deviceId,
      deviceUuid: device.deviceUuid,
      enrollmentId,
      expiresAt: expiresAt.toISOString(),
    });

    return {
      deviceUuid: device.deviceUuid,
      enrollmentCode,
      expiresAt,
    };
  }

  /**
   * Generate enrollment code (12-character alphanumeric, grouped as XXXX-XXXX-XXXX)
   * Uses cryptographically secure random generation
   */
  private generateEnrollmentCode(): string {
    // Exclude confusing characters: 0, O, I, l
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const codeLength = 12;

    // Use crypto.randomBytes for secure random generation
    let code = '';

    // `randomInt` is uniform for any alphabet. `randomBytes(n)[i] % length`
    // is uniform only when the length divides 256 — which 32 does, so this
    // was never biased, but only by the accident of the alphabet's size.
    for (let i = 0; i < codeLength; i++) {
      code += chars[crypto.randomInt(chars.length)];
    }

    // Format as XXXX-XXXX-XXXX for readability
    return `${code.substring(0, 4)}-${code.substring(4, 8)}-${code.substring(8, 12)}`;
  }
}
