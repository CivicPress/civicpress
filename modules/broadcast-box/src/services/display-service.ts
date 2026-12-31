/**
 * The room screen (a box's HDMI output), as managed in CivicPress.
 *
 * Holds the town default and each box's own choices, works out what each box
 * should show, numbers every change of that result, and gets it to the box
 * (`display.apply`): at once when something changes, and again when the box
 * connects or reports an older number than ours.
 *
 * A box without the `display` capability is never sent anything.
 */

import { coreInfo, coreWarn } from '@civicpress/core';
import type {
  DisplayImage,
  DisplayScope,
  DisplaySettingsModel,
  DisplaySettingsRow,
} from '../models/display-settings.js';
import type { BroadcastDevice } from '../types/index.js';
import type { DeviceManager } from './device-manager.js';
import type { DeviceConnectionTracker } from './device-connection-tracker.js';
import type {
  CommandResponse,
  DeviceCommandService,
} from './device-command-service.js';
import {
  defaultDisplayLanguage,
  deviceSettings,
  displayCapability,
  effectiveDisplay,
  isRevision,
  nextRevision,
  parseDisplayStatus,
  parseOverrides,
  parseTownSettings,
  townSettings,
  DisplayValidationError,
  type DeviceDisplayStatus,
  type DisplayLanguage,
  type DisplayOverrides,
  type EffectiveDisplay,
  type TownDisplaySettings,
} from './display-settings.js';
import {
  processDisplayImage,
  type DisplayImageStore,
} from './display-image.js';

/** Settings the box did not confirm are sent again at most this often. */
export const DISPLAY_RESEND_INTERVAL_MS = 60_000;

/** The organization of a single-town install (see DeviceManager). */
const DEFAULT_ORGANIZATION = 'default';

/** What became of a change just made to one box. */
export type DisplayDelivery = 'applied' | 'not_connected' | 'not_confirmed';

export interface TownDisplayView {
  settings: TownDisplaySettings;
  image: DisplayImage | null;
  updated_by: string | null;
  updated_at: string | null;
}

export interface DeviceDisplayView {
  /** False: this box has no room screen feature; nothing else applies. */
  supported: boolean;
  connected: boolean;
  enabled: boolean;
  /** Only what this box replaces. */
  overrides: DisplayOverrides;
  /** This box's own image; null = it uses the town's. */
  image: DisplayImage | null;
  effective: EffectiveDisplay;
  revision: number;
  applied_revision: number;
  /** The box has confirmed the current settings. */
  applied: boolean;
  /** The last report on this connection; null when there is none. */
  status: DeviceDisplayStatus | null;
  updated_by: string | null;
  updated_at: string | null;
}

export interface DisplayServiceDeps {
  settings: DisplaySettingsModel;
  images: DisplayImageStore;
  devices: Pick<DeviceManager, 'getDevice' | 'listDevices' | 'updateDevice'>;
  tracker: Pick<
    DeviceConnectionTracker,
    'isConnected' | 'getConnectionState' | 'setDisplay'
  >;
  commands: Pick<DeviceCommandService, 'executeCommand'>;
  /** The town's language when the town default does not name one. */
  language?: () => DisplayLanguage;
  now?: () => number;
}

interface Synced {
  row: DisplaySettingsRow;
  effective: EffectiveDisplay;
}

export class DisplayService {
  /** Changes run one after the other: numbers and image files stay right. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Device id -> when `display.apply` was last sent to it. */
  private lastSent = new Map<string, number>();

