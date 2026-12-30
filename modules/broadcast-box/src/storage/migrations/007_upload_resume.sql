-- Migration 007: resumable, idempotent uploads with async finalize
-- (resilience P1-A, P1 contract sections 2-4).
--
-- lease_until / lease_owner: finalize is a compare-and-set
--   uploading -> processing that takes a lease; a crash leaves the row
--   processing with an expired lease, and boot recovery + a periodic sweep
--   re-run it. lease_owner makes the final write a CAS too, so a run that
--   lost its lease can never mark the row complete with a second copy.
-- last_error_code: the code of the last failure (GET lastError.code).
-- metadata: JSON, e.g. the create flag recovered=true (P1-F).
-- link_status / link_attempts / link_next_at / link_error (P1-G): whether the
--   stored file has been linked to its session record. `pending` when the
--   upload completes, `linked` once the record points at it, `failed` only
--   when it never can be (its session is gone, or a newer recording of the
--   same record superseded it). The link reconciler retries `pending` rows
--   with capped backoff. Rows completed before P1 stay NULL (not tracked).
-- Re-running: ADD COLUMN reports duplicate column, which the runner skips.

ALTER TABLE broadcast_uploads ADD COLUMN lease_until TIMESTAMP;
ALTER TABLE broadcast_uploads ADD COLUMN lease_owner TEXT;
ALTER TABLE broadcast_uploads ADD COLUMN last_error_code TEXT;
ALTER TABLE broadcast_uploads ADD COLUMN metadata TEXT;
ALTER TABLE broadcast_uploads ADD COLUMN link_status TEXT;
ALTER TABLE broadcast_uploads ADD COLUMN link_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broadcast_uploads ADD COLUMN link_next_at TIMESTAMP;
ALTER TABLE broadcast_uploads ADD COLUMN link_error TEXT;

-- Before P1 every device retry created a new upload row, so an instance can
-- already hold several active rows for one recording. Keep the newest active
-- row of each (device, session, hash) and mark the older ones failed, or the
-- unique index below cannot be created. Failed rows are swept with their
-- chunk directories by the temp sweeper.
UPDATE broadcast_uploads
SET status = 'failed',
    error = 'Superseded by a newer upload of the same recording (migration 007)',
    last_error_code = 'ERR_SUPERSEDED',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE status IN ('pending', 'uploading', 'processing')
  AND EXISTS (
    SELECT 1 FROM broadcast_uploads AS newer
    WHERE newer.device_id = broadcast_uploads.device_id
      AND newer.session_id = broadcast_uploads.session_id
      AND lower(newer.file_hash) = lower(broadcast_uploads.file_hash)
      AND newer.status IN ('pending', 'uploading', 'processing')
      AND (newer.created_at > broadcast_uploads.created_at
           OR (newer.created_at = broadcast_uploads.created_at
               AND newer.id > broadcast_uploads.id))
  );

-- At most one ACTIVE upload per recording: two concurrent creates produce
-- one row (the loser gets the constraint error and returns the winner).
CREATE UNIQUE INDEX IF NOT EXISTS idx_broadcast_uploads_active_recording
  ON broadcast_uploads (device_id, session_id, lower(file_hash))
  WHERE status IN ('pending', 'uploading', 'processing');

CREATE INDEX IF NOT EXISTS idx_broadcast_uploads_lease
  ON broadcast_uploads (status, lease_until);

CREATE INDEX IF NOT EXISTS idx_broadcast_uploads_link
  ON broadcast_uploads (link_status, link_next_at);
