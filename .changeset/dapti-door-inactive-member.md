---
"@slate/config": patch
---

`DAPTI_SERVICE_KEY` is trimmed before its length is checked, so spaces around a
short key no longer count towards the 32 characters.
