---
"@slate/api": minor
"@slate/web": minor
---

An event type's editor gains *Allow bookings at the same time as my other events*
(personal events, off by default), the admin event-type API reads and writes
`allowConcurrentBookings`, and the MCP `get_event_type` tool returns
`allow_concurrent_bookings`. A hold or booking of one event never blocks the
host's other events in this mode, but the event always blocks itself. See
`concurrent-event-bookings.md`.
