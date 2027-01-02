/**
 * What is kept of the boxes' reports about their control page, and the alerts
 * made of them, on the real database, tracker and operator inbox.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { OperatorNotifier } from '@civicpress/core';
import { ControlPageWatch } from '../services/control-page-watch.js';
import { parseControlStatus } from '../services/control-page.js';
import {
  BroadcastBoxAlerts,
  controlPageNotOpenKey,
  controlPageWrongPinsKey,
} from '../services/operator-alerts.js';
import { runMigrationFile } from '../storage/migration-runner.js';
import {
  displayFixture,
  type DisplayFixture,
} from './helpers/display-fixture.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as any;
let f: DisplayFixture;
let inbox: OperatorNotifier;
let watch: ControlPageWatch;
let id: string;
let now: number;

const start = () => {
  watch = new ControlPageWatch(
    f.devices,
    () => new BroadcastBoxAlerts(() => inbox as any),
    () => now
  );
};
const report = async (over: object = {}, afterS = 30) => {
  now += afterS * 1000;
  await watch.note(
    id,
    parseControlStatus({
      enabled: true,
      running: true,
      wrong_pins: false,
      port: 8792,
      addresses: ['192.0.2.7'],
      ...over,
    })!
  );
};
const rows = async (key: string) =>
  (await inbox.list()).notifications.filter(
    (n) => n.dedupeKey === key && n.status !== 'dismissed'
  );
const kept = async () => (await f.devices.getDevice(id))!.lastControl;

beforeEach(async () => {
  f = await displayFixture();
  await runMigrationFile(
    f.db,
    join(__dirname, '../storage/migrations/011_last_control.sql'),
    '011_last_control',
    quiet
  );
  inbox = new OperatorNotifier(f.db);
  id = (await f.addDevice('Council')).id;
  now = 1_800_000_000_000;
  start();
});
afterEach(() => f.close());

describe('many wrong PINs', () => {
  const key = () => controlPageWrongPinsKey(id);

  it('one alert, which stays when the box no longer reports them', async () => {
    await report();
    expect(await rows(key())).toHaveLength(0);
    await report({ wrong_pins: true });
    await report({ wrong_pins: true });
    expect(await rows(key())).toHaveLength(1);
    await report();
    expect(await rows(key())).toHaveLength(1);
  });

  it('a dismissed alert comes back for new ones only, also after a restart', async () => {
    await report({ wrong_pins: true });
    await inbox.dismiss((await rows(key()))[0]!.id);
    await report({ wrong_pins: true });
    start(); // CivicPress restarted
    await report({ wrong_pins: true });
    expect(await rows(key())).toHaveLength(0);
    await report();
    await report({ wrong_pins: true });
    expect(await rows(key())).toHaveLength(1);
  });
});

describe('a page that is not open', () => {
  const key = () => controlPageNotOpenKey(id);
  const closed = { running: false, error: 'Address already in use' };

  it('is told after two minutes, once, and over when it opens', async () => {
    for (let i = 0; i < 4; i++) await report(closed);
    expect(await rows(key())).toHaveLength(0);
    await report(closed);
    const [row] = await rows(key());
    expect(row!.body).toContain('Address already in use');
    await inbox.dismiss(row!.id);
    await report(closed);
    expect(await rows(key())).toHaveLength(0);
    await report();
    for (let i = 0; i < 5; i++) await report(closed);
    expect(await rows(key())).toHaveLength(1);
    start();
    await report();
    expect(await rows(key())).toHaveLength(0);
  });

  it('stays told through a break in the reports, and a restart', async () => {
    for (let i = 0; i < 5; i++) await report(closed);
    await report(closed, 600);
    start();
    await report(closed);
    expect(await rows(key())).toHaveLength(1);
  });

  it('is not told of short ones, nor of time without reports', async () => {
    for (let i = 0; i < 4; i++) await report(closed);
    await report();
    for (let i = 0; i < 4; i++) await report(closed);
    await report(closed, 600);
    await report(closed);
    expect(await rows(key())).toHaveLength(0);
  });

  it('is not missing without a PIN', async () => {
    for (let i = 0; i < 5; i++) await report(closed);
    await report({ ...closed, enabled: false });
    for (let i = 0; i < 9; i++) await report({ ...closed, enabled: false });
    expect(await rows(key())).toHaveLength(0);
  });
});

describe('the last known address', () => {
  it('is kept, written only when it changes, and forgotten without a PIN', async () => {
    const write = vi.spyOn(f.devices, 'setLastControl');
    await report();
    await report();
    expect(write).toHaveBeenCalledTimes(1);
    expect(await kept()).toMatchObject({
      running: true,
      port: 8792,
      addresses: ['192.0.2.7'],
    });
    await report({ addresses: ['192.0.2.8'] });
    expect((await kept())!.addresses).toEqual(['192.0.2.8']);
    await report({ enabled: false, running: false });
    expect(await kept()).toBeUndefined();
  });

  it('comes from each report the tracker is given', async () => {
    const heard = vi.fn();
    f.tracker.setControlListener(heard);
    await f.tracker.registerConnection(id, 'c1');
    const control = parseControlStatus({ enabled: true })!;
    f.tracker.updateExtendedStatus(id, { storage: {} });
    f.tracker.updateExtendedStatus(id, { control: null });
    expect(heard).not.toHaveBeenCalled();
    f.tracker.updateExtendedStatus(id, { control });
    expect(heard).toHaveBeenCalledWith(id, control);
  });
});
