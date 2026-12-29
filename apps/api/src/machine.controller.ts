import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  ForbiddenException,
  GoneException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import { z, ZodError } from 'zod';
import type { Db } from '@slate/db';
import {
  addAttendeeToBooking,
  getAccountByCode,
  getEventType,
  getEventTypeRowById,
  getMember,
  getMemberById,
  listBookings,
  resolveBooking,
  scopedIdempotencyKey,
  sql,
} from '@slate/db';
import { attendeeSchema, bookingAttendeeSchema, availabilityQuerySchema, teamAvailabilityQuerySchema, type ApiScope } from '@slate/types';
import { BookingService } from './booking.service';
import { parseBookingsListQuery } from './bookings-list-query';
import { AuthService, type ReqLike } from './auth.service';
import { isServiceError, unwrap } from './http';
import { DB } from './tokens';

/**
 * The field an input issue is about, named as this surface's request names
 * it: the booking engine validates one `attendee`, the machine body sends
 * `attendees[]` whose first entry becomes it. An issue with no path is about
 * a bare value, `emptyPathField` (the `Idempotency-Key` header on writes).
 */
function machineField(path: ReadonlyArray<PropertyKey>, emptyPathField = ''): string {
  if (path.length === 0) return emptyPathField;
  const parts = path[0] === 'attendee' ? ['attendees', 0, ...path.slice(1)] : [...path];
  return parts
    .map((part, index) => (typeof part === 'number' ? `[${part}]` : `${index === 0 ? '' : '.'}${String(part)}`))
    .join('');
}

/** A refused input as the 400 the public routes answer, naming the field. */
function invalidInput(err: ZodError, emptyPathField = ''): BadRequestException {
  const issue = err.issues[0];
  const field = issue ? machineField(issue.path, emptyPathField) : '';
  const message = issue ? (field ? `${field}: ${issue.message}` : issue.message) : 'Invalid request.';
  return new BadRequestException({ error: 'BAD_REQUEST', message });
}

/**
 * Run a booking write and answer its input validation failure as a 400 that
 * names the field, instead of letting the `ZodError` escape as a 500. Only
 * for calls whose zod checks are all on the caller's input (the booking and
 * the `Idempotency-Key`); anything else is rethrown untouched.
 */
async function rejectInvalidInput<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (err instanceof ZodError) throw invalidInput(err, 'Idempotency-Key');
    throw err;
  }
}

/** A personal event type, addressed by its host's handle. */
type PersonalTarget = { kind: 'personal'; handle: string; slug: string; etId: string };
/** A team event type, addressed by its team's slug; the team path picks the host. */
type TeamTarget = { kind: 'team'; teamSlug: string; slug: string; etId: string };
type MachineTarget = PersonalTarget | TeamTarget;

/** The attendees of a team booking, checked as the personal path checks its one `attendee`. */
const machineAttendeesSchema = z.object({ attendees: z.array(bookingAttendeeSchema).min(1) });

/** `POST /v1/machine/bookings` body. */
type MachineBookingBody = {
  eventTypeId?: string;
  handle?: string;
  slug?: string;
  startUtc: string;
  attendees: Array<{ name: string; email: string; timeZone: string; notes?: string; phone?: string }>;
  answers?: Record<string, unknown>;
};

/**
 * Agent / machine surface — API-key authenticated. Deliberately distinct from
 * the host surface (path-split): bookings use `attendees[]` (plural) and lists
 * return an `{items,nextCursor}` envelope. Voice/flow-node integrations depend
 * on this exact shape. The key is account-scoped; a per-key eventType allowlist
 * enforces resource scope, and an out-of-scope target is indistinguishable from
 * not-found (both 403 — anti-uid-probing).
 */
@Controller('v1/machine')
export class MachineController {
  private readonly log = new Logger('MachineController');

  constructor(
    @Inject(BookingService) private readonly svc: BookingService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(DB) private readonly db: Db,
  ) {}

  private async accountCode(accountId: string): Promise<string | null> {
    const row = await this.db.get<{ code: string }>(
      sql`SELECT code FROM account WHERE id = ${accountId} LIMIT 1`,
    );
    return row?.code ?? null;
  }

