import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { sql } from '@slate/db';
import { bootHarness, type Harness } from './mcp/mcp-harness';

/** While true, the controller's read of the assigned host fails like a dropped connection. */
const memberLookup = vi.hoisted(() => ({ fails: false }));

vi.mock('@slate/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@slate/db')>();
  return {
    ...actual,
    getMemberById: async (...args: Parameters<typeof actual.getMemberById>) => {
      if (memberLookup.fails) throw new Error('connection terminated');
      return actual.getMemberById(...args);
    },
  };
});

type Host = { memberId: string; name: string | null; email: string | null };

/**
 * The machine surface addresses a TEAM event type by `eventTypeId`, the way
 * agents are configured. It used to resolve only personal event types and
 * answered 404 for a team one, so an agent could not offer or book a team's
 * round-robin meeting. Availability is now the union across the team's hosts
 * and a booking goes through the team path, which picks the host.
 */
describe('machine routes: team event types by eventTypeId', () => {
  let h: Harness;
  let teamEventId: string;
  let personalEventId: string;
  let teamHostIds: string[];

  beforeAll(async () => {
    h = await bootHarness();
    teamEventId = (await h.db.get<{ id: string }>(
      sql`SELECT id FROM event_type WHERE account_id = ${h.accountId} AND slug = 'team-demo'`,
    ))!.id;
    personalEventId = (await h.db.get<{ id: string }>(
      sql`SELECT id FROM event_type WHERE account_id = ${h.accountId} AND slug = 'intro-call'`,
    ))!.id;
    teamHostIds = (
      await h.db.all<{ member_id: string }>(
        sql`SELECT member_id FROM event_type_host WHERE event_type_id = ${teamEventId}`,
      )
    ).map((r) => r.member_id);
  });
  afterEach(() => {
    memberLookup.fails = false;
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await h.close();
  });

  const window = () => {
    const from = new Date(Date.now() + 86_400_000).toISOString();
    const to = new Date(Date.now() + 8 * 86_400_000).toISOString();
    return { from, to };
  };

  async function availability(key: string, eventTypeId: string) {
    const { from, to } = window();
    return fetch(
      `${h.base}/v1/machine/availability?eventTypeId=${eventTypeId}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&timeZone=UTC`,
      { headers: { authorization: `Bearer ${key}` } },
    );
  }

  async function book(key: string, eventTypeId: string, startUtc: string, email: string, idempotencyKey?: string) {
    return fetch(`${h.base}/v1/machine/bookings`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: JSON.stringify({
        eventTypeId,
        startUtc,
        attendees: [{ name: 'Lead Person', email, timeZone: 'UTC' }],
      }),
    });
  }

  async function firstTeamSlot(key: string): Promise<string> {
    const res = await availability(key, teamEventId);
    const body = (await res.json()) as { slots: Array<{ startUtc: string }> };
    return body.slots[0]!.startUtc;
  }

  it('GET /v1/machine/availability answers a team event type with its open times', async () => {
    const key = await h.key(['availability:read']);
    const res = await availability(key, teamEventId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { eventType: { slug: string }; slots: Array<{ startUtc: string }> };
    expect(body.eventType.slug).toBe('team-demo');
    expect(body.slots.length).toBeGreaterThan(0);
  });

  it('POST /v1/machine/bookings books a team event type and names the assigned host', async () => {
    const key = await h.key(['availability:read', 'bookings:write']);
    const startUtc = await firstTeamSlot(key);
    const res = await book(key, teamEventId, startUtc, 'lead-one@example.test');
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      uid: string;
      status: string;
      startUtc: string;
      attendees: Array<{ email: string }>;
      host: Host;
    };
    expect(body.status).toBe('accepted');
    expect(body.startUtc).toBe(startUtc);
    expect(body.attendees[0]!.email).toBe('lead-one@example.test');
    expect(teamHostIds).toContain(body.host.memberId);
    expect(body.host.name).toBeTruthy();
    const hostMember = await h.db.get<{ email: string | null }>(
      sql`SELECT email FROM member WHERE id = ${body.host.memberId}`,
    );
    expect(hostMember?.email).toBeTruthy();
    expect(body.host.email).toBe(hostMember!.email);
    const row = await h.db.get<{ event_type_id: string; host_member_id: string }>(
      sql`SELECT event_type_id, host_member_id FROM booking WHERE uid = ${body.uid}`,
    );
    expect(row).toEqual({ event_type_id: teamEventId, host_member_id: body.host.memberId });
  });

  it('round-robin: a second booking at the same time goes to the other host', async () => {
    const key = await h.key(['availability:read', 'bookings:write']);
    const { slots } = (await (await availability(key, teamEventId)).json()) as { slots: Array<{ startUtc: string }> };
    // A slot no other test has booked: the last one in the window.
    const startUtc = slots[slots.length - 1]!.startUtc;
    const first = (await (await book(key, teamEventId, startUtc, 'rr-a@example.test')).json()) as { host: { memberId: string } };
    const res = await book(key, teamEventId, startUtc, 'rr-b@example.test');
    expect(res.status).toBe(201);
    const second = (await res.json()) as { host: { memberId: string } };
    expect(second.host.memberId).not.toBe(first.host.memberId);
    expect(new Set([first.host.memberId, second.host.memberId])).toEqual(new Set(teamHostIds));
  });

  it('a retried team booking with the same Idempotency-Key does not book twice', async () => {
    const key = await h.key(['availability:read', 'bookings:write']);
    const { slots } = (await (await availability(key, teamEventId)).json()) as { slots: Array<{ startUtc: string }> };
    const startUtc = slots[Math.floor(slots.length / 2)]!.startUtc;
    const a = (await (await book(key, teamEventId, startUtc, 'retry@example.test', 'team-retry-1')).json()) as { uid: string; host: Host };
    const b = (await (await book(key, teamEventId, startUtc, 'retry@example.test', 'team-retry-1')).json()) as { uid: string; host: Host };
    expect(b.uid).toBe(a.uid);
    expect(a.host.email).toBeTruthy();
    expect(b.host).toEqual(a.host);
  });

  it('a failed host lookup costs a committed booking its host details, never its answer', async () => {
    const key = await h.key(['availability:read', 'bookings:write']);
    const { slots } = (await (await availability(key, teamEventId)).json()) as { slots: Array<{ startUtc: string }> };
    const startUtc = slots[slots.length - 5]!.startUtc;
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    memberLookup.fails = true;
    const first = await book(key, teamEventId, startUtc, 'lookup-down@example.test', 'team-lookup-down');
    expect(first.status).toBe(201);
    const a = (await first.json()) as { uid: string; status: string; startUtc: string; host: Host };
    expect(a).toMatchObject({ status: 'accepted', startUtc });
    expect(teamHostIds).toContain(a.host.memberId);
    const member = (await h.db.get<{ display_name: string; email: string }>(
      sql`SELECT display_name, email FROM member WHERE id = ${a.host.memberId}`,
    ))!;
    expect(a.host).toEqual({ memberId: a.host.memberId, name: member.display_name, email: null });

    // A replay has no other source for the name, and gets both back with the lookup.
    const replay = await book(key, teamEventId, startUtc, 'lookup-down@example.test', 'team-lookup-down');
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual({ ...a, host: { memberId: a.host.memberId, name: null, email: null } });
    memberLookup.fails = false;
    const healed = await book(key, teamEventId, startUtc, 'lookup-down@example.test', 'team-lookup-down');
    expect(await healed.json()).toEqual({ ...a, host: { ...a.host, email: member.email } });

    const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(a.host.memberId));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).not.toContain(member.email);
  });

  it('confines an existing booking key to its original event type', async () => {
    const team = await h.key(['availability:read', 'bookings:write'], { eventTypeIds: [teamEventId] });
    const personal = await h.key(['bookings:write'], { eventTypeIds: [personalEventId] });
    const start = await firstTeamSlot(team);
    const created = await book(team, teamEventId, start, ' José@bücher.example ', 'team-only');
    expect(created.status).toBe(201);
    const saved = await created.json() as { attendees: { email: string }[] };
    expect(saved.attendees[0]?.email).toBe('José@bücher.example');
    const conflict = await book(personal, personalEventId, start, 'other@example.test', 'team-only');
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: 'IDEMPOTENCY_KEY_REUSED',
      message: 'Key already used for another event type.',
    });
  });

  it('returns one result for concurrent team retries without duplicating a booking', async () => {
    const key = await h.key(['availability:read', 'bookings:write']);
    const slots = (await (await availability(key, teamEventId)).json() as { slots: {startUtc: string}[] }).slots;
    const responses = await Promise.all([1, 3].map(i =>
      book(key, teamEventId, slots[i]!.startUtc, 'retry@example.test', 'same-team-key')));
    expect(responses.map(r => r.status)).toEqual([201, 201]);
    const ids = await Promise.all(responses.map(async r => ((await r.json()) as { uid: string }).uid));
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toEqual(ids[0]);
  });

  it('a key scoped to the team event type may use it', async () => {
    const key = await h.key(['availability:read'], { eventTypeIds: [teamEventId] });
    const res = await availability(key, teamEventId);
    expect(res.status).toBe(200);
  });

  it('a key scoped to another event type is refused on the team event type', async () => {
    const key = await h.key(['availability:read', 'bookings:write'], { eventTypeIds: [personalEventId] });
    expect((await availability(key, teamEventId)).status).toBe(403);
    const res = await book(key, teamEventId, new Date(Date.now() + 3 * 86_400_000).toISOString(), 'scoped@example.test');
    expect(res.status).toBe(403);
  });

  it('a team event type of another account is not found', async () => {
    const key = await h.otherKey(['availability:read']);
    expect((await availability(key, teamEventId)).status).toBe(404);
  });

  it('a bad attendee email on a team booking is a 400 naming the field', async () => {
    const key = await h.key(['availability:read', 'bookings:write']);
    const startUtc = await firstTeamSlot(key);
    const res = await book(key, teamEventId, startUtc, 'not-an-email');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'BAD_REQUEST', message: 'attendees[0].email: Invalid email' });
  });

  it('a malformed window on a team event type is a 400 naming the field', async () => {
    const key = await h.key(['availability:read']);
    const res = await fetch(
      `${h.base}/v1/machine/availability?eventTypeId=${teamEventId}&from=tomorrow&to=2030-01-08T00:00:00.000Z`,
      { headers: { authorization: `Bearer ${key}` } },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.message).toMatch(/^from: /);
  });
});
