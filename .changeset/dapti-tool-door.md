---
"@slate/config": patch
---

`DAPTI_SERVICE_KEY` joins the server env schema: an optional shared service key
(32 characters or more when set; blank reads as unset) that turns on the
internal Dapti tool door. Unset, which is the default, nothing changes.
