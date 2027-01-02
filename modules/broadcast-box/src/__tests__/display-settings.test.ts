/** Room screen settings: checking a change, and merging the two levels. */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_APPEARANCE,
  DisplayValidationError,
  defaultDisplayLanguage,
  deviceSettings,
  displayCapability,
  effectiveDisplay,
  nextRevision,
  parseDisplayStatus,
  parseOverrides,
  parseTownSettings,
  townSettings,
} from '../services/display-settings.js';

const image = (c: string) => ({
  sha256: c.repeat(64),
  size: 10,
  content_type: 'image/png',
});

describe('merging the town default with a box', () => {
  it('nothing chosen anywhere: built-in values, screen off, no image', () => {
    expect(
      effectiveDisplay(
        { settings: townSettings(undefined, 'fr'), image: null },
        { ...deviceSettings(undefined), image: null }
      )
    ).toEqual({
      language: 'fr',
      settings: { enabled: false, ...DEFAULT_APPEARANCE },
      image: null,
    });
  });

  it('a box replaces only what it names; the rest follows the town', () => {
    const town = {
      settings: townSettings(
        {
          image_fit: 'fit',
          widgets: { clock: false, status: false },
          ended_text: 'Merci',
          ended_seconds: 30,
          language: 'fr',
        },
        'en'
      ),
      image: image('a'),
    };
    const box = deviceSettings({
      enabled: true,
      overrides: { widgets: { clock: true }, ended_seconds: 0 },
    });
    expect(effectiveDisplay(town, { ...box, image: null })).toEqual({
      language: 'fr',
      settings: {
        enabled: true,
        image_fit: 'fit',
        widgets: {
          clock: true,
          status: false,
          next_meeting: true,
          title: true,
          elapsed: true,
        },
        ended_text: 'Merci',
        ended_seconds: 0,
      },
      image: image('a'),
    });
    expect(effectiveDisplay(town, { ...box, image: image('b') }).image).toEqual(
      image('b')
    );
  });

  it('a box can go back to the built-in text when the town has its own', () => {
    const town = {
      settings: townSettings({ ended_text: 'Merci' }, 'en'),
      image: null,
    };
    const box = deviceSettings({
      enabled: true,
      overrides: { ended_text: '' },
    });
    expect(
      effectiveDisplay(town, { ...box, image: null }).settings.ended_text
    ).toBe('');
  });
});

describe('checking a change', () => {
  it.each([
    [{ image_fit: 'stretch' }],
    [{ widgets: { rec: false } }], // REC cannot be switched off
    [{ widgets: { clock: 'yes' } }],
    [{ ended_text: 'x'.repeat(121) }],
    [{ ended_text: 5 }],
    [{ ended_seconds: -1 }],
    [{ ended_seconds: 601 }],
    [{ ended_seconds: 1.5 }],
    [{ colour: 'red' }],
    [{ language: 'fr' }], // for the town, not a box
    ['text'],
    [null],
  ])('refuses %j for a box', (input) => {
    expect(() => parseOverrides(input)).toThrow(DisplayValidationError);
  });

  it('keeps the text to one plain line', () => {
    expect(parseOverrides({ ended_text: ' Merci\n\tà tous ' })).toEqual({
      ended_text: 'Merci à tous',
    });
  });

  it('the town default takes a language, en or fr only', () => {
    expect(parseTownSettings({ language: 'fr' })).toEqual({ language: 'fr' });
    expect(() => parseTownSettings({ language: 'de' })).toThrow(
      DisplayValidationError
    );
  });
});

describe('small rules', () => {
  it('the revision always grows, and is at least the clock in seconds', () => {
    expect(nextRevision(0, 1_800_000_000_000)).toBe(1_800_000_000);
    expect(nextRevision(1_800_000_000, 1_800_000_000_500)).toBe(1_800_000_001);
    // a clock set back does not make it shrink
    expect(nextRevision(1_800_000_000, 5000)).toBe(1_800_000_001);
  });

  it("without a choice, the language is the web interface's default", () => {
    expect(defaultDisplayLanguage({})).toBe('en');
    expect(defaultDisplayLanguage({ DEFAULT_LOCALE: 'fr' })).toBe('fr');
    expect(
      defaultDisplayLanguage({
        NUXT_DEFAULT_LOCALE: 'en',
        DEFAULT_LOCALE: 'fr',
      })
    ).toBe('en');
  });

  it('reads the capability only as a whole number from 1', () => {
    expect(displayCapability({ display: 1 })).toBe(1);
    for (const none of [{}, null, { display: 0 }, { display: true }, 'x']) {
      expect(displayCapability(none)).toBe(0);
    }
  });

  it('reads a status report and drops what it does not know', () => {
    const good = {
      connected: true,
      resolution: '1920x1080',
      state: 'recording_live',
      applied_revision: 12,
      image_sha256: 'a'.repeat(64),
      error: 'image_invalid',
    };
    expect(parseDisplayStatus(good)).toEqual(good);
    expect(parseDisplayStatus({ ...good, state: 'closed' })?.state).toBe(
      'closed'
    );
    expect(
      parseDisplayStatus({
        connected: 'yes',
        resolution: '<b>',
        state: 'dancing',
        applied_revision: 1e300,
        image_sha256: '../x',
        error: 'boom',
      })
    ).toEqual({
      connected: false,
      resolution: null,
      state: null,
      applied_revision: 0,
      image_sha256: null,
      error: null,
    });
    expect(parseDisplayStatus(undefined)).toBeNull();
  });
});