  constructor(private deps: DisplayServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // -- Town default -----------------------------------------------------------

  private async town(
    organizationId: string
  ): Promise<{ settings: TownDisplaySettings; image: DisplayImage | null }> {
    const row = await this.deps.settings.get('organization', organizationId);
    return {
      settings: townSettings(
        row?.settings,
        this.deps.language?.() ?? defaultDisplayLanguage()
      ),
      image: row?.image ?? null,
    };
  }

  async getDefaults(): Promise<TownDisplayView> {
    const row = await this.deps.settings.get(
      'organization',
      DEFAULT_ORGANIZATION
    );
    return {
      ...(await this.town(DEFAULT_ORGANIZATION)),
      updated_by: row?.updatedBy ?? null,
      updated_at: row?.updatedAt ?? null,
    };
  }

  /** Change the town default. Values left out keep what they were. */
  async updateDefaults(input: unknown, by: string): Promise<TownDisplayView> {
    const patch = parseTownSettings(input);
    await this.change('organization', DEFAULT_ORGANIZATION, by, (row) => {
      const before = row.settings as DisplayOverrides;
      row.settings = {
        ...before,
        ...patch,
        ...(patch.widgets
          ? { widgets: { ...before.widgets, ...patch.widgets } }
          : {}),
      };
    });
    await this.pushToBoxes();
    return this.getDefaults();
  }

  async setDefaultImage(upload: Buffer, by: string): Promise<TownDisplayView> {
    await this.storeImage('organization', DEFAULT_ORGANIZATION, upload, by);
    await this.pushToBoxes();
    return this.getDefaults();
  }

  async removeDefaultImage(by: string): Promise<TownDisplayView> {
    await this.change('organization', DEFAULT_ORGANIZATION, by, (row) => {
      row.image = null;
    });
    await this.pushToBoxes();
    return this.getDefaults();
  }

  /**
   * A town default changed: renumber the boxes whose result is different and
   * send it to those connected. Not waited for: one box that does not answer
   * must not hold up the page.
   */
  private async pushToBoxes(): Promise<void> {
    const devices = await this.deps.devices.listDevices({
      organizationId: DEFAULT_ORGANIZATION,
    });
    for (const device of devices) {
      if (!isInUse(device) || !this.isSupported(device)) continue;
      const before = await this.deps.settings.get('device', device.id);
      const { row } = await this.sync(device);
      if (row.revision === before?.revision) continue;
      void this.send(device).catch((error: unknown) =>
        this.warn('Room screen settings could not be sent', device.id, error)
      );
    }
  }

  // -- One box ----------------------------------------------------------------

  /** Does this box have the feature? What it said last counts. */
  isSupported(device: BroadcastDevice): boolean {
    const live = this.deps.tracker.getConnectionState(
      device.id
    )?.displayCapability;
    return (live ?? displayCapability(device.capabilities)) >= 1;
  }

  async getDevice(device: BroadcastDevice): Promise<DeviceDisplayView> {
    const supported = this.isSupported(device);
    const { row, effective } = supported
      ? await this.sync(device)
      : await this.compute(device);
    const own = deviceSettings(row.settings);
    const connected = this.deps.tracker.isConnected(device.id);
    return {
      supported,
      connected,
      enabled: own.enabled,
      overrides: own.overrides,
      image: row.image,
      effective,
      revision: row.revision,
      applied_revision: row.appliedRevision,
      applied: row.revision > 0 && row.appliedRevision >= row.revision,
      status: this.deps.tracker.getConnectionState(device.id)?.display ?? null,
      updated_by: row.updatedBy,
      updated_at: row.updatedAt,
    };
  }

  /**
   * Change one box: `enabled`, and/or `overrides`, which replaces all of the
   * box's own choices at once ({} = follow the town default in everything).
   */
  async updateDevice(
    device: BroadcastDevice,
    input: { enabled?: unknown; overrides?: unknown },
    by: string
  ): Promise<DisplayDelivery> {
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw new DisplayValidationError('enabled must be true or false');
    }
    const overrides =
      input.overrides === undefined
        ? undefined
        : parseOverrides(input.overrides);
    await this.change('device', device.id, by, (row) => {
      const own = deviceSettings(row.settings);
      row.settings = {
        enabled: input.enabled ?? own.enabled,
        overrides: overrides ?? own.overrides,
      };
    });
    return this.send(device);
  }

  async setDeviceImage(
    device: BroadcastDevice,
    upload: Buffer,
    by: string
  ): Promise<DisplayDelivery> {
    await this.storeImage('device', device.id, upload, by);
    return this.send(device);
  }

  /** Go back to the town's image. */
  async removeDeviceImage(
    device: BroadcastDevice,
    by: string
  ): Promise<DisplayDelivery> {
    await this.change('device', device.id, by, (row) => {
      row.image = null;
    });
    return this.send(device);
  }

  // -- Images -----------------------------------------------------------------

