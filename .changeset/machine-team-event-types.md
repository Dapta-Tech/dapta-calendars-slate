---
"@slate/api": minor
---

The machine API books team event types. `GET /v1/machine/availability` and
`POST /v1/machine/bookings` addressed by `eventTypeId` used to answer 404 for a
team event type, so an agent could only offer and book personal ones.

- A team event type's availability is the times at least one of its hosts can
  take, the same answer as the public team page.
- A booking goes through the team path, which picks the host by the team's rule
  (round-robin, fixed hosts, collective) and checks each candidate's calendar
  fresh. The response is the usual machine envelope plus `host`
  (`{memberId, name}`), so the agent can tell the invitee who they will meet.
- Attendees are validated as on personal bookings (a bad email is a 400 naming
  `attendees[0].email`), and a retry with the same `Idempotency-Key` answers
  the booking the first request made instead of booking again.
- An API key scoped to event types is honored for team event types; personal
  event types behave exactly as before.
