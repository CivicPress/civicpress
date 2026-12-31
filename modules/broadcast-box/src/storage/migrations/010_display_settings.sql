-- Migration 010: room screen settings (the box's HDMI output)
--
-- One row per scope. `organization`: the town default (scope_id = the
-- organization id). `device`: one box (scope_id = broadcast_devices.id), with
-- its on/off switch and only the settings it replaces. The box gets the two
-- merged, never the rows.
--
-- settings: JSON of what was chosen at this level; what is absent is
--   inherited (device row) or the built-in default (organization row).
-- image_*: the stored background image, named by the SHA-256 of its bytes.
--   All NULL: none at this level.
-- revision: number of the result last computed for the box; it only grows.
-- effective: that result as JSON, so a change in it is recognised.
-- applied_revision: what the box last said it applied (0 = nothing yet).
-- No foreign key: a town default has no device row.

CREATE TABLE IF NOT EXISTS broadcast_display_settings (
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  settings TEXT NOT NULL,
  image_sha256 TEXT,
  image_size INTEGER,
  image_type TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  effective TEXT,
  applied_revision INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT,
  updated_at TEXT,
  PRIMARY KEY (scope, scope_id)
);

CREATE INDEX IF NOT EXISTS idx_broadcast_display_settings_image
  ON broadcast_display_settings(image_sha256);
