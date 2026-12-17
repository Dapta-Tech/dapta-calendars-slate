---
"@slate/api": minor
---

Internal Dapti tool door: `GET /internal/dapti/tools` and
`POST /internal/dapti/tools/:name` run the MCP tools through the same
`McpGateway.execute` as `/mcp` for a server-to-server assistant, as an active
owner or admin of the pinned account, or as staff (verified email on
`OPERATOR_EMAIL_DOMAIN`). Both answer 404 unless `DAPTI_SERVICE_KEY` is set.
A public booking link of another account than the pinned one is refused with
`WORKSPACE_MISMATCH`, and a pending invitation is never replaced by staff
access. See ADR 0013.
