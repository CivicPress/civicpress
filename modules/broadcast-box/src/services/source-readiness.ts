/**
 * Is the camera and microphone chosen for a box connected? The box says so in
 * every status report (`sources.readiness`), so a missing one is known before
 * the meeting. Optional: an older box, or one that could not list its
 * devices, sends nothing and nothing is claimed about it.
 */

export interface MissingSource {
  kind: 'video' | 'audio';
  /** Which camera of a picture-in-picture layout; null outside one. */
  role: 'main' | 'pip' | null;
  /** Identifier of the chosen device. */
  configured: string;
}

export interface SourceReadiness {
  ready: boolean;
  /** When the box looked, ISO 8601. */
  checkedAt: string;
  missing: MissingSource[];
}

/** Two cameras and a microphone at most; anything longer is not a report. */
const MAX_MISSING = 8;
const MAX_IDENTIFIER = 512;

function parseMissing(input: unknown): MissingSource | null {
  if (!input || typeof input !== 'object') return null;
  const { kind, role, configured } = input as Record<string, unknown>;
  if (kind !== 'video' && kind !== 'audio') return null;
  if (role != null && role !== 'main' && role !== 'pip') return null;
  if (
    typeof configured !== 'string' ||
    !configured ||
    configured.length > MAX_IDENTIFIER
  ) {
    return null;
  }
  return { kind, role: role ?? null, configured };
}

/** The report as given, or null when any part of it cannot be trusted. */
export function parseSourceReadiness(input: unknown): SourceReadiness | null {
  if (!input || typeof input !== 'object') return null;
  const { ready, checked_at, missing } = input as Record<string, unknown>;
  if (typeof ready !== 'boolean' || typeof checked_at !== 'number') return null;
  if (!Array.isArray(missing) || missing.length > MAX_MISSING) return null;
  const checkedAt = new Date(checked_at * 1000);
  if (Number.isNaN(checkedAt.getTime())) return null;
  const parsed = missing.map(parseMissing);
  // "Ready" with something missing (or the reverse) contradicts itself.
  if (parsed.includes(null) || ready !== (parsed.length === 0)) return null;
  return {
    ready,
    checkedAt: checkedAt.toISOString(),
    missing: parsed as MissingSource[],
  };
}
