---
"@slate/db": minor
"@slate/types": minor
"@slate/shared": major
---

Concurrent bookings: a per-event setting, off by default, *Allow bookings at the
same time as my other events* (personal events). A booking of such an event
blocks only that same event for the host, and the host's other bookings (normal
events, host events, holds) do not block it, so one host can take two in-person
events at 9:00 with no calendar connected. Two guests still cannot book the same
time on the same event, even if the setting was flipped between their bookings:
the same event always competes with itself. Normal events behave exactly as
before. Busy time on a connected calendar still blocks every event.

Each booking and hold now carries an `overlap_lane` (`'host'`, or the event type's
id). Every host-busy read and overlap check counts the lane of the event being
evaluated plus every booking or hold of the same event type (`OverlapScope`,
`bookingCompetesSql`, `holdCompetesSql`). Postgres migration 0042 (SQLite 0041)
adds the columns and two EXCLUDE constraints, host + lane and host + event type
(`booking_no_overlap`, `booking_no_overlap_event`), built before the old one is
dropped and bounded by `lock_timeout`. `@slate/db` adds `allowConcurrentBookings`
to the event type view and row; `@slate/types` adds it to the event type input;
`@slate/shared` adds the EN and ES copy under
`admin.eventTypes.editor.concurrentBookings` (a required `BookingMessages`
member, hence major). Exposed as `allow_concurrent_bookings` on the MCP
`get_event_type` tool.
