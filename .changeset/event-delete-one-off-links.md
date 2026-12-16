---
"@slate/db": patch
---

Deleting an event type also deletes its one-off links. Before, the links stayed in the database with their tokens after the event was gone.
