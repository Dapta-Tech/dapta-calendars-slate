---
"@slate/db": patch
---

Deleting an event type also deletes its one-off links, and so do removing a member (with their events) and the demo reseed. Before, the links stayed in the database with their tokens after the event was gone.
