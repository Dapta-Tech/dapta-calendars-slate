import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@slate/db';
import { DaptiToolsController } from './dapti-tools.controller';
import { DAPTI_SERVICE_TOKEN_HEADER } from './dapti-tools';
import { McpGateway } from './mcp/mcp.gateway';
import { bootHarness, errorText, idem, structured, type Harness } from './mcp/mcp-harness';

/**
 * The internal tool door on the real app: the switch (404), the key (401), who
 * the person is in the account (member, admin, staff, refused), and that a call
 * runs the SAME `McpGateway.execute` the public `/mcp` endpoint runs.
 */

// Two apps boot here, and the whole suite runs files in parallel: leave room before a slow machine calls it a failure.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 60_000 });

const KEY = 'dapti-spec-service-key-0123456789abcdef';
const WORKSPACE = '3b2c1f4e-9a7d-4c1e-8f20-5d6e7a8b9c01';
const OTHER_WORKSPACE = '77aa11bb-22cc-4dd3-8ee4-ff5566778899';
const STAFF_EMAIL = 'ana@operator.example';

const TOOLS_PATH = '/internal/dapti/tools';
const authed = { [DAPTI_SERVICE_TOKEN_HEADER]: KEY };

let off: Harness;
let h: Harness;
let introId: string;
let staffLines: string[];

const adminSub = `iam-admin-${randomUUID().slice(0, 8)}`;
const ownerSub = `iam-owner-${randomUUID().slice(0, 8)}`;
const memberSub = `iam-member-${randomUUID().slice(0, 8)}`;
const disabledSub = `iam-disabled-${randomUUID().slice(0, 8)}`;
const strangerSub = `iam-stranger-${randomUUID().slice(0, 8)}`;
const staffSub = `iam-staff-${randomUUID().slice(0, 8)}`;

async function addMember(role: 'owner' | 'admin' | 'member', externalId: string, status: 'active' | 'disabled' = 'active'): Promise<string> {
  const id = randomUUID();
  await h.db.run(
    sql`INSERT INTO member (id, account_id, handle, display_name, email, role, status, external_id, created_at)
        VALUES (${id}, ${h.accountId}, ${`d-${id.slice(0, 8)}`}, ${`Door ${role}`}, ${`${id.slice(0, 8)}@acme.test`}, ${role}, ${status}, ${externalId}, ${Date.now()})`,
  );
  return id;
}

function call(name: string, body: unknown, headers: Record<string, string> = authed, path = `${TOOLS_PATH}/${name}`) {
  return h.post(body, headers, path);
}

const scopeOf = (sub: string, email?: string, workspace = WORKSPACE) => ({
  iam_user_id: sub,
  iam_workspace_id: workspace,
  ...(email ? { iam_user_email: email } : {}),
});

beforeAll(async () => {
  off = await bootHarness({});
  h = await bootHarness({ DAPTI_SERVICE_KEY: KEY, OPERATOR_EMAIL_DOMAIN: '@operator.example' });
  staffLines = [];
  h.app.get(DaptiToolsController).staffLogSink = (line) => staffLines.push(line);
  await h.db.run(sql`UPDATE account SET external_id = ${WORKSPACE} WHERE id = ${h.accountId}`);
  await h.db.run(sql`UPDATE account SET external_id = ${OTHER_WORKSPACE} WHERE id = ${h.other.accountId}`);
  introId = (await h.db.get<{ id: string }>(sql`SELECT id FROM event_type WHERE slug = 'intro-call' AND account_id = ${h.accountId}`))!.id;
  await addMember('admin', adminSub);
  await addMember('member', memberSub);
  await addMember('member', disabledSub, 'disabled');
  await h.db.run(sql`UPDATE member SET external_id = ${ownerSub} WHERE account_id = ${h.accountId} AND role = 'owner'`);
});
afterAll(async () => {
  await off.close();
  await h.close();
});

