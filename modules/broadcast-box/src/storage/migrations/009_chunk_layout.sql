-- Migration 009: declared chunk layout + running byte total (resilience P2,
-- P2 contract section 2).
--
-- chunk_size / total_chunks: the layout a device declares at create (both or
--   neither). When set, a chunk past the end is 400 ERR_CHUNK_OUT_OF_RANGE and
--   a chunk of the wrong size is 400 ERR_CHUNK_SIZE; GET reports total_chunks.
--   NULL (every pre-P2 row, every legacy device) keeps today's behaviour.
-- received_bytes: running total of the bytes of the stored chunks, so the
--   FA-BB-007 declared-size budget no longer re-scans every chunk file on each
--   chunk (O(n^2)). It is a CACHE: the chunk files on disk are the source of
--   truth. NULL means "unknown" (rows from before 009, or a chunk write that
--   was interrupted between its file rename and the DB update, because the
--   writer clears it to NULL before touching the file): the next chunk
--   re-derives it from the directory once and stores it again.
-- Additive only: existing rows keep working (all three columns NULL).
-- Re-running: ADD COLUMN reports duplicate column, which the runner skips.

ALTER TABLE broadcast_uploads ADD COLUMN chunk_size INTEGER;
ALTER TABLE broadcast_uploads ADD COLUMN total_chunks INTEGER;
ALTER TABLE broadcast_uploads ADD COLUMN received_bytes INTEGER;
