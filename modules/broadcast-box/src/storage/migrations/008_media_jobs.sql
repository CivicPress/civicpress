-- Migration 008: Durable media-job queue (resilience P1-C)
--
-- One row per (kind, record): the redaction or transcription of one session
-- record. The row carries the lease that makes the ONE global heavy-job slot
-- (a running row with an unexpired lease_until holds it), the retry state
-- (attempts = counted failures, transient_failures = disk/lock back-offs that
-- never use up attempts, next_run_at), and the publish intent the redaction
-- worker writes before it publishes. Times are epoch milliseconds.
-- `subject` is the raw recording (capture.av_file) the job is for: a new
-- recording on the same record resets the job.

CREATE TABLE IF NOT EXISTS broadcast_media_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  subject TEXT,
  state TEXT NOT NULL DEFAULT 'queued',
  lease_owner TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  transient_failures INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  publish_intent TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_broadcast_media_jobs_kind_record ON broadcast_media_jobs(kind, record_id);

CREATE INDEX IF NOT EXISTS idx_broadcast_media_jobs_state ON broadcast_media_jobs(state, next_run_at);
