-- Let one event take bookings at the same time as the host's other events.
--
--   - event_type.allow_concurrent_bookings: the per-event switch (0 = off, the
--     behaviour every event had until now).
--   - booking.overlap_lane / slot_reservation.overlap_lane: which bookings of a
--     host compete for time. 'host' for every normal booking, host event and
--     series date; the event type's id for a booking of an event with the
--     switch on. Two bookings of one host may overlap only in different lanes.
--   - booking_no_overlap now also compares overlap_lane, so the Postgres
--     backstop agrees with the app-level check (same host AND same lane AND
--     overlapping interval). Every existing row is in lane 'host', so for
--     today's data the new constraint is exactly the old one.
--
-- Migration safety (live `booking` table; RISKY if done naively, so ordered):
--   1. ADD COLUMN ... NOT NULL DEFAULT <constant> is metadata-only on
--      Postgres 11+: no table rewrite, a momentary ACCESS EXCLUSIVE lock.
--   2. The NEW constraint is added FIRST, under a temporary name. Building its
--      GiST index scans the table under a SHARE ROW EXCLUSIVE lock (blocks
--      writes, not reads): milliseconds at today's size. It cannot fail on
--      existing data: every row is in lane 'host', so it admits exactly what
--      the old constraint admitted.
--   3. Only then is the old constraint dropped, so the table is never without
--      a double-booking guard. The script runs as one implicit transaction
--      (simple-query multi-statement), so if any step fails or hits a timeout
--      the old constraint is left exactly as it was and the boot retries.
--   4. lock_timeout / statement_timeout make it fail fast instead of queueing
--      booking writes behind a long transaction.
--   5. The new constraint is renamed to `booking_no_overlap` at the end (a
--      catalog-only change): the docs, CI and specs name that guard, and the
--      23P01 -> SLOT_TAKEN mapping keys on the SQLSTATE, so it keeps working.
SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE event_type ADD COLUMN IF NOT EXISTS allow_concurrent_bookings INTEGER NOT NULL DEFAULT 0;
ALTER TABLE booking ADD COLUMN IF NOT EXISTS overlap_lane TEXT NOT NULL DEFAULT 'host';
ALTER TABLE slot_reservation ADD COLUMN IF NOT EXISTS overlap_lane TEXT NOT NULL DEFAULT 'host';

ALTER TABLE booking ADD CONSTRAINT booking_no_overlap_lane
  EXCLUDE USING gist (
    host_member_id WITH =,
    overlap_lane WITH =,
    int8range(start_ms, end_ms, '[)') WITH &&
  ) WHERE (status IN ('accepted', 'pending') AND host_member_id IS NOT NULL);

ALTER TABLE booking DROP CONSTRAINT booking_no_overlap;
ALTER TABLE booking RENAME CONSTRAINT booking_no_overlap_lane TO booking_no_overlap;

RESET statement_timeout;
RESET lock_timeout;