describe('the switch', () => {
  it('answers 404, like a route that does not exist, with no DAPTI_SERVICE_KEY: key or no key', async () => {
    for (const headers of [{}, authed]) {
      const manifest = await fetch(`${off.base}${TOOLS_PATH}`, { headers });
      expect(manifest.status).toBe(404);
      // Word for word what Nest says of a route that was never there.
      expect(await manifest.json()).toEqual({ message: 'Cannot GET /internal/dapti/tools', error: 'Not Found', statusCode: 404 });
      const run = await off.post({ scope: scopeOf(ownerSub) }, headers, `${TOOLS_PATH}/whoami`);
      expect(run.status).toBe(404);
    }
  });

  it('answers 404 to a request that did not come from inside the cluster, before reading the key', async () => {
    for (const headers of [{ ...authed, 'x-amzn-trace-id': 'Root=1-67891233-abcdef012345678912345678' }]) {
      expect((await fetch(`${h.base}${TOOLS_PATH}`, { headers })).status).toBe(404);
      expect((await call('whoami', { scope: scopeOf(ownerSub) }, headers)).status).toBe(404);
    }
    expect((await fetch(`${h.base}/INTERNAL/dapti/tools`, { headers: authed })).status).toBe(404);
    expect((await call('whoami', { scope: scopeOf(ownerSub) }, authed, '/Internal/dapti/tools/whoami')).status).toBe(404);
  });
});

describe('the service key', () => {
  it('refuses a missing or wrong key with 401 on both routes', async () => {
    for (const headers of [{} as Record<string, string>, { [DAPTI_SERVICE_TOKEN_HEADER]: 'wrong' }, { [DAPTI_SERVICE_TOKEN_HEADER]: KEY.toUpperCase() }]) {
      expect((await fetch(`${h.base}${TOOLS_PATH}`, { headers })).status).toBe(401);
      const res = await call('whoami', { scope: scopeOf(ownerSub) }, headers);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid service token.' } });
    }
  });

  it('serves the manifest with the key, uncached, with a stable version', async () => {
    const a = await fetch(`${h.base}${TOOLS_PATH}`, { headers: authed });
    expect(a.status).toBe(200);
    expect(a.headers.get('cache-control')).toBe('no-store');
    const body = (await a.json()) as { version: string; tools: { name: string }[] };
    expect(body.tools).toHaveLength(33);
    const b = (await (await fetch(`${h.base}${TOOLS_PATH}`, { headers: authed })).json()) as { version: string };
    expect(b.version).toBe(body.version);
  });
});

