---
"@slate/db": patch
"@slate/shared": patch
---

Check attendee and guest email syntax before writing a booking, taking a seat,
or adding people. A malformed address rejects the whole request so callers can
correct it and retry with everyone included. Stored addresses keep their case
and plus tags, with surrounding whitespace trimmed.
