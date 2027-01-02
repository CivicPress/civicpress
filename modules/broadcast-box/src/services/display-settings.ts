/**
 * Room screen settings: their shape, the rules a change must meet, and how a
 * box's own choices are merged over the town default. No I/O here.
 *
 * Names inside `settings` are the ones of the `display.apply` message, so
 * what is stored, shown and sent reads the same.
 */

import type { DisplayImage } from '../models/display-settings.js';

export const DISPLAY_WIDGETS = [
  'clock',
  'status',
  'next_meeting',
  'title',
  'elapsed',
] as const;
export type DisplayWidget = (typeof DISPLAY_WIDGETS)[number];
export type DisplayWidgets = Record<DisplayWidget, boolean>;

export type DisplayImageFit = 'fill' | 'fit';
export type DisplayLanguage = 'en' | 'fr';

export const ENDED_TEXT_MAX_CHARS = 120;
export const ENDED_SECONDS_MAX = 600;
/** Longest session title sent to a box. */
export const SESSION_TITLE_MAX_CHARS = 200;

/** What can be set for the town and replaced per box. */
export interface DisplayAppearance {
  image_fit: DisplayImageFit;
  widgets: DisplayWidgets;
  /** '' = the box's own translated text. */
  ended_text: string;
  ended_seconds: number;
}

/** What one box replaces; whatever is absent follows the town default. */
export interface DisplayOverrides {
  image_fit?: DisplayImageFit;
  widgets?: Partial<DisplayWidgets>;
  ended_text?: string;
  ended_seconds?: number;
}

export interface TownDisplaySettings extends DisplayAppearance {
  language: DisplayLanguage;
}

/** The merged result one box gets (without its revision number). */
export interface EffectiveDisplay {
  language: DisplayLanguage;
  settings: DisplayAppearance & { enabled: boolean };
  image: DisplayImage | null;
}

export const DEFAULT_APPEARANCE: DisplayAppearance = {
  image_fit: 'fill',
  widgets: {
    clock: true,
    status: true,
    next_meeting: true,
    title: true,
    elapsed: true,
  },
  ended_text: '',
  ended_seconds: 60,
};

/** A refused change; the message says which value and why. */
export class DisplayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DisplayValidationError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Control characters and line breaks become spaces; runs of spaces one. */
const plainLine = (text: string): string =>
  text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, ' ')
    .trim();

/**
 * Check a set of appearance values sent by a client. Only the values present
 * are returned. Unknown names are refused, so a typo is not silently lost.
 */
export function parseOverrides(input: unknown): DisplayOverrides {
  if (!isObject(input)) {
    throw new DisplayValidationError('Settings must be an object');
  }
  const out: DisplayOverrides = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    switch (key) {
      case 'image_fit':
        if (value !== 'fill' && value !== 'fit') {
          throw new DisplayValidationError('image_fit must be fill or fit');
        }
        out.image_fit = value;
        break;
      case 'widgets': {
        if (!isObject(value)) {
          throw new DisplayValidationError('widgets must be an object');
        }
        const widgets: Partial<DisplayWidgets> = {};
        for (const [name, on] of Object.entries(value)) {
          if (!DISPLAY_WIDGETS.includes(name as DisplayWidget)) {
            throw new DisplayValidationError(`Unknown widget: ${name}`);
          }
          if (typeof on !== 'boolean') {
            throw new DisplayValidationError(
              `widgets.${name} must be true or false`
            );
          }
          widgets[name as DisplayWidget] = on;
        }
        if (Object.keys(widgets).length > 0) out.widgets = widgets;
        break;
      }
      case 'ended_text': {
        if (typeof value !== 'string') {
          throw new DisplayValidationError('ended_text must be text');
        }
        const text = plainLine(value);
        if ([...text].length > ENDED_TEXT_MAX_CHARS) {
          throw new DisplayValidationError(
            `ended_text must be at most ${ENDED_TEXT_MAX_CHARS} characters`
          );
        }
        out.ended_text = text;
        break;
      }
      case 'ended_seconds':
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > ENDED_SECONDS_MAX
        ) {
          throw new DisplayValidationError(
            `ended_seconds must be a whole number from 0 to ${ENDED_SECONDS_MAX}`
          );
        }
        out.ended_seconds = value;
        break;
      default:
        throw new DisplayValidationError(`Unknown setting: ${key}`);
    }
  }
  return out;
}

/** The same, for the town default, which also holds the language. */
export function parseTownSettings(
  input: unknown
): DisplayOverrides & { language?: DisplayLanguage } {
  if (!isObject(input)) {
    throw new DisplayValidationError('Settings must be an object');
  }
  const { language, ...rest } = input;
  const out = parseOverrides(rest);
  if (language === undefined) return out;
  if (language !== 'en' && language !== 'fr') {
    throw new DisplayValidationError('language must be en or fr');
  }
  return { ...out, language };
}

/** Values stored earlier; anything unreadable counts as not set. */
function stored<T>(parse: (v: unknown) => T, value: unknown): T | null {
  try {
    return parse(value);
  } catch {
    return null;
  }
}

