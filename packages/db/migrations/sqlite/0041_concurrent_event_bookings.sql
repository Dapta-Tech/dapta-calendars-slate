-- See migrations/postgres/0042_concurrent_event_bookings.sql for the rationale.
-- SQLite has no EXCLUDE constraint: the app-level overlap check (now per lane)
-- is the only guard here, as before.
ALTER TABLE event_type ADD COLUMN allow_concurrent_bookings INTEGER NOT NULL DEFAULT 0;
ALTER TABLE booking ADD COLUMN overlap_lane TEXT NOT NULL DEFAULT 'host';
ALTER TABLE slot_reservation ADD COLUMN overlap_lane TEXT NOT NULL DEFAULT 'host';
