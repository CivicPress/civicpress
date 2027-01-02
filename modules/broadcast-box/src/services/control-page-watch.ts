/**
 * What the boxes report about their control page over time: the last known
 * address is kept for when CivicPress loses the box, and the operators are
 * told of many wrong PINs and of a page that stays closed.
 */

import { coreWarn } from '@civicpress/core';
import type { BroadcastDevice, LastControl } from '../types/index.js';
import type { ControlPageStatus } from './control-page.js';
import type { DeviceManager } from './device-manager.js';
import {
  controlPageNotOpenKey,
  type BroadcastBoxAlerts,
} from './operator-alerts.js';

/** The box tries again every 30 s, and has no network address at first. */
const NOT_OPEN_MS = 120_000;
/** Without a report for this long, the count starts again. */
const REPORT_BREAK_MS = 90_000;

export class ControlPageWatch {
  /** As stored, so that a report that changes nothing writes nothing. */
  private readonly last = new Map<string, LastControl | null>();
  private readonly notOpen = new Map<string, { since: number; at: number }>();

  constructor(
    private readonly devices: Pick<
      DeviceManager,
      'getDevice' | 'setLastControl'
    >,
    private readonly alerts: () => Pick<
      BroadcastBoxAlerts,
      'controlPageWrongPins' | 'controlPageNotOpen' | 'dismissKey'
    >,
    private readonly now: () => number = Date.now
  ) {}

  /** A report came in. Never throws. */
  async note(id: string, control: ControlPageStatus): Promise<void> {
    try {
      const device = await this.devices.getDevice(id);
      if (!device) return;
      // No await from here to `set`: two reports never mix.
      const before = this.last.has(id)
        ? this.last.get(id)!
        : (device.lastControl ?? null);
      const notOpen =
        control.enabled &&
        !control.running &&
        (before?.notOpen === true || this.closedForLong(id));
      if (!control.enabled || control.running) this.notOpen.delete(id);
      const after: LastControl | null = control.enabled
        ? {
            running: control.running,
            port: control.port,
            addresses: control.addresses,
            wrongPins: control.wrong_pins,
            notOpen,
          }
        : null;
      this.last.set(id, after);
      await this.tell(device, before, after, control.error);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await this.devices.setLastControl(id, after);
      }
    } catch (error) {
      coreWarn('Report about the control page not handled', {
        operation: 'broadcast-box:control-page-watch',
        deviceId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private closedForLong(id: string): boolean {
    const now = this.now();
    const seen = this.notOpen.get(id);
    const since = seen && now - seen.at <= REPORT_BREAK_MS ? seen.since : now;
    this.notOpen.set(id, { since, at: now });
    return now - since >= NOT_OPEN_MS;
  }

  /**
   * Each alert once, when it begins: a report that repeats it does not bring
   * back a dismissed one. The one of wrong PINs stays until somebody reads it.
   */
  private async tell(
    device: BroadcastDevice,
    before: LastControl | null,
    after: LastControl | null,
    error: string | null
  ): Promise<void> {
    const input = { deviceId: device.id, label: device.name };
    if (after?.wrongPins && !before?.wrongPins) {
      await this.alerts().controlPageWrongPins(input);
    }
    if (after?.notOpen && !before?.notOpen) {
      await this.alerts().controlPageNotOpen({ ...input, error });
    } else if (before?.notOpen && !after?.notOpen) {
      await this.alerts().dismissKey(controlPageNotOpenKey(device.id));
    }
  }
}