  private async resolveEventTypeId(accountId: string, handle: string, slug: string) {
    const account = await getAccountByCode(this.db, (await this.accountCode(accountId))!);
    if (!account) return null;
    const member = await getMember(this.db, account.id, handle);
    if (!member) return null;
    const et = await getEventType(this.db, account.id, member.id, slug);
    return et?.id ?? null;
  }

  /**
   * R12 addressing compat: map an `eventTypeId` (how agents are configured) to
   * what the booking engine addresses by. A personal event type resolves to its
   * host's `{handle, slug}`; a team event type (no member, a `team_id`) resolves
   * to its team's `{teamSlug, slug}`, so availability and booking run through
   * the team path and its host selection (round-robin, fixed hosts, collective).
   * Account-scoped: an id in another account, or a team that is not in it,
   * resolves to null.
   */
  private async resolveByEventTypeId(accountId: string, eventTypeId: string): Promise<MachineTarget | null> {
    const et = await getEventTypeRowById(this.db, eventTypeId);
    if (!et || et.account_id !== accountId) return null;
    if (et.team_id) {
      const team = await this.db.get<{ slug: string }>(
        sql`SELECT slug FROM team WHERE id = ${et.team_id} AND account_id = ${accountId} LIMIT 1`,
      );
      if (!team) return null;
      return { kind: 'team', teamSlug: team.slug, slug: et.slug, etId: et.id };
    }
    if (!et.member_id) return null;
    const member = await getMemberById(this.db, et.member_id);
    if (!member?.handle) return null;
    return { kind: 'personal', handle: member.handle, slug: et.slug, etId: et.id };
  }

  /**
   * The host a team booking was assigned to: the name the agent tells the
   * invitee, and the email a caller matches to its own people (e.g. to hand the
   * conversation to that person). The key is account-scoped, so this only ever
   * names a member of the caller's own account.
   *
   * Never throws: the booking is already committed when this runs, so a failed
   * lookup may cost the answer its email, never the answer itself (a 500 here
   * would invite a retry, and one without a key books twice). `knownName` is the name the caller
   * already read with the booking, kept when the lookup cannot confirm it.
   */
  private async hostOf(
    memberId: string,
    knownName: string | null,
  ): Promise<{ memberId: string; name: string | null; email: string | null }> {
    try {
      const member = await getMemberById(this.db, memberId);
      return { memberId, name: member?.display_name ?? knownName, email: member?.email ?? null };
    } catch (err) {
      this.log.warn(`booking answered without its host's email, member ${memberId} not readable: ${String(err)}`);
      return { memberId, name: knownName, email: null };
    }
  }

  @Get('availability')
  async availability(@Req() req: ReqLike, @Query() q: Record<string, string>) {
    const principal = await this.auth.resolveMachine(req, 'availability:read');
    const code = await this.accountCode(principal.accountId);
    if (!code || !q.from || !q.to)
      throw new BadRequestException({ error: 'BAD_REQUEST', message: 'from, to required' });
    // Address by eventTypeId (R12) OR handle+slug.
    let handle = q.handle;
    let slug = q.slug;
    let etId: string | null;
    if (q.eventTypeId) {
      const r = await this.resolveByEventTypeId(principal.accountId, q.eventTypeId);
      if (!r) throw new NotFoundException({ error: 'NOT_FOUND', message: 'Not found.' });
      this.auth.assertEventTypeAllowed(principal, r.etId);
      if (r.kind === 'team') return this.teamAvailability(code, r, q);
      handle = r.handle;
      slug = r.slug;
      etId = r.etId;
    } else {
      if (!handle || !slug)
        throw new BadRequestException({ error: 'BAD_REQUEST', message: 'eventTypeId OR handle+slug required' });
      etId = await this.resolveEventTypeId(principal.accountId, handle, slug);
    }
    this.auth.assertEventTypeAllowed(principal, etId);
    const query = { accountCode: code, handle, slug, from: q.from, to: q.to, timeZone: q.timeZone };
    // Checked here rather than around the call: the service also checks its
    // own answer with zod, and that failure is ours (a 500), not the caller's.
    const checked = availabilityQuerySchema.safeParse(query);
    if (!checked.success) throw invalidInput(checked.error);
    const r = await this.svc.availability(query);
    if (!r) throw new NotFoundException({ error: 'NOT_FOUND', message: 'Not found.' });
    return r;
  }

