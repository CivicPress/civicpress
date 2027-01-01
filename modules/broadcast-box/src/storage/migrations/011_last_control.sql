-- Migration 011: what a device last said of its control page (JSON).
--
-- Its address, for when CivicPress has lost the device, and which operator
-- alerts were raised about it. NULL: nothing known, or the page is off.
-- Re-running is safe: the migration runner skips "duplicate column" errors.

ALTER TABLE broadcast_devices ADD COLUMN last_control TEXT;
