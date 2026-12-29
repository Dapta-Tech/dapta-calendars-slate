---
"@slate/api": patch
---

A team booking made through the machine API now names the host's email:
`host` is `{memberId, name, email}`. An agent can match it to its own people,
for example to hand the conversation to whoever took the meeting. The key is
account-scoped, so it only ever names a member of the caller's own account.
If the host cannot be read once the booking is made, the answer is still the
booking, with `email: null` (and, on a replay, `name: null`).
