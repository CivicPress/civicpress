/**
 * Room screen service on a real database: when a box's number grows, what it
 * is sent and when, and which image files are kept.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sharp from 'sharp';
import { validateDefinition } from '@civicpress/broadcast-protocol';
import {
  displayFixture,
  type DisplayFixture,
} from './helpers/display-fixture.js';

const picture = (colour: string) =>
  sharp({
    create: { width: 32, height: 18, channels: 3, background: colour },
  })
    .png()
    .toBuffer();

/** `pushToBoxes` does not wait for the boxes. */
const settle = () => new Promise((r) => setTimeout(r, 50));

let f: DisplayFixture;
beforeEach(async () => {
  f = await displayFixture();
});
afterEach(() => f.close());

describe('changing one box', () => {
  it('sends the merged result, valid by the protocol, and knows it was applied', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    f.sent.length = 0;
    await f.service.updateDefaults(
      { ended_text: 'Merci', language: 'fr' },
      'admin'
    );
    await settle();
    f.sent.length = 0;

    const delivery = await f.service.updateDevice(
      box,
      { enabled: true, overrides: { widgets: { clock: false } } },
      'admin'
    );

    expect(delivery).toBe('applied');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({
      deviceId: box.deviceUuid,
      action: 'display.apply',
    });
    const { payload } = f.sent[0];
    expect(validateDefinition('displayApplyPayload', payload).errors).toEqual(
      []
    );
    expect(payload).toEqual({
      revision: expect.any(Number),
      language: 'fr',
      settings: {
        enabled: true,
        image_fit: 'fill',
        widgets: {
          clock: false,
          status: true,
          next_meeting: true,
          title: true,
          elapsed: true,
        },
        ended_text: 'Merci',
        ended_seconds: 60,
      },
      image: null,
    });
    const view = await f.service.getDevice(box);
    expect(view).toMatchObject({
      supported: true,
      connected: true,
      enabled: true,
      overrides: { widgets: { clock: false } },
      revision: payload.revision,
      applied_revision: payload.revision,
      applied: true,
      updated_by: 'admin',
    });
  });

  it('says so when the box is away or does not confirm', async () => {
    const box = await f.addDevice('A');
    expect(await f.service.updateDevice(box, { enabled: true }, 'x')).toBe(
      'not_connected'
    );
    expect(f.sent).toHaveLength(0);
    await f.connect(box.id);
    f.answer = () => ({ success: false, error: 'invalid' });
    expect(await f.service.updateDevice(box, { enabled: false }, 'x')).toBe(
      'not_confirmed'
    );
    expect((await f.service.getDevice(box)).applied).toBe(false);
  });

  it('a save that changes nothing keeps the number', async () => {
    const box = await f.addDevice('A');
    await f.service.updateDevice(box, { enabled: true }, 'x');
    const { revision } = await f.service.getDevice(box);
    f.now += 5000;
    await f.service.updateDevice(box, { enabled: true }, 'x');
    expect((await f.service.getDevice(box)).revision).toBe(revision);
  });
});

describe('changing the town default', () => {
  it('renumbers and sends to the boxes it affects, and only those', async () => {
    const follows = await f.addDevice('follows');
    const replaces = await f.addDevice('replaces');
    const noScreen = await f.addDevice('no screen', {});
    await f.service.updateDevice(
      replaces,
      { overrides: { ended_seconds: 10 } },
      'x'
    );
    await f.connect(follows.id);
    await f.connect(replaces.id);
    await f.connect(noScreen.id, {});
    const before = {
      follows: (await f.service.getDevice(follows)).revision,
      replaces: (await f.service.getDevice(replaces)).revision,
    };
    f.sent.length = 0;

    await f.service.updateDefaults({ ended_seconds: 90 }, 'x');
    await settle();

    expect(f.sent.map((s) => s.deviceId)).toEqual([follows.deviceUuid]);
    expect(f.sent[0].payload.settings.ended_seconds).toBe(90);
    expect((await f.service.getDevice(follows)).revision).toBeGreaterThan(
      before.follows
    );
    expect((await f.service.getDevice(replaces)).revision).toBe(
      before.replaces
    );
  });

  it('keeps the values a change does not name', async () => {
    await f.service.updateDefaults({ widgets: { clock: false } }, 'x');
    const { settings } = await f.service.updateDefaults(
      { widgets: { title: false }, image_fit: 'fit' },
      'x'
    );
    expect(settings).toMatchObject({
      image_fit: 'fit',
      widgets: { clock: false, title: false, status: true },
      language: 'en',
    });
  });

  it('a retired box is left alone', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    await f.devices.revokeDevice(box.id);
    f.sent.length = 0;
    await f.service.updateDefaults({ ended_seconds: 5 }, 'x');
    await settle();
    expect(f.sent).toHaveLength(0);
  });
});