  /**
   * A team event type's open times: the union across its hosts, the same answer
   * the public team page shows. Input is checked here for the reason the
   * personal path checks it above: a refused window is the caller's 400, and
   * the service's own parse of it would surface as a 500.
   */
  private async teamAvailability(code: string, target: TeamTarget, q: Record<string, string>) {
    const checked = teamAvailabilityQuerySchema.safeParse({
      slug: target.slug,
      from: q.from,
      to: q.to,
      timeZone: q.timeZone,
    });
    if (!checked.success) throw invalidInput(checked.error);
    const r = await this.svc.teamAvailability(code, target.teamSlug, target.slug, q.from, q.to, q.timeZone);
    if (!r) throw new NotFoundException({ error: 'NOT_FOUND', message: 'Not found.' });
    return r;
  }

  @Post('bookings')
  @HttpCode(201)
  async book(
    @Req() req: ReqLike,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: MachineBookingBody,
  ) {
    const principal = await this.auth.resolveMachine(req, 'bookings:write');
    const code = await this.accountCode(principal.accountId);
    if (!code || !body?.startUtc || !Array.isArray(body?.attendees) || body.attendees.length === 0)
      throw new BadRequestException({ error: 'BAD_REQUEST', message: 'startUtc, attendees[] required' });
    // Address by eventTypeId (R12) OR handle+slug.
    let handle = body.handle;
    let slug = body.slug;
    let etId: string | null;
    if (body.eventTypeId) {
      const r = await this.resolveByEventTypeId(principal.accountId, body.eventTypeId);
      if (!r) throw new NotFoundException({ error: 'NOT_FOUND', message: 'Not found.' });
      this.auth.assertEventTypeAllowed(principal, r.etId);
      if (r.kind === 'team') return this.teamBook(principal.accountId, code, r, body, idempotencyKey);
      handle = r.handle;
      slug = r.slug;
      etId = r.etId;
    } else {
      if (!handle || !slug)
        throw new BadRequestException({ error: 'BAD_REQUEST', message: 'eventTypeId OR handle+slug required' });
      etId = await this.resolveEventTypeId(principal.accountId, handle, slug);
    }
    this.auth.assertEventTypeAllowed(principal, etId);

    if (!etId) throw new NotFoundException({ error: 'NOT_FOUND', message: 'Not found.' });
    const primary = body.attendees[0]!;
    const result = unwrap(
      await rejectInvalidInput(
        this.svc.book(
          {
            accountCode: code,
            handle,
            slug,
            startUtc: body.startUtc,
            attendee: primary,
            answers: body.answers,
          },
          true,
          // `apiKeyWrite` is stated rather than left to `onBehalf` above: it is
          // the flag the duplicate-booking guard (#69) exempts on, and the
          // reason this caller is exempt is that it holds an API key. The
          // `Idempotency-Key` header rides the same context channel (#104):
          // `createBookingSchema` no longer carries the field, so an
          // unauthenticated booker cannot set it on the public route.
          {
            additionalAttendees: body.attendees.slice(1),
            apiKeyWrite: true,
            expectedEventTypeId: etId,
            idempotencyKey,
          },
        ),
      ),
    );
    // Machine envelope: attendees[] (plural).
    return {
      uid: result.uid,
      status: result.status,
      startUtc: result.startUtc,
      endUtc: result.endUtc,
      attendees: [result.attendee],
    };
  }

