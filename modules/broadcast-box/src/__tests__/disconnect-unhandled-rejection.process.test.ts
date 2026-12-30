/**
 * Resilience P0-A (G06 / PP-04), process level: run the REAL built
 * DeviceRoomHandler + DeviceConnectionTracker in a child Node started with
 * `--unhandled-rejections=throw` (Node's default, and the mode that killed
 * the server), with NO process-level safety net installed, and make the
 * disconnect bookkeeping insert fail with SQLITE_FULL. The child must keep
 * running: the handler's own `.catch` is what keeps the rejection from
 * floating. A control run with a deliberately floating rejection shows the
 * child would otherwise die.
 *
 * Uses dist (rebuild broadcast-box before running: `pnpm --filter
 * @civicpress/broadcast-box build`).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = path.resolve(__dirname, '../../dist');
const handlerUrl = pathToFileURL(
  path.join(dist, 'realtime/device-room-handler.js')
).href;
const trackerUrl = pathToFileURL(
  path.join(dist, 'services/device-connection-tracker.js')
).href;

function runChild(body: string) {
  const script = `
    const { createDeviceRoomHandler } = await import(${JSON.stringify(handlerUrl)});
    const { DeviceConnectionTracker } = await import(${JSON.stringify(trackerUrl)});
    const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    const events = { fail: false, create: async () => { if (events.fail) throw full; } };
    const deviceManager = { getDevice: async () => null, updateLastSeen: async () => {} };
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const tracker = new DeviceConnectionTracker(deviceManager, events, quiet);
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', { close() {} });
    events.fail = true;
    const handler = createDeviceRoomHandler({
      logger: quiet,
      connectionTracker: tracker,
      deviceCommandService: { rejectPendingForDevice: () => 0 },
    });
    const disconnect = () => handler.onDisconnect({
      clientId: 'client-A',
      auth: { success: true, clientMetadata: { isDevice: true },
              deviceAuth: { deviceId: 'dev-1', deviceUuid: 'uuid-1' } },
      room: { getState: () => ({ participants: [] }) },
    });
    ${body}
    setTimeout(() => {
      console.log('still-serving connected=' + tracker.isConnected('dev-1'));
      process.exit(0);
    }, 200);
  `;
  return spawnSync(
    process.execPath,
    ['--unhandled-rejections=throw', '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 30_000, cwd: dist }
  );
}

describe.skipIf(!existsSync(handlerUrl.replace('file://', '')))(
  'device disconnect with a failing DB insert (real process)',
  () => {
    it('the process survives and the connection is still unregistered', () => {
      const r = runChild('disconnect();');
      expect(r.status).toBe(0);
      // Logged (with its cause), not thrown.
      expect(r.stderr).toContain('Failed to unregister device connection');
      expect(r.stderr).toContain('SQLITE_FULL');
      expect(r.stdout).toContain('still-serving connected=false');
    });

    it('control: the same failure left floating kills the process', () => {
      const r = runChild(
        "tracker.unregisterConnection('dev-1', 'client-A'); // no .catch"
      );
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain('still-serving');
      expect(r.stderr).toContain('database or disk is full');
    });
  }
);
