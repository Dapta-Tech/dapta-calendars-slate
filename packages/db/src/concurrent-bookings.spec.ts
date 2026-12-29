import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql, type Db } from './client';
import { database, isPg } from './database.fixture';
import { migrate } from './migrate';
import { seed } from './seed';
import { createEventType, updateEventType } from './crud';
import { createBooking, getAvailability, isSlotBookable } from './repository';
import { confirmBooking, reserveSlot, rescheduleBooking } from './parity';
import { createHostEvent } from './host-event';
import { rescheduleBookingV2 } from './v2-pilot';
import { HOST_LANE, overlapLaneFor } from './overlap-lane';

/**
 * Concurrent bookings (GEN-2155): an event with `allowConcurrentBookings` keeps
 * to its own overlap lane. One host, two in-person events (Zona Norte / Zona
 * Sur), no calendar connected: both bookable at the same time. Normal events
 * keep today's behaviour exactly. Run on SQLite always, and on Postgres (a
 * disposable schema, so the EXCLUDE constraint is in play) when DATABASE_URL
 * points at one.
 */
for (const dialect of ['sqlite', 'postgres'] as const) {
  describe.skipIf(dialect === 'postgres' && !isPg)(`concurrent bookings (${dialect})`, () => {
    let db: Db;
    let close: () => Promise<void>;
    let accountId: string;
    let memberId: string;

    const attendee = (n: string) => ({ name: n, email: `${n}-${randomUUID()}@example.com`, timeZone: 'America/New_York' });
    const win = () => ({ fromMs: Date.now(), toMs: Date.now() + 14 * 86_400_000 });

    async function event(slug: string, concurrent: boolean, extra: Record<string, unknown> = {}) {
      const r = await createEventType(db, accountId, memberId, {
        slug,
        title: slug,
        lengthMinutes: 30,
        allowConcurrentBookings: concurrent,
        ...extra,
      });
      if (!r.ok) throw new Error(`setup: ${r.reason}`);
      return r.value;
    }

    async function slotsOf(slug: string): Promise<number[]> {
      const a = await getAvailability(db, { accountCode: 'acme', handle: 'alex-rivera', slug, ...win() });
      return (a?.slots ?? []).map((s) => new Date(s.startUtc).getTime());
    }

    const book = (slug: string, startMs: number, extra: Record<string, unknown> = {}) =>
      createBooking(db, { accountCode: 'acme', handle: 'alex-rivera', slug, startMs, attendee: attendee('sam'), ...extra });

    async function lane(uid: string): Promise<string> {
      return (await db.get<{ overlap_lane: string }>(sql`SELECT overlap_lane FROM booking WHERE uid = ${uid}`))!.overlap_lane;
    }

    /** A time every event offers: the third slot of the first one, so notice never interferes. */
    async function commonSlot(slug = 'zona-norte'): Promise<number> {
      return (await slotsOf(slug))[3]!;
    }

    beforeEach(async () => {
      ({ db, close } = await database(dialect, 'concurrent'));
      await migrate(db);
      await seed(db);
      // The seed books the next weekday at 10:00. Late in the day `commonSlot` lands on that
      // same time, which a normal event rightly does not offer: start with no bookings.
      await db.run(sql`DELETE FROM booking`);
      accountId = (await db.get<{ id: string }>(sql`SELECT id FROM account WHERE code = 'acme'`))!.id;
      memberId = (await db.get<{ id: string }>(sql`SELECT id FROM member WHERE handle = 'alex-rivera'`))!.id;
    });
    afterEach(async () => {
      await close();
    });

    it('is off by default and reads back off', async () => {
      const normal = await event('normal-a', false);
      expect(normal.allowConcurrentBookings).toBe(false);
      const on = await event('zona-norte', true);
      expect(on.allowConcurrentBookings).toBe(true);
      const off = await updateEventType(db, accountId, on.id, { allowConcurrentBookings: false });
      expect(off.ok && off.value.allowConcurrentBookings).toBe(false);
    });

    it('two concurrent events of one host are both bookable at the same time', async () => {
      await event('zona-norte', true);
      await event('zona-sur', true);
      const t = await commonSlot();
      expect(await slotsOf('zona-sur')).toContain(t);

      const north = await book('zona-norte', t);
      expect(north.ok).toBe(true);
      // The other event still offers the time, and books it.
      expect(await slotsOf('zona-sur')).toContain(t);
      const south = await book('zona-sur', t);
      expect(south.ok).toBe(true);
      if (north.ok && south.ok) {
        expect(await lane(north.booking.uid)).not.toBe(HOST_LANE);
        expect(await lane(south.booking.uid)).not.toBe(await lane(north.booking.uid));
      }
    });

    it('two guests still cannot book the same time on the SAME concurrent event', async () => {
      await event('zona-norte', true);
      const t = await commonSlot();
      expect((await book('zona-norte', t)).ok).toBe(true);
      expect(await slotsOf('zona-norte')).not.toContain(t);
      const second = await book('zona-norte', t);
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.reason).toBe('SLOT_TAKEN');
      // Overlapping, not only identical.
      const overlap = await book('zona-norte', t + 15 * 60_000);
      expect(overlap.ok).toBe(false);
    });

    it('normal events keep blocking each other, exactly as before', async () => {
      await event('normal-a', false);
      await event('normal-b', false);
      const t = await commonSlot('normal-a');
      expect((await book('normal-a', t)).ok).toBe(true);
      expect(await slotsOf('normal-b')).not.toContain(t);
      const other = await book('normal-b', t);
      expect(other.ok).toBe(false);
      if (!other.ok) expect(other.reason).toBe('SLOT_TAKEN');
    });

    it('a concurrent event is neither blocked by normal bookings nor blocks them', async () => {
      await event('zona-norte', true);
      await event('normal-a', false);
      await event('normal-b', false);
      const t = await commonSlot('normal-a');

      // Normal booking first: the concurrent event is still offered, and books.
      const normal = await book('normal-a', t);
      expect(normal.ok).toBe(true);
      expect(await slotsOf('zona-norte')).toContain(t);
      const conc = await book('zona-norte', t);
      expect(conc.ok).toBe(true);
      // The concurrent booking did not add anything to the normal lane: another
      // normal event is blocked by the normal booking only, as before.
      expect(await slotsOf('normal-b')).not.toContain(t);

      // And the other way round: a concurrent booking alone leaves normal events free.
      const t2 = (await slotsOf('normal-a'))[6]!;
      expect((await book('zona-norte', t2)).ok).toBe(true);
      expect(await slotsOf('normal-a')).toContain(t2);
      expect(await slotsOf('normal-b')).toContain(t2);
      expect((await book('normal-b', t2)).ok).toBe(true);
    });

    it('a host event (no event type) blocks normal events, not concurrent ones, and vice versa', async () => {
      await event('zona-norte', true);
      await event('normal-a', false);
      const t = await commonSlot('normal-a');
      const hostEvent = await createHostEvent(db, {
        accountId,
        memberId,
        title: 'Focus',
        startMs: t,
        endMs: t + 30 * 60_000,
        attendees: [],
        timeZone: 'America/New_York',
      });
      expect(hostEvent.ok).toBe(true);
      expect(await slotsOf('normal-a')).not.toContain(t);
      expect(await slotsOf('zona-norte')).toContain(t);
      expect((await book('zona-norte', t)).ok).toBe(true);

      // A concurrent booking does not stop a host event at its time either.
      const t2 = (await slotsOf('normal-a'))[7]!;
      expect((await book('zona-norte', t2)).ok).toBe(true);
      const second = await createHostEvent(db, {
        accountId,
        memberId,
        title: 'Focus 2',
        startMs: t2,
        endMs: t2 + 30 * 60_000,
        attendees: [],
        timeZone: 'America/New_York',
      });
      expect(second.ok).toBe(true);
    });

    it('holds respect lanes', async () => {
      await event('zona-norte', true);
      await event('zona-sur', true);
      await event('normal-a', false);
      const t = await commonSlot();
      const held = await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'zona-norte', startMs: t });
      expect(held.ok).toBe(true);
      // Only the held event loses the time.
      expect(await slotsOf('zona-norte')).not.toContain(t);
      expect(await slotsOf('zona-sur')).toContain(t);
      expect(await slotsOf('normal-a')).toContain(t);
      // Another event can hold the same time, and book it through its own hold.
      const heldSouth = await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'zona-sur', startMs: t });
      expect(heldSouth.ok).toBe(true);
      const south = await book('zona-sur', t, { refuseHeld: true, reservationUid: heldSouth.ok ? heldSouth.uid : undefined });
      expect(south.ok).toBe(true);
      // The same event's hold still refuses another guest.
      const north = await book('zona-norte', t, { refuseHeld: true });
      expect(north.ok).toBe(false);
      // A normal event's hold is in the host lane: it hides the time from normal events only.
      const t2 = (await slotsOf('normal-a'))[8]!;
      expect((await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'normal-a', startMs: t2 })).ok).toBe(true);
      expect(await slotsOf('normal-a')).not.toContain(t2);
      expect(await slotsOf('zona-norte')).toContain(t2);
    });

    it('a booking blocks a hold only in its own lane', async () => {
      await event('zona-norte', true);
      await event('zona-sur', true);
      const t = await commonSlot();
      expect((await book('zona-norte', t)).ok).toBe(true);
      expect((await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'zona-sur', startMs: t })).ok).toBe(true);
      const sameEvent = await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'zona-norte', startMs: t });
      expect(sameEvent.ok).toBe(false);
    });

    it('reschedule respects lanes', async () => {
      await event('zona-norte', true);
      await event('normal-a', false);
      const slots = await slotsOf('normal-a');
      const [t1, t2, t3] = [slots[3]!, slots[5]!, slots[8]!];
      const conc = await book('zona-norte', t1);
      const normal = await book('normal-a', t2);
      const conc2 = await book('zona-norte', t3);
      if (!conc.ok || !normal.ok || !conc2.ok) throw new Error('setup');

      // A concurrent booking may move onto a normal booking's time...
      const moved = await rescheduleBooking(db, { uid: conc.booking.uid, newStartMs: t2, byHost: true, accountId });
      expect(moved.ok).toBe(true);
      // ...but not onto another booking of its own event.
      const refused = await rescheduleBooking(db, { uid: conc.booking.uid, newStartMs: t3, byHost: true, accountId });
      expect(refused).toMatchObject({ ok: false, reason: 'INVALID_SLOT' });
      expect(await isSlotBookable(db, { eventTypeId: (await eventId('zona-norte')), hostMemberId: memberId, startMs: t3 })).toBe(false);
      // A normal booking may move onto a concurrent booking's time, not onto normal time.
      const t4 = slots[10]!;
      expect((await rescheduleBooking(db, { uid: normal.booking.uid, newStartMs: t3, byHost: true, accountId })).ok).toBe(true);
      expect((await rescheduleBooking(db, { uid: normal.booking.uid, newStartMs: t4, byHost: true, accountId })).ok).toBe(true);
    });

    it('the v2 reschedule (a new row) is checked in the lane too', async () => {
      await event('zona-norte', true);
      await event('normal-a', false);
      const slots = await slotsOf('normal-a');
      const [t1, t2, t3] = [slots[3]!, slots[5]!, slots[8]!];
      const a = await book('zona-norte', t1);
      const b = await book('zona-norte', t2);
      const n = await book('normal-a', t3);
      if (!a.ok || !b.ok || !n.ok) throw new Error('setup');
      expect(await rescheduleBookingV2(db, { accountId, uid: a.booking.uid, newStartMs: t2 })).toMatchObject({ ok: false });
      const ontoNormal = await rescheduleBookingV2(db, { accountId, uid: a.booking.uid, newStartMs: t3 });
      expect(ontoNormal).toMatchObject({ ok: true });
      if (ontoNormal.ok) expect(await lane(ontoNormal.uid)).not.toBe(HOST_LANE);
    });

    async function eventId(slug: string): Promise<string> {
      return (await db.get<{ id: string }>(sql`SELECT id FROM event_type WHERE slug = ${slug}`))!.id;
    }

    it('turning the option off later does not rewrite existing bookings; new ones use the host lane', async () => {
      const north = await event('zona-norte', true);
      const t = await commonSlot();
      const first = await book('zona-norte', t);
      if (!first.ok) throw new Error('setup');
      const before = await lane(first.booking.uid);
      expect(before).toBe(north.id);

      await updateEventType(db, accountId, north.id, { allowConcurrentBookings: false });
      expect(await lane(first.booking.uid)).toBe(before);
      const t2 = (await slotsOf('zona-norte'))[6]!;
      const second = await book('zona-norte', t2);
      if (!second.ok) throw new Error('setup');
      expect(await lane(second.booking.uid)).toBe(HOST_LANE);
    });

    describe('the same event always competes, whatever lane its rows are in', () => {
      const flip = async (id: string, on: boolean) => {
        const r = await updateEventType(db, accountId, id, { allowConcurrentBookings: on });
        if (!r.ok) throw new Error(`setup: ${r.reason}`);
      };

      it('OFF -> book -> ON: the event no longer offers, nor accepts, a second booking at that time', async () => {
        const a = await event('zona-norte', false);
        const t = await commonSlot();
        const first = await book('zona-norte', t);
        if (!first.ok) throw new Error('setup');
        expect(await lane(first.booking.uid)).toBe(HOST_LANE);

        await flip(a.id, true);
        expect(await slotsOf('zona-norte')).not.toContain(t);
        const second = await book('zona-norte', t);
        expect(second).toMatchObject({ ok: false, reason: 'SLOT_TAKEN' });
        // Overlapping, not only identical.
        expect((await book('zona-norte', t + 15 * 60_000)).ok).toBe(false);
        expect(await isSlotBookable(db, { eventTypeId: a.id, hostMemberId: memberId, startMs: t })).toBe(false);
        const rows = await db.all<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM booking WHERE event_type_id = ${a.id} AND status = 'accepted'`,
        );
        expect(Number(rows[0]!.n)).toBe(1);
      });

      it('ON -> book -> OFF: the same, from the other side', async () => {
        const a = await event('zona-norte', true);
        const t = await commonSlot();
        const first = await book('zona-norte', t);
        if (!first.ok) throw new Error('setup');
        expect(await lane(first.booking.uid)).toBe(a.id);

        await flip(a.id, false);
        expect(await slotsOf('zona-norte')).not.toContain(t);
        expect(await book('zona-norte', t)).toMatchObject({ ok: false, reason: 'SLOT_TAKEN' });
        expect(await isSlotBookable(db, { eventTypeId: a.id, hostMemberId: memberId, startMs: t })).toBe(false);
      });

      it('another event is not affected by the flip (OFF event books over the ON event row, as designed)', async () => {
        const a = await event('zona-norte', false);
        await event('zona-sur', true);
        const t = await commonSlot();
        const first = await book('zona-norte', t);
        if (!first.ok) throw new Error('setup');
        await flip(a.id, true);
        // zona-sur (own lane) still books the time; zona-norte itself does not.
        expect((await book('zona-sur', t)).ok).toBe(true);
        expect((await book('zona-norte', t)).ok).toBe(false);
      });

      it('a hold of the event blocks it after a flip; a booking blocks its own hold', async () => {
        const a = await event('zona-norte', false);
        const t = await commonSlot();
        const hold = await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'zona-norte', startMs: t });
        expect(hold.ok).toBe(true);
        await flip(a.id, true);
        expect(await slotsOf('zona-norte')).not.toContain(t);
        const refused = await book('zona-norte', t, { refuseHeld: true });
        expect(refused.ok).toBe(false);
        // The booking-then-hold direction.
        const t2 = (await slotsOf('zona-norte'))[8]!;
        expect((await book('zona-norte', t2)).ok).toBe(true);
        await flip(a.id, false);
        const heldAfter = await reserveSlot(db, { accountCode: 'acme', handle: 'alex-rivera', slug: 'zona-norte', startMs: t2 });
        expect(heldAfter.ok).toBe(false);
      });

      it('reschedule cannot land on an old-lane booking of the same event (both directions, both reschedule paths)', async () => {
        const a = await event('zona-norte', false);
        const slots = await slotsOf('zona-norte');
        const [t1, t2, t3] = [slots[3]!, slots[5]!, slots[8]!];
        const b1 = await book('zona-norte', t1);
        const b2 = await book('zona-norte', t2);
        if (!b1.ok || !b2.ok) throw new Error('setup');

        // Rows were written OFF (host lane); the event is ON now.
        await flip(a.id, true);
        expect(await rescheduleBooking(db, { uid: b1.booking.uid, newStartMs: t2, byHost: true, accountId })).toMatchObject({
          ok: false,
        });
        expect(await rescheduleBookingV2(db, { accountId, uid: b1.booking.uid, newStartMs: t2 })).toMatchObject({ ok: false });
        // A free time still works, and the moved row is stamped in the event's current lane.
        const moved = await rescheduleBooking(db, { uid: b1.booking.uid, newStartMs: t3, byHost: true, accountId });
        expect(moved.ok).toBe(true);
        expect(await lane(b1.booking.uid)).toBe(a.id);

        // Now the rows are mixed (b2 host lane, b1 event lane) and the event goes OFF: b2 -> b1's time is refused.
        await flip(a.id, false);
        expect(await rescheduleBooking(db, { uid: b2.booking.uid, newStartMs: t3, byHost: true, accountId })).toMatchObject({
          ok: false,
        });
      });

      it.skipIf(dialect === 'postgres')(
        'confirming a pending booking is refused while a same-event booking holds the time in another lane',
        async () => {
          // SQLite only: on Postgres this state cannot be written (the EXCLUDE below refuses it).
          const a = await event('zona-norte', false, { requiresConfirmation: true });
          const t = await commonSlot();
          const pending = await book('zona-norte', t);
          if (!pending.ok) throw new Error('setup');
          const now = Date.now();
          await db.run(sql`INSERT INTO booking (id, account_id, uid, event_type_id, host_member_id, title, start_ms, end_ms,
            status, overlap_lane, created_at, updated_at)
            VALUES (${randomUUID()}, ${accountId}, ${randomUUID()}, ${a.id}, ${memberId}, 'stale', ${t}, ${t + 30 * 60_000},
            'accepted', ${a.id}, ${now}, ${now})`);
          expect(await confirmBooking(db, pending.booking.uid, accountId)).toMatchObject({ ok: false, reason: 'SLOT_TAKEN' });
        },
      );
    });

    it('pending bookings and confirmation stay in their lane', async () => {
      await event('zona-norte', true, { requiresConfirmation: true });
      await event('zona-sur', true);
      const t = await commonSlot();
      const pending = await book('zona-norte', t);
      expect(pending.ok && pending.booking.status).toBe('pending');
      // A pending request still holds the time for its own event only.
      expect(await slotsOf('zona-norte')).not.toContain(t);
      expect(await slotsOf('zona-sur')).toContain(t);
      expect((await book('zona-sur', t)).ok).toBe(true);
      if (!pending.ok) throw new Error('setup');
      expect((await confirmBooking(db, pending.booking.uid, accountId)).ok).toBe(true);
    });

    it('a team event ignores the option (stored off, host lane)', async () => {
      const teamId = randomUUID();
      await db.run(
        sql`INSERT INTO team (id, account_id, slug, name, created_at) VALUES (${teamId}, ${accountId}, 'crew', 'Crew', ${Date.now()})`,
      );
      const created = await createEventType(db, accountId, null, {
        slug: 'team-ev',
        title: 'Team ev',
        lengthMinutes: 30,
        teamId,
        schedulingType: 'round_robin',
        allowConcurrentBookings: true,
      });
      expect(created.ok && created.value.allowConcurrentBookings).toBe(false);
      expect(overlapLaneFor({ id: 'x', team_id: teamId, allow_concurrent_bookings: 1 })).toBe(HOST_LANE);
      expect(overlapLaneFor({ id: 'x', team_id: null, allow_concurrent_bookings: 1 })).toBe('x');
      expect(overlapLaneFor({ id: 'x', team_id: null, allow_concurrent_bookings: 0 })).toBe(HOST_LANE);
      expect(overlapLaneFor(undefined)).toBe(HOST_LANE);
    });
  });
}