  /**
   * Book a team event type: the team path picks the host (round-robin, fixed
   * hosts, collective) and re-checks each candidate's calendar fresh. Answered
   * in the same machine envelope as a personal booking, plus `host`: the
   * assigned member, so an agent can tell the invitee who they will meet.
   */
  private async teamBook(
    accountId: string,
    code: string,
    target: TeamTarget,
    body: MachineBookingBody,
    idempotencyKey: string | undefined,
  ) {
    // Apply the machine contract before replay so a 400 names the offending field.
    const attendees = machineAttendeesSchema.safeParse({ attendees: body.attendees });
    // A key may predate the stricter mailbox rule. Only a stored result
    // may use the old syntax, never a fresh booking.
    if (!attendees.success) {
      if (idempotencyKey && z.array(attendeeSchema).min(1).safeParse(body.attendees).success) {
        const previous = await this.replayTeamBooking(accountId, target.etId, idempotencyKey);
        if (previous) return previous;
      }
      throw invalidInput(attendees.error);
    }

    // A retried request with the same Idempotency-Key answers the booking the
    // first one made, as the personal path does. The team write stores the key
    // but does not replay it, so the lookup happens here: before the write,
    // and again after a refused one (a concurrent twin may have won the race).
    const replay = await this.replayTeamBooking(accountId, target.etId, idempotencyKey);
    if (replay) return replay;
    const outcome = await rejectInvalidInput(
      this.svc.teamBook(
        code,
        target.teamSlug,
        {
          slug: target.slug,
          startUtc: body.startUtc,
          attendee: attendees.data.attendees[0]!,
          additionalAttendees: attendees.data.attendees.slice(1),
          answers: body.answers,
        },
        // API-key write: exempt from the duplicate-booking guard (#69) and
        // the holder of the idempotency key (#104) — context, never body.
        { apiKeyWrite: true, expectedEventTypeId: target.etId, idempotencyKey },
      ),
    );
    if (isServiceError(outcome)) {
      const raced = await this.replayTeamBooking(accountId, target.etId, idempotencyKey);
      if (raced) return raced;
    }
    const result = unwrap(outcome);
    return {
      uid: result.uid,
      status: result.status,
      startUtc: result.startUtc,
      endUtc: result.endUtc,
      attendees: [result.attendee],
      host: await this.hostOf(result.hostMemberId, result.host.name),
    };
  }

  /**
   * The machine envelope of the booking an earlier request with this key made
   * for this team event type, or null. Account-scoped (#104): the stored key is
   * namespaced by account, and the row is read only within it. A key that is
   * not a valid one is left for the write to refuse with its 400.
   */
  private async replayTeamBooking(accountId: string, eventTypeId: string, key: string | undefined) {
    if (!key || key.length > 200) return null;
    const row = await this.db.get<{
      event_type_id: string | null;
      id: string;
      uid: string;
      status: string;
      start_ms: number;
      end_ms: number;
      host_member_id: string;
      host_name: string | null;
    }>(
      sql`SELECT b.event_type_id, b.id, b.uid, b.status, b.start_ms, b.end_ms, b.host_member_id,
                 m.display_name AS host_name
          FROM booking b
          LEFT JOIN member m ON m.id = b.host_member_id
          WHERE b.account_id = ${accountId}
            AND b.idempotency_key = ${scopedIdempotencyKey(accountId, key)} LIMIT 1`,
    );
    if (!row) return null;
    if (row.event_type_id !== eventTypeId)
      throw new ConflictException({ error: 'IDEMPOTENCY_KEY_REUSED', message: 'Key already used for another event type.' });
    const attendee = await this.db.get<{ name: string; email: string; time_zone: string }>(
      sql`SELECT name, email, time_zone FROM booking_attendee
          WHERE booking_id = ${row.id} ORDER BY created_at ASC LIMIT 1`,
    );
    return {
      uid: row.uid,
      status: row.status,
      startUtc: new Date(Number(row.start_ms)).toISOString(),
      endUtc: new Date(Number(row.end_ms)).toISOString(),
      attendees: attendee ? [{ name: attendee.name, email: attendee.email, timeZone: attendee.time_zone }] : [],
      host: await this.hostOf(row.host_member_id, row.host_name),
    };
  }

  @Get('bookings')
  async list(@Req() req: ReqLike, @Query() q: Record<string, string>) {
    const principal = await this.auth.resolveMachine(req, 'bookings:read');
    const { from, to, limit } = parseBookingsListQuery(q);
    const res = await listBookings(this.db, {
      accountId: principal.accountId,
      // Honor the key's resource allowlist: an event-type-scoped key must not
      // read the whole account's bookings. null → unrestricted.
      eventTypeIds: principal.eventTypeIds,
      from,
      to,
      status: q.status,
      limit,
      cursor: q.cursor,
    });
    // P1-3: real keyset pagination — nextCursor is non-null when more remain.
    return { items: res.items, nextCursor: res.nextCursor };
  }

