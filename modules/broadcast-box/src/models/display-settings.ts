/**
 * Room screen settings rows (migration 010): the town default and one row per
 * box. Only the DisplayService writes them, one change at a time.
 */

import type { DatabaseService } from '@civicpress/core';

export type DisplayScope = 'organization' | 'device';

/** A stored background image; its bytes are in the display image store. */
export interface DisplayImage {
  sha256: string;
  size: number;
  content_type: string;
}

export interface DisplaySettingsRow {
  scope: DisplayScope;
  scopeId: string;
  /** What was chosen at this level (JSON object). */
  settings: Record<string, unknown>;
  image: DisplayImage | null;
  revision: number;
  /** The result last computed for the box, as JSON text. */
  effective: string | null;
  /** What the box last said it applied; 0 = nothing yet. */
  appliedRevision: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export class DisplaySettingsModel {
  constructor(private db: DatabaseService) {}

  async get(
    scope: DisplayScope,
    scopeId: string
  ): Promise<DisplaySettingsRow | null> {
    const rows = await this.db
      .getAdapter()
      .query<
        Record<string, unknown>
      >('SELECT * FROM broadcast_display_settings WHERE scope = ? AND scope_id = ?', [scope, scopeId]);
    return rows.length > 0 ? mapRow(rows[0]) : null;
  }

  async save(row: DisplaySettingsRow): Promise<void> {
    await this.db.getAdapter().execute(
      `INSERT INTO broadcast_display_settings (
        scope, scope_id, settings, image_sha256, image_size, image_type,
        revision, effective, applied_revision, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope, scope_id) DO UPDATE SET
        settings = excluded.settings,
        image_sha256 = excluded.image_sha256,
        image_size = excluded.image_size,
        image_type = excluded.image_type,
        revision = excluded.revision,
        effective = excluded.effective,
        applied_revision = excluded.applied_revision,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at`,
      [
        row.scope,
        row.scopeId,
        JSON.stringify(row.settings),
        row.image?.sha256 ?? null,
        row.image?.size ?? null,
        row.image?.content_type ?? null,
        row.revision,
        row.effective,
        row.appliedRevision,
        row.updatedBy,
        row.updatedAt,
      ]
    );
  }

  /** Is this image still the image of any box or town default? */
  async isImageUsed(sha256: string): Promise<boolean> {
    const rows = await this.db
      .getAdapter()
      .query<
        Record<string, unknown>
      >('SELECT scope_id FROM broadcast_display_settings WHERE image_sha256 = ? LIMIT 1', [sha256]);
    return rows.length > 0;
  }
}

function mapRow(row: Record<string, unknown>): DisplaySettingsRow {
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row.settings ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      settings = parsed as Record<string, unknown>;
    }
  } catch {
    // unreadable: as if nothing had been chosen
  }
  return {
    scope: row.scope as DisplayScope,
    scopeId: String(row.scope_id),
    settings,
    image: row.image_sha256
      ? {
          sha256: String(row.image_sha256),
          size: Number(row.image_size),
          content_type: String(row.image_type),
        }
      : null,
    revision: Number(row.revision ?? 0),
    effective: row.effective ? String(row.effective) : null,
    appliedRevision: Number(row.applied_revision ?? 0),
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}
