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
--   - booking_no_overlap_event: the SAME event never overlaps itself for one
--     host, whatever lane its rows are in. Flipping allow_concurrent_bookings
--     rewrites no rows, so a booking made before the flip stays in its old
--     lane; the lane constraint alone would let the event take a second
--     booking at the same time (different lanes, no conflict) and a
--     single-capacity event would be double-booked. A group event's seats are
--     extra attendees on ONE booking row (createBooking), never a second row of
--     the slot, so this does not touch seats; host events (no event_type_id)
--     are out of scope by the WHERE and keep their lane rule alone.
--
-- Migration safety (live `booking` table; RISKY if done naively, so ordered):
--   1. ADD COLUMN ... NOT NULL DEFAULT <constant> is metadata-only on
--      Postgres 11+: no table rewrite, a momentary ACCESS EXCLUSIVE lock.
--   2. The NEW constraints are added FIRST (the event one, then the lane one
--      under a temporary name). Each GiST index build scans the table under a SHARE ROW EXCLUSIVE
--      lock (blocks writes, not reads): milliseconds at today's size. Neither
--      can fail on existing data: every row is in lane 'host', so they admit
--      exactly what the old constraint admitted (the event one is implied by
--      it: same host and overlapping already conflicts).
--   3. Only then is the old constraint dropped, so the table is never without
--      a double-booking guard. The script runs as one implicit transaction
--      (simple-query multi-statement), so if any step fails or hits a timeout
--      the old constraint is left exactly as it was and the boot retries.
--   4. lock_timeout / statement_timeout make it fail fast instead of queueing
--      booking writes behind a long transaction.
--   5. The new constraint is renamed to `booking_no_overlap` at the end (a
--      catalog-only change): the docs, CI and specs name that guard, and the
--      23P01 -> SLOT_TAKEN mapping keys on the SQLSTATE, so it keeps working.
--   6. Replay-safe: every step checks the catalog first (see the DO block).
SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE event_type ADD COLUMN IF NOT EXISTS allow_concurrent_bookings INTEGER NOT NULL DEFAULT 0;
ALTER TABLE booking ADD COLUMN IF NOT EXISTS overlap_lane TEXT NOT NULL DEFAULT 'host';
ALTER TABLE slot_reservation ADD COLUMN IF NOT EXISTS overlap_lane TEXT NOT NULL DEFAULT 'host';

-- Constraint steps are guarded so a replay finishes instead of failing. The
-- migrator runs this script and then records it in `_migrations` as two steps;
-- a deploy cut between them runs the script again on the next boot. The
-- columns above already use IF NOT EXISTS; each step below checks the catalog
-- first, and the whole block still runs inside the script's one transaction.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'booking'::regclass AND conname = 'booking_no_overlap_event'
  ) THEN
    ALTER TABLE booking ADD CONSTRAINT booking_no_overlap_event
      EXCLUDE USING gist (
        host_member_id WITH =,
        event_type_id WITH =,
        int8range(start_ms, end_ms, '[)') WITH &&
      ) WHERE (status IN ('accepted', 'pending') AND host_member_id IS NOT NULL AND event_type_id IS NOT NULL);
  END IF;

  -- Done already when booking_no_overlap is the lane-aware one.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'booking'::regclass AND conname = 'booking_no_overlap'
      AND pg_get_constraintdef(oid) LIKE '%overlap_lane%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'booking'::regclass AND conname = 'booking_no_overlap_lane'
    ) THEN
      ALTER TABLE booking ADD CONSTRAINT booking_no_overlap_lane
        EXCLUDE USING gist (
          host_member_id WITH =,
          overlap_lane WITH =,
          int8range(start_ms, end_ms, '[)') WITH &&
        ) WHERE (status IN ('accepted', 'pending') AND host_member_id IS NOT NULL);
    END IF;
    ALTER TABLE booking DROP CONSTRAINT IF EXISTS booking_no_overlap;
    ALTER TABLE booking RENAME CONSTRAINT booking_no_overlap_lane TO booking_no_overlap;
  END IF;
END
$$;

RESET statement_timeout;
RESET lock_timeout;