  /**
   * Resolve a booking within the key's account + resource allowlist. A uid that
   * is out-of-account OR out-of-scope both surface as 403 (anti-uid-probing) so
   * an agent can't enumerate other tenants' booking ids.
   */
  private async scopedBooking(
    req: ReqLike,
    uid: string,
    scope: ApiScope | readonly ApiScope[],
  ) {
    const principal = await this.auth.resolveMachine(req, scope);
    const b = await resolveBooking(this.db, uid, principal.accountId);
    if (!b) throw new ForbiddenException({ error: 'FORBIDDEN', message: 'Not permitted.' });
    this.auth.assertEventTypeAllowed(principal, b.event_type_id);
    return { principal, b };
  }

  @Patch('bookings/:uid')
  async reschedule(
    @Req() req: ReqLike,
    @Param('uid') uid: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: { newStartUtc: string },
  ) {
    await this.scopedBooking(req, uid, 'bookings:write');
    if (!body?.newStartUtc)
      throw new BadRequestException({ error: 'BAD_REQUEST', message: 'newStartUtc required' });
    // P1-2: honor Idempotency-Key so an agent retry doesn't double-move.
    return unwrap(
      await rejectInvalidInput(this.svc.reschedule(uid, { newStartUtc: body.newStartUtc, byHost: true, idempotencyKey })),
    );
  }

  @Post('bookings/:uid/cancel')
  @HttpCode(200)
  async cancel(
    @Req() req: ReqLike,
    @Param('uid') uid: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: { reason?: string },
  ) {
    await this.scopedBooking(req, uid, ['bookings:cancel', 'bookings:write']);
    // P1-1/P1-2: a retried cancel returns success (already-cancelled), not 410.
    return unwrap(
      await rejectInvalidInput(
        this.svc.cancel(uid, { reason: body?.reason, byHost: true, idempotencyKey }),
      ),
    );
  }

  @Post('bookings/:uid/attendees')
  @HttpCode(201)
  async addAttendee(
    @Req() req: ReqLike,
    @Param('uid') uid: string,
    @Body() body: { attendee: { name: string; email: string; timeZone?: string; notes?: string; phone?: string } },
  ) {
    const { principal } = await this.scopedBooking(req, uid, 'bookings:write');
    const a = body?.attendee;
    // A blank name or address is none: an address of spaces normalizes to
    // nothing, and nobody counts or dedupes it (the 30-person cap included).
    const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
    if (!a || !filled(a.name) || !filled(a.email))
      throw new BadRequestException({ error: 'BAD_REQUEST', message: 'attendee name + email required' });
    const outcome = await addAttendeeToBooking(this.db, uid, principal.accountId, {
      name: a.name,
      email: a.email,
      timeZone: a.timeZone ?? 'UTC',
      notes: a.notes,
      phone: a.phone,
    });
    // Gone from the account since the scope check: answered as that check
    // answers a uid it cannot see (no uid probing).
    if (!outcome.ok && outcome.reason === 'NOT_FOUND')
      throw new ForbiddenException({ error: 'FORBIDDEN', message: 'Not permitted.' });
    if (!outcome.ok && outcome.reason === 'INVALID')
      throw new BadRequestException({ error: 'BAD_REQUEST', message: 'attendee.email: Invalid email' });
    if (!outcome.ok && outcome.reason === 'LIMIT_EXCEEDED')
      throw new UnprocessableEntityException({ error: 'LIMIT_EXCEEDED', message: 'The booking has no room for more attendees.' });
    if (!outcome.ok) throw new GoneException({ error: 'GONE', message: 'booking is no longer active' });
    // The calendar event is written out again for a new attendee, as for v2
    // guests: the attendee came with the shared text, in the same write, so
    // this holds even when the richer render after it did not land. An
    // address already on the booking changes nothing and sends nothing.
    if (outcome.added) this.svc.afterGuestsChanged(uid);
    return { ok: true, uid };
  }
}