describe('a box that is behind', () => {
  it('gets a change made while it was away as soon as it connects', async () => {
    const box = await f.addDevice('A');
    await f.service.updateDevice(box, { enabled: true }, 'x');
    await f.connect(box.id);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].payload.settings.enabled).toBe(true);
    // Up to date now: neither a reconnect nor a report sends again.
    const applied_revision = f.sent[0].payload.revision;
    f.now += 120_000;
    await f.connect(box.id);
    await f.report(box.id, { applied_revision });
    expect(f.sent).toHaveLength(1);
  });

  it('a change saved while it was away does not wait for the 60 s', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    await f.tracker.unregisterConnection(box.id);
    await f.service.updateDevice(box, { enabled: true }, 'x');
    f.now += 1000;
    await f.connect(box.id);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].payload.settings.enabled).toBe(true);
    // Reconnecting again and again without confirming: that is a repeat.
    f.answer = () => ({ success: false, error: 'timeout' });
    await f.report(box.id, { applied_revision: 0 });
    expect(f.sent).toHaveLength(2);
  });

  it('is sent the settings again on a report, at most once per 60 s', async () => {
    const box = await f.addDevice('A');
    f.answer = () => ({ success: false, error: 'timeout' });
    await f.connect(box.id);
    expect(f.sent).toHaveLength(1);
    for (const seconds of [10, 20, 29]) {
      f.now += seconds * 1000; // 10, 30, 59 s after the first
      await f.report(box.id);
    }
    expect(f.sent).toHaveLength(1);
    f.now += 1000;
    await Promise.all([f.report(box.id), f.report(box.id)]);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].payload).toEqual(f.sent[0].payload);
  });

  it('a change by a person is sent at once, whatever was sent before', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    await f.service.updateDevice(box, { enabled: true }, 'x');
    await f.service.updateDevice(box, { enabled: false }, 'x');
    expect(f.sent).toHaveLength(3);
    const numbers = f.sent.map((s) => s.payload.revision);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(new Set(numbers).size).toBe(3);
  });

  it('a box that lost its settings (reports 0) gets them again', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    f.now += 61_000;
    await f.report(box.id, { applied_revision: 0 });
    expect(f.sent).toHaveLength(2);
  });

  it('a box ahead of us (database restored) is overtaken, not left behind', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    const ahead = f.sent[0].payload.revision + 5000;
    f.now += 61_000;
    await f.report(box.id, { applied_revision: ahead });
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].payload.revision).toBeGreaterThan(ahead);
  });
});

describe('the capability', () => {
  it('a box without it is never sent anything, and is shown as such', async () => {
    const box = await f.addDevice('A', {});
    await f.connect(box.id, { pip: { supported: true } });
    f.now += 120_000;
    await f.report(box.id);
    expect(await f.service.updateDevice(box, { enabled: true }, 'x')).toBe(
      'not_connected'
    );
    expect(f.sent).toHaveLength(0);
    expect((await f.service.getDevice(box)).supported).toBe(false);
  });

  it('is learnt on connect and kept for when the box is away', async () => {
    const box = await f.addDevice('A', {});
    await f.connect(box.id);
    expect(f.sent).toHaveLength(1);
    await f.tracker.unregisterConnection(box.id);
    const stored = (await f.devices.getDevice(box.id))!;
    expect(stored.capabilities.display).toBe(1);
    expect(f.service.isSupported(stored)).toBe(true);
  });

  it('is gone after firmware without it connects, also in the stored copy', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id, { pip: { supported: true } });
    expect(f.sent).toHaveLength(0);
    await f.tracker.unregisterConnection(box.id);
    expect(f.service.isSupported((await f.devices.getDevice(box.id))!)).toBe(
      false
    );
  });

  it('a report that does not repeat it does not take it away', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    await f.service.onStatus(box.id, { capabilities: { video_sources: [] } });
    expect(f.service.isSupported(box)).toBe(true);
  });
});

describe('images', () => {
  it('a box uses its own image, or the town default when it has none', async () => {
    const box = await f.addDevice('A');
    await f.connect(box.id);
    const town = (await f.service.setDefaultImage(await picture('red'), 'x'))
      .image!;
    await settle();
    expect(f.sent.at(-1)!.payload.image).toEqual(town);

    await f.service.setDeviceImage(box, await picture('blue'), 'x');
    const own = (await f.service.getDevice(box)).image!;
    expect(own.sha256).not.toBe(town.sha256);
    expect(f.sent.at(-1)!.payload.image).toEqual(own);

    // The town's image changes: this box shows its own, so nothing for it.
    const count = f.sent.length;
    await f.service.setDefaultImage(await picture('green'), 'x');
    await settle();
    expect(f.sent).toHaveLength(count);

    await f.service.removeDeviceImage(box, 'x');
    expect(f.sent.at(-1)!.payload.image).toEqual(
      (await f.service.getDefaults()).image
    );
  });

  it('keeps an image while anyone uses it, and removes it afterwards', async () => {
    const box = await f.addDevice('A');
    const red = await picture('red');
    await f.service.setDefaultImage(red, 'x');
    await f.service.setDeviceImage(box, red, 'x');
    expect(await f.imageFiles()).toHaveLength(1);
    await f.service.removeDefaultImage('x');
    expect(await f.imageFiles()).toHaveLength(1);
    await f.service.removeDeviceImage(box, 'x');
    expect(await f.imageFiles()).toHaveLength(0);
  });

  it('a refused image changes nothing', async () => {
    const before = await f.service.setDefaultImage(await picture('red'), 'x');
    await expect(
      f.service.setDefaultImage(Buffer.from('<svg></svg> '), 'x')
    ).rejects.toMatchObject({ code: 'IMAGE_TYPE_NOT_SUPPORTED' });
    expect(await f.service.getDefaults()).toEqual(before);
  });
});