function merge(
  base: DisplayAppearance,
  over: DisplayOverrides
): DisplayAppearance {
  return {
    image_fit: over.image_fit ?? base.image_fit,
    widgets: {
      clock: over.widgets?.clock ?? base.widgets.clock,
      status: over.widgets?.status ?? base.widgets.status,
      next_meeting: over.widgets?.next_meeting ?? base.widgets.next_meeting,
      title: over.widgets?.title ?? base.widgets.title,
      elapsed: over.widgets?.elapsed ?? base.widgets.elapsed,
    },
    ended_text: over.ended_text ?? base.ended_text,
    ended_seconds: over.ended_seconds ?? base.ended_seconds,
  };
}

/** The town default: what was stored over the built-in values. */
export function townSettings(
  storedSettings: Record<string, unknown> | undefined,
  fallbackLanguage: DisplayLanguage
): TownDisplaySettings {
  const own = stored(parseTownSettings, storedSettings ?? {}) ?? {};
  return {
    ...merge(DEFAULT_APPEARANCE, own),
    language: own.language ?? fallbackLanguage,
  };
}

/** One box's own row. The screen is off until someone turns it on. */
export function deviceSettings(
  storedSettings: Record<string, unknown> | undefined
): { enabled: boolean; overrides: DisplayOverrides } {
  return {
    enabled: storedSettings?.enabled === true,
    overrides: stored(parseOverrides, storedSettings?.overrides ?? {}) ?? {},
  };
}

/** Town default + the box's own choices = what the box is told. */
export function effectiveDisplay(
  town: { settings: TownDisplaySettings; image: DisplayImage | null },
  device: {
    enabled: boolean;
    overrides: DisplayOverrides;
    image: DisplayImage | null;
  }
): EffectiveDisplay {
  return {
    language: town.settings.language,
    settings: {
      enabled: device.enabled,
      ...merge(town.settings, device.overrides),
    },
    image: device.image ?? town.image,
  };
}

/**
 * The number of the next result. It must grow for the BOX, which keeps the
 * last one it applied: a plain counter starts over when a box is enrolled
 * again as a new device or the database is restored, and the box would then
 * ignore the new settings as old. So it is at least the clock, in seconds.
 */
export function nextRevision(previous: number, nowMs: number): number {
  return Math.max(previous + 1, Math.floor(nowMs / 1000), 1);
}

/** A revision number a box may report; absurd ones would break the count. */
export function isRevision(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2 ** 48
  );
}

/** The screen's language when the town default does not say. */
export function defaultDisplayLanguage(
  env: Record<string, string | undefined> = process.env
): DisplayLanguage {
  // The same variables the web interface takes its default language from.
  const locale = env.NUXT_DEFAULT_LOCALE || env.DEFAULT_LOCALE || 'en';
  return locale.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

/**
 * A session's title as sent to a box: one line of plain text, at most 200
 * characters. Undefined when there is none.
 */
export function sessionTitleForDevice(title: unknown): string | undefined {
  if (typeof title !== 'string') return undefined;
  const text = [...plainLine(title)]
    .slice(0, SESSION_TITLE_MAX_CHARS)
    .join('')
    .trim();
  return text || undefined;
}

// -- What the box reports -----------------------------------------------------

export const DISPLAY_STATES = [
  'off',
  'no_tv',
  'waiting',
  'starting',
  'recording',
  'live',
  'recording_live',
  'interrupted',
  'no_camera',
  'closed',
  'ended',
  'error',
] as const;
export type DisplayState = (typeof DISPLAY_STATES)[number];

export const DISPLAY_ERRORS = [
  'image_download_failed',
  'image_invalid',
  'screen_not_running',
] as const;
export type DisplayErrorCode = (typeof DISPLAY_ERRORS)[number];

/** `display` of a status report, checked. */
export interface DeviceDisplayStatus {
  connected: boolean;
  resolution: string | null;
  /** Null: a state this version does not know. */
  state: DisplayState | null;
  applied_revision: number;
  image_sha256: string | null;
  error: DisplayErrorCode | null;
}

export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Read `display` of a status report; null when there is none. */
export function parseDisplayStatus(input: unknown): DeviceDisplayStatus | null {
  if (!isObject(input)) return null;
  const applied = input.applied_revision;
  return {
    connected: input.connected === true,
    resolution:
      typeof input.resolution === 'string' &&
      /^\d{1,5}x\d{1,5}$/.test(input.resolution)
        ? input.resolution
        : null,
    state: DISPLAY_STATES.find((s) => s === input.state) ?? null,
    applied_revision: isRevision(applied) ? applied : 0,
    image_sha256:
      typeof input.image_sha256 === 'string' &&
      SHA256_HEX.test(input.image_sha256)
        ? input.image_sha256
        : null,
    error: DISPLAY_ERRORS.find((e) => e === input.error) ?? null,
  };
}

/** Version of the `display` capability in a capabilities object; 0 = none. */
export function displayCapability(capabilities: unknown): number {
  const v = isObject(capabilities) ? capabilities.display : undefined;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 0;
}