  /** The town's image, or the one this box shows; null when there is none. */
  async readImage(
    device?: BroadcastDevice
  ): Promise<{ data: Buffer; image: DisplayImage } | null> {
    const image = device
      ? (await this.compute(device)).effective.image
      : (await this.town(DEFAULT_ORGANIZATION)).image;
    if (!image) return null;
    const data = await this.deps.images.read(image.sha256);
    return data ? { data, image } : null;
  }

  /**
   * The image a box asks for by hash: only the one it should be showing now.
   * Anything else is null, whatever the reason.
   */
  async readImageForBox(
    deviceId: string,
    sha256: string
  ): Promise<{ data: Buffer; image: DisplayImage } | null> {
    const device = await this.deps.devices.getDevice(deviceId);
    if (!device) return null;
    const { image } = (await this.compute(device)).effective;
    if (!image || image.sha256 !== sha256) return null;
    const data = await this.deps.images.read(sha256);
    if (!data) {
      this.warn('The room screen image is missing on disk', deviceId, sha256);
      return null;
    }
    return { data, image };
  }

  private async storeImage(
    scope: DisplayScope,
    scopeId: string,
    upload: Buffer,
    by: string
  ): Promise<void> {
    const { data, image } = await processDisplayImage(upload);
    await this.change(scope, scopeId, by, async (row) => {
      await this.deps.images.write(image.sha256, data);
      row.image = image;
    });
  }

  // -- Rows and numbers -------------------------------------------------------

  /** Edit one row, then drop the image file nobody uses any more. */
  private change(
    scope: DisplayScope,
    scopeId: string,
    by: string,
    edit: (row: DisplaySettingsRow) => void | Promise<void>
  ): Promise<void> {
    return this.exclusive(async () => {
      const row =
        (await this.deps.settings.get(scope, scopeId)) ??
        emptyRow(scope, scopeId);
      const oldImage = row.image?.sha256;
      await edit(row);
      const now = this.now();
      row.updatedBy = by;
      row.updatedAt = new Date(now).toISOString();
      if (scope === 'organization') {
        row.revision = nextRevision(row.revision, now);
      }
      await this.deps.settings.save(row);
      coreInfo('Room screen settings changed', {
        operation: 'broadcast-box:display:changed',
        scope,
        scopeId,
        by,
      });
      if (oldImage && oldImage !== row.image?.sha256) {
        try {
          if (!(await this.deps.settings.isImageUsed(oldImage))) {
            await this.deps.images.remove(oldImage);
          }
        } catch (error) {
          this.warn('An old room screen image was not removed', scopeId, error);
        }
      }
    });
  }

  /** The box's row (as stored, or empty) and its merged result. */
  private async compute(device: BroadcastDevice): Promise<Synced> {
    const row =
      (await this.deps.settings.get('device', device.id)) ??
      emptyRow('device', device.id);
    const effective = effectiveDisplay(
      await this.town(device.organizationId || DEFAULT_ORGANIZATION),
      { ...deviceSettings(row.settings), image: row.image }
    );
    return { row, effective };
  }

  /**
   * Bring the box's number up to date: a new one when its result changed
   * since the last look, whatever changed it. `reported` is what the box
   * says it applied. When that is ahead of us (the box was enrolled again, or
   * our database went back in time) the number moves past it, because the box
   * ignores anything lower.
   */
  private sync(device: BroadcastDevice, reported?: number): Promise<Synced> {
    return this.exclusive(async () => {
      const { row, effective } = await this.compute(device);
      const json = JSON.stringify(effective);
      let dirty = false;
      if (row.effective !== json) {
        row.revision = nextRevision(row.revision, this.now());
        row.effective = json;
        dirty = true;
      }
      if (reported !== undefined) {
        if (reported > row.revision) {
          row.revision = nextRevision(reported, this.now());
          dirty = true;
        }
        if (row.appliedRevision !== reported) {
          row.appliedRevision = reported;
          dirty = true;
        }
      }
      if (dirty) await this.deps.settings.save(row);
      return { row, effective };
    });
  }

  // -- The box's side of the conversation -------------------------------------

