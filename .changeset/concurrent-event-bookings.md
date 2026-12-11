---
"@slate/db": minor
"@slate/types": minor
"@slate/shared": minor
"@slate/api": minor
"@slate/web": minor
---

Concurrent bookings: a per-event setting, off by default, *Allow bookings at the
same time as my other events* (personal events). A booking of such an event
blocks only that same event for the host, and the host's other bookings (normal
events, host events, holds) do not block it, so one host can take two in-person
events at 9:00 with no calendar connected. Two guests still cannot book the same
time on the same event; normal events behave exactly as before. Busy time on a
connected calendar still blocks every event.

Each booking and hold now carries an `overlap_lane` (`'host'`, or the event type's
id), every host-busy read and overlap check is scoped to the lane of the event
being evaluated, and the Postgres `booking_no_overlap` EXCLUDE also compares it.
Migration 0042 (Postgres) / 0041 (SQLite) adds the columns and builds the new
constraint before dropping the old one. Exposed as `allowConcurrentBookings` on
the admin event-type API and `allow_concurrent_bookings` on the MCP
`get_event_type` tool.
