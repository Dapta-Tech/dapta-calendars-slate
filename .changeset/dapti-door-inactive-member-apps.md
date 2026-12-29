---
"@slate/api": patch
---

Internal Dapti tool door: a call whose member is disabled between the door's
check and the tool is refused with `FORBIDDEN`. Before, a public tool ran as an
anonymous caller. The public `/mcp` endpoint does not change.