  /**
   * Send the current settings. A box that is not connected gets them when it
   * connects; one that does not confirm, with a later status report.
   */
  private async send(device: BroadcastDevice): Promise<DisplayDelivery> {
    if (
      !this.isSupported(device) ||
      !this.deps.tracker.isConnected(device.id)
    ) {
      // Not sent yet, so sending it on connect is not a repeat: the limit on
      // repeats must not hold it back.
      this.lastSent.delete(device.id);
      return 'not_connected';
    }
    this.lastSent.set(device.id, this.now());
    // Read last, so what goes out is the newest there is.
    const { row, effective } = await this.sync(device);
    const response = await this.deps.commands.executeCommand({
      deviceId: device.deviceUuid,
      action: 'display.apply',
      payload: { revision: row.revision, ...effective },
      source: { type: 'api' },
    });
    const applied = appliedRevisionOf(response);
    if (applied === null) return 'not_confirmed';
    await this.sync(device, applied);
    return applied >= row.revision ? 'applied' : 'not_confirmed';
  }

  /** Again, but only when the box is behind and not too soon. */
  private async resendIfBehind(
    device: BroadcastDevice,
    row: DisplaySettingsRow
  ): Promise<void> {
    if (row.appliedRevision >= row.revision) return;
    const last = this.lastSent.get(device.id);
    if (last !== undefined && this.now() - last < DISPLAY_RESEND_INTERVAL_MS) {
      return;
    }
    await this.send(device);
  }

  /**
   * `device.connected`: whether the box has a room screen, and whether its
   * settings are current. A capabilities object without `display` says no.
   */
  async onConnected(deviceId: string, body: unknown): Promise<void> {
    const { capabilities } = (body ?? {}) as { capabilities?: unknown };
    await this.onReport(
      deviceId,
      body,
      capabilities && typeof capabilities === 'object'
        ? displayCapability(capabilities)
        : undefined
    );
  }

  /** A status report. It need not repeat the capabilities. */
  async onStatus(deviceId: string, body: unknown): Promise<void> {
    const { capabilities } = (body ?? {}) as { capabilities?: unknown };
    await this.onReport(
      deviceId,
      body,
      capabilities &&
        typeof capabilities === 'object' &&
        'display' in capabilities
        ? displayCapability(capabilities)
        : undefined
    );
  }

  private async onReport(
    deviceId: string,
    body: unknown,
    capability: number | undefined
  ): Promise<void> {
    const status =
      parseDisplayStatus((body as { display?: unknown } | null)?.display) ??
      undefined;
    this.deps.tracker.setDisplay(deviceId, { capability, status });
    const device = await this.deps.devices.getDevice(deviceId);
    if (!device || !isInUse(device)) return;

    // Kept with the device so the page knows while the box is offline.
    // Compared on every report: another writer of the capabilities can have
    // put an older copy back.
    const heard =
      this.deps.tracker.getConnectionState(deviceId)?.displayCapability;
    if (
      heard !== undefined &&
      heard !== displayCapability(device.capabilities)
    ) {
      await this.deps.devices.updateDevice(deviceId, {
        capabilities: { display: heard },
      });
    }

    if (!this.isSupported(device)) return;
    const { row } = await this.sync(device, status?.applied_revision);
    await this.resendIfBehind(device, row);
  }

  private warn(message: string, id: string, error: unknown): void {
    coreWarn(message, {
      operation: 'broadcast-box:display:warning',
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Retired boxes keep their row but get nothing. */
export function isInUse(device: Pick<BroadcastDevice, 'status'>): boolean {
  return device.status !== 'revoked' && device.status !== 'decommissioned';
}

function emptyRow(scope: DisplayScope, scopeId: string): DisplaySettingsRow {
  return {
    scope,
    scopeId,
    settings: {},
    image: null,
    revision: 0,
    effective: null,
    appliedRevision: 0,
    updatedBy: null,
    updatedAt: null,
  };
}

/** `applied_revision` of a success ack; null when it was not confirmed. */
function appliedRevisionOf(response: CommandResponse): number | null {
  if (!response?.success) return null;
  const applied = (
    response.ack?.payload as { applied_revision?: unknown } | undefined
  )?.applied_revision;
  return isRevision(applied) ? applied : null;
}