describe('the call route: envelope and who the person is', () => {
  it('404s an unknown tool and 400s a bad envelope, after the key', async () => {
    expect((await call('no_such_tool', { scope: scopeOf(ownerSub) })).status).toBe(404);
    for (const bad of [{}, { scope: { iam_user_id: 'x' } }, { scope: scopeOf(ownerSub), args: 'nope' }, { scope: { ...scopeOf(ownerSub), iam_user_id: '' } }]) {
      const res = await call('whoami', bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Body failed validation.' } });
    }
  });

  it('404s an unknown workspace, a local-only one and a name that matches no account', async () => {
    for (const ws of [randomUUID(), 'local:abc', 'dev:ana@example.test', h.accountId, 'acme']) {
      const res = await call('whoami', { scope: scopeOf(ownerSub, undefined, ws) });
      expect(res.status, ws).toBe(404);
    }
  });

  it('refuses a person with no membership there, with 403 and the same body whatever the reason', async () => {
    const bodies: unknown[] = [];
    for (const sub of [strangerSub, memberSub, disabledSub]) {
      const res = await call('whoami', { scope: scopeOf(sub) });
      expect(res.status, sub).toBe(403);
      bodies.push(await res.json());
    }
    expect(bodies[0]).toEqual({ error: { code: 'NOT_A_MEMBER', message: 'The user is not an active owner or admin of this workspace.' } });
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });

  it('never trusts a staff flag, args or a lookalike email: all refused', async () => {
    const flagged = await call('whoami', { scope: { ...scopeOf(strangerSub), staff: true, is_staff: true, is_dapta_team: true }, args: { staff: true } });
    expect(flagged.status).toBe(403);
    for (const email of ['x@evil-operator.com', 'x@sub.operator.example', 'evil@x.com@operator.example', 'ana@operator.example.evil.test', 'ana@other.example']) {
      expect((await call('whoami', { scope: scopeOf(strangerSub, email) })).status, email).toBe(403);
    }
    // Unknown scope keys are dropped, not an error.
    expect((await call('whoami', { scope: { ...scopeOf(ownerSub), iam_user_email: undefined, extra: 1 } })).status).toBe(200);
  });

  it('refuses staff whose own membership is disabled: a membership is never replaced', async () => {
    const res = await call('whoami', { scope: scopeOf(disabledSub, STAFF_EMAIL) });
    expect(res.status).toBe(403);
  });

  it('does not let one account\'s admin act in another account', async () => {
    const res = await call('whoami', { scope: scopeOf(adminSub, undefined, OTHER_WORKSPACE) });
    expect(res.status).toBe(403);
  });
});

describe('a call acts as the person, through the MCP endpoint\'s own path', () => {
  it('runs a READ as an admin of the account, and answers the tool result unchanged', async () => {
    const res = await call('list_event_types', { scope: scopeOf(adminSub), args: {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    const types = structured<{ event_types: { id: string; title: string }[] }>(body).event_types;
    expect(types.map((t) => t.id)).toContain(introId);

    // The same read over /mcp with an API key of the same account sees the same event types.
    const c = await h.connect(await h.key(['event-types:read']));
    const viaMcp = structured<{ event_types: { id: string }[] }>(await c.callTool({ name: 'list_event_types', arguments: {} }));
    expect(types.map((t) => t.id).sort()).toEqual(viaMcp.event_types.map((t) => t.id).sort());
  });

  it('runs a WRITE: the booking is cancelled, an MCP read sees it, and the audit line says channel dapti', async () => {
    const uid = await h.newBooking();
    h.audit.length = 0;
    const res = await call('cancel_booking', { scope: scopeOf(adminSub), args: { booking_uid: uid, idempotency_key: idem('door-cancel-00001') } });
    expect(res.status).toBe(200);
    expect(structured<{ booking: { status: string } }>(await res.json()).booking.status).toBe('cancelled');

    const c = await h.connect(await h.key(['bookings:read']));
    const seen = structured<{ booking: { status: string } }>(await c.callTool({ name: 'get_booking', arguments: { booking_uid: uid } }));
    expect(seen.booking.status).toBe('cancelled');

    const lines = h.audit.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['tool'] === 'cancel_booking');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ msg: 'mcp.tool_call', channel: 'dapti', result: 'ok', accountId: h.accountId, caller: expect.stringMatching(/^login:/) });
    expect(lines[0]).not.toHaveProperty('via');
    expect(JSON.stringify(lines[0])).not.toContain(adminSub);
  });

  it('retries the same write safely with the same idempotency key', async () => {
    const uid = await h.newBooking();
    const args = { booking_uid: uid, idempotency_key: idem('door-cancel-00002') };
    const first = structured<{ booking: { status: string } }>(await (await call('cancel_booking', { scope: scopeOf(adminSub), args })).json());
    const again = structured<{ booking: { status: string } }>(await (await call('cancel_booking', { scope: scopeOf(adminSub), args })).json());
    expect(again.booking.status).toBe(first.booking.status);
  });

  it('keeps tenancy: a booking of another account is NOT_FOUND through the door', async () => {
    const res = await call('get_booking', { scope: scopeOf(adminSub), args: { booking_uid: h.other.bookingUid } });
    expect(res.status).toBe(200);
    expect(errorText(await res.json())).toContain('NOT_FOUND');
  });

  it('ignores workspace_id and account_id in the arguments: the pinned account is the only one', async () => {
    const res = await call('whoami', { scope: scopeOf(adminSub), args: { workspace_id: OTHER_WORKSPACE, account_id: h.other.accountId } });
    expect(res.status).toBe(200);
    const who = structured<{ account: { code: string } }>(await res.json());
    expect(who.account.code).toBe('acme');
    const list = await call('get_booking', { scope: scopeOf(adminSub), args: { booking_uid: h.other.bookingUid, account_id: h.other.accountId, workspace_id: OTHER_WORKSPACE } });
    expect(errorText(await list.json())).toContain('NOT_FOUND');
  });

  it('answers arguments that fail the tool\'s schema as a tool error with 200, naming the field and never its value', async () => {
    const res = await call('cancel_booking', { scope: scopeOf(adminSub), args: { booking_uid: 12345, secret: 'x' } });
    expect(res.status).toBe(200);
    const text = errorText(await res.json());
    expect(text).toContain('VALIDATION_FAILED');
    expect(text).toContain('booking_uid');
    expect(text).not.toContain('12345');
  });

  it('matches an upper-case copy of a UUID-shaped user id to the same member', async () => {
    const sub = randomUUID();
    await addMember('admin', sub);
    h.audit.length = 0;
    const res = await call('list_event_types', { scope: scopeOf(sub.toUpperCase()) });
    expect(res.status).toBe(200);
    expect(JSON.parse(h.audit.at(-1)!)).not.toHaveProperty('via');
  });

  it('keeps one hold and idempotency namespace whatever the casing of the user id', async () => {
    const sub = randomUUID();
    await addMember('admin', sub);
    const uid = await h.newBooking();
    const args = { booking_uid: uid, idempotency_key: idem('door-case-000001') };
    const first = await (await call('cancel_booking', { scope: scopeOf(sub), args })).json();
    h.audit.length = 0;
    const again = await (await call('cancel_booking', { scope: scopeOf(sub.toUpperCase()), args })).json();
    // The retry under another spelling is the SAME action replayed, not a second one: same result, and no second cancellation.
    expect(structured<{ booking: { status: string } }>(again)).toEqual(structured<{ booking: { status: string } }>(first));
    expect(await h.db.get(sql`SELECT 1 AS n FROM booking WHERE uid = ${uid} AND status = 'cancelled'`)).toBeTruthy();
  });

  it('acts as the owner too, with the owner\'s own member', async () => {
    const res = await call('whoami', { scope: scopeOf(ownerSub) });
    expect(res.status).toBe(200);
    expect(structured<{ account: { code: string } }>(await res.json()).account.code).toBe('acme');
  });

  it('refuses at once when the member is disabled after being allowed (read fresh on every call)', async () => {
    const sub = `iam-flip-${randomUUID().slice(0, 8)}`;
    const id = await addMember('admin', sub);
    expect((await call('list_event_types', { scope: scopeOf(sub) })).status).toBe(200);
    await h.db.run(sql`UPDATE member SET status = 'disabled' WHERE id = ${id}`);
    expect((await call('list_event_types', { scope: scopeOf(sub) })).status).toBe(403);
  });

  it('refuses a plain member before any tool runs, as an external sign-in on /mcp is', async () => {
    const res = await call('list_members', { scope: scopeOf(memberSub) });
    expect(res.status).toBe(403);
  });
});

describe('public links are pinned to the account', () => {
  const OWN = 'https://calendar.example.test/acme/alex-rivera/intro-call';
  const OTHER = 'https://calendar.example.test/globex/bo/chat';
  const attendee = { name: 'Pat', email: 'pat@example.test', time_zone: 'UTC' };
  const count = async (table: string) => Number((await h.db.get<{ n: number | string }>(sql`SELECT COUNT(*) AS n FROM ${sql.raw(table)}`))!.n);

  it('refuses a link of another account on every tool that resolves one, with no write', async () => {
    const bookings = await count('booking');
    const start = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const attempts: [string, Record<string, unknown>][] = [
      ['find_available_slots', { booking_page_url: OTHER, time_zone: 'UTC' }],
      ['hold_slot', { booking_page_url: OTHER, start, time_zone: 'UTC', idempotency_key: idem('pin-hold-000001') }],
      ['book_meeting', { booking_page_url: OTHER, start, attendee, idempotency_key: idem('pin-book-000001') }],
      ['find_team_slots', { account_code: 'globex', team_slug: 'any', time_zone: 'UTC' }],
      ['book_team_meeting', { account_code: 'globex', team_slug: 'any', event_slug: 'any', start, attendee, idempotency_key: idem('pin-team-000001') }],
    ];
    for (const [name, args] of attempts) {
      const res = await call(name, { scope: scopeOf(adminSub), args });
      expect(res.status, name).toBe(200);
      expect(errorText(await res.json()), name).toContain('WORKSPACE_MISMATCH');
    }
    expect(await count('booking')).toBe(bookings);
  });

  it('never falls back to an anonymous booking when the member is disabled between the door and the tool', async () => {
    const found = await call('find_available_slots', { scope: scopeOf(adminSub), args: { booking_page_url: OWN, time_zone: 'UTC' } });
    const start = structured<{ days: { slots: { start: string }[] }[] }>(await found.json()).days.flatMap((d) => d.slots)[4]!.start;
    const gateway = h.app.get(McpGateway);
    const execute = gateway.execute.bind(gateway);
    const bookings = await count('booking');
    const attempts: [string, Record<string, unknown>][] = [
      ['find_available_slots', { booking_page_url: OWN, time_zone: 'UTC' }],
      ['hold_slot', { booking_page_url: OWN, start, time_zone: 'UTC', idempotency_key: idem('race-hold-000001') }],
      ['book_meeting', { booking_page_url: OWN, start, attendee, idempotency_key: idem('race-book-000001') }],
    ];
    for (const [name, args] of attempts) {
      const sub = `iam-race-${randomUUID().slice(0, 8)}`;
      const id = await addMember('admin', sub);
      const spy = vi.spyOn(gateway, 'execute').mockImplementationOnce(async (...params) => {
        await h.db.run(sql`UPDATE member SET status = 'disabled' WHERE id = ${id}`);
        return execute(...params);
      });
      const res = await call(name, { scope: scopeOf(sub), args });
      spy.mockRestore();
      expect(res.status, name).toBe(200);
      expect(errorText(await res.json()), name).toContain('FORBIDDEN');
    }
    expect(await count('booking')).toBe(bookings);
  });

  it('works for a link of the pinned account, and the same link is untouched over /mcp', async () => {
    const res = await call('find_available_slots', { scope: scopeOf(adminSub), args: { booking_page_url: OWN, time_zone: 'UTC' } });
    expect(res.status).toBe(200);
    const slots = structured<{ days: { slots: { start: string }[] }[] }>(await res.json()).days.flatMap((d) => d.slots);
    expect(slots.length).toBeGreaterThan(0);
    const held = await call('hold_slot', { scope: scopeOf(adminSub), args: { booking_page_url: OWN, start: slots[2]!.start, time_zone: 'UTC', idempotency_key: idem('pin-hold-000002') } });
    expect(structured<{ hold: { hold_id: string } }>(await held.json()).hold.hold_id).toMatch(/^hold_/);
    // Anonymous /mcp is not pinned: another account's public link still works there.
    const anon = await h.connect();
    expect(structured(await anon.callTool({ name: 'find_available_slots', arguments: { booking_page_url: OTHER, time_zone: 'UTC' } }))).toBeDefined();
  });
});

describe('staff', () => {
  it('lets staff with no membership of their own act as the account\'s owner, under a staff identity, without writing a row', async () => {
    const before = (await h.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM member WHERE account_id = ${h.accountId}`))!.n;
    h.audit.length = 0;
    staffLines.length = 0;
    const res = await call('list_event_types', { scope: scopeOf(staffSub, STAFF_EMAIL), args: {} });
    expect(res.status).toBe(200);
    expect(structured<{ event_types: unknown[] }>(await res.json()).event_types.length).toBeGreaterThan(0);

    const after = (await h.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM member WHERE account_id = ${h.accountId}`))!.n;
    expect(Number(after)).toBe(Number(before));

    const line = JSON.parse(h.audit.at(-1)!) as Record<string, unknown>;
    expect(line).toMatchObject({ channel: 'dapti', via: 'staff_entry', tool: 'list_event_types', caller: expect.stringMatching(/^dapti:/) });
    expect(JSON.stringify(line)).not.toContain(staffSub);
    expect(JSON.parse(staffLines[0]!)).toMatchObject({ msg: 'dapti.staff_access', channel: 'dapti', accountId: h.accountId, tool: 'list_event_types' });
    expect(staffLines[0]).not.toContain(staffSub);
    expect(staffLines[0]).not.toContain(STAFF_EMAIL);
  });

  it('lets staff write, through the same path', async () => {
    const uid = await h.newBooking();
    const res = await call('cancel_booking', { scope: scopeOf(staffSub, STAFF_EMAIL), args: { booking_uid: uid, idempotency_key: idem('door-staff-0001') } });
    expect(structured<{ booking: { status: string } }>(await res.json()).booking.status).toBe('cancelled');
  });

  it('is judged on the email of every call: the same person, no longer staff, is refused', async () => {
    expect((await call('whoami', { scope: scopeOf(staffSub, STAFF_EMAIL) })).status).toBe(200);
    expect((await call('whoami', { scope: scopeOf(staffSub, 'ana@gmail.com') })).status).toBe(403);
    expect((await call('whoami', { scope: scopeOf(staffSub) })).status).toBe(403);
  });

  it('lets staff in only on an account the identity service owns', async () => {
    const id = randomUUID();
    await h.db.run(sql`INSERT INTO account (id, code, name, external_id, onboarding_completed_at, created_at) VALUES (${id}, 'localonly', 'Local only', 'local:xyz', ${Date.now()}, ${Date.now()})`);
    expect((await call('whoami', { scope: scopeOf(staffSub, STAFF_EMAIL, 'local:xyz') })).status).toBe(404);
  });

  it('refuses staff who hold a pending invitation or an unbound disabled row in the account, found by email', async () => {
    for (const status of ['invited', 'disabled']) {
      const email = `${status}-staff@operator.example`;
      await h.db.run(
        sql`INSERT INTO member (id, account_id, handle, display_name, email, role, status, created_at)
            VALUES (${randomUUID()}, ${h.accountId}, ${`i-${randomUUID().slice(0, 8)}`}, 'Invited', ${email}, 'member', ${status}, ${Date.now()})`,
      );
      const res = await call('whoami', { scope: scopeOf(`iam-new-${status}`, email.replace(status, status.toUpperCase())) });
      expect(res.status, status).toBe(403);
    }
    // Staff with no row at all still enter.
    expect((await call('whoami', { scope: scopeOf('iam-fresh-staff', 'fresh@operator.example') })).status).toBe(200);
  });

  it('a person who is staff and an active admin acts as that member, not as staff', async () => {
    const sub = `iam-both-${randomUUID().slice(0, 8)}`;
    await addMember('admin', sub);
    h.audit.length = 0;
    expect((await call('list_event_types', { scope: scopeOf(sub, STAFF_EMAIL) })).status).toBe(200);
    expect(JSON.parse(h.audit.at(-1)!)).not.toHaveProperty('via');
  });
});

describe('without the operator domain', () => {
  it('nobody is staff when OPERATOR_EMAIL_DOMAIN is unset', async () => {
    const plain = await bootHarness({ DAPTI_SERVICE_KEY: KEY });
    try {
      await plain.db.run(sql`UPDATE account SET external_id = ${WORKSPACE} WHERE id = ${plain.accountId}`);
      const res = await plain.post({ scope: scopeOf(staffSub, STAFF_EMAIL) }, authed, `${TOOLS_PATH}/whoami`);
      expect(res.status).toBe(403);
    } finally {
      await plain.close();
    }
  });
});
