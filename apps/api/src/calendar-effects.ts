import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { calendarFeatures, type CalendarProvider, type EventRecurrence } from '@slate/calendar';
import { rruleFor } from '@slate/engine';
import type { ServerEnv } from '@slate/config/env';
import { getMessages } from '@slate/shared';
import {
  claimBookingDestination,
  claimSeriesCalendar,
  DEFAULT_MAX_ATTEMPTS,
  fillSeriesCalendar,
  firstOccurrence,
  firstOccurrenceOrNull,
  loadDestinationConnectionRefs,
  loadHostEventSeries,
  loadSeriesOccurrences,
  markSeriesCalendarDeleted,
  releaseSeriesCalendar,
  seriesDates,
  seriesOfBooking,
  setSeriesMeetingUrl,
  type HostEventSeries,
  deleteBookingReferences,
  enqueueOutbox,
  fillBookingReference,
  findCalendarChangeForInviteeEmail,
  loadBookingForCalendarWrite,
  loadBookingHostConnectionRefs,
  attendeesFor,
  loadBookingReferences,
  normalizeAttendeeEmail,
  readCalendarChangeMark,
  releaseBookingReference,
  setBookingReferenceMeetingUrl,
  skipQueuedOutboxRow,
  sql,
  writeCalendarChangeMark,
  type CalendarChangeMark,
  type CalendarWriteContext,
  type Db,
} from '@slate/db';
import { BUSY_CACHE_DEFAULTS, BusyCache, CachedBusyProvider } from './busy-cache';
import type { EmailProvider } from '@slate/notifications';
import { OutboxSkipError, wantsConferencingLink } from './email-effects';
import { CALENDAR, DB, EMAIL, ENV } from './tokens';

/**
 * Calendar lifecycle transitions the outbox can carry. `reinvite` is not one:
 * it has the provider invite the guest after all, when a change was written
 * without the provider's invitation and the invitee email it counted on never
 * went out (`EmailEffects.afterGaveUp`).
 */
export type CalendarAction =
  | 'create'
  | 'delete'
  | 'reschedule'
  | 'reinvite'
  /** A repeating host event (ADR 0012): write its one repeating event. */
  | 'series-create'
  /** Its rule changed (ended early, or moved whole): update the repeating event. */
  | 'series-update'
  /** Cancelled whole: delete the repeating event. */
  | 'series-delete'
  /** One date left out after the fact (the extension met a booking): cancel that occurrence. */
  | 'occurrence-cancel';

/** What a series job carries in its outbox payload. */
interface SeriesJob {
  id: string;
  /** For `occurrence-cancel`: the date's original start. */
  occurrenceStartMs?: number;
}

function readSeriesJob(payload: string | null): SeriesJob | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as { series?: Partial<SeriesJob> } | null;
    const series = parsed?.series;
    if (!series || typeof series.id !== 'string' || !series.id) return null;
    return {
      id: series.id,
      ...(typeof series.occurrenceStartMs === 'number' ? { occurrenceStartMs: series.occurrenceStartMs } : {}),
    };
  } catch {
    return null;
  }
}

/** The outbox row a calendar job runs for: its id, how many times it has already failed, and its mark. */
export interface CalendarJobRow {
  id: string;
  attempts: number;
  /** What the row recorded about the invitee email it goes with, as claimed. */
  mark?: CalendarChangeMark | null;
}

/**
 * The body of one written event: the booking's rendered description (from the
 * event type's template; none without one, and none when it was emptied),
 * then, on a co-host's copy, the organizer's room as a labelled line. Labelled
 * in the organizer's locale: a bare URL alone in an event body says nothing
 * about what it is. Null when there is neither, which is how an event without
 * a template always read.
 */
export function eventBody(
  ctx: Pick<CalendarWriteContext, 'description' | 'organizerLocale'>,
  joinUrl: string | null,
): string | null {
  const join = joinUrl
    ? `${getMessages(ctx.organizerLocale === 'es' ? 'es' : 'en').manage.joinMeeting}: ${joinUrl}`
    : null;
  return [ctx.description, join].filter(Boolean).join('\n\n') || null;
}

/**
 * Store an event written again in place of one deleted on its calendar: the
 * new id on its reference and, with `allRows` (the organizer's event), its new
 * room (or none) on that row, with the room CLEARED on every co-host row. ONE
 * statement, so a retry never sees the new id without the room it came with,
 * on SQLite and Postgres alike.
 *
 * The cleared co-host rows are the record that their copies still carry the
 * dead room: `moveEvent` rewrites the join line of a copy whose row does not
 * hold the booking's room, and puts the room back on every row once all of
 * them landed. No reader can pick the dead link up meanwhile (they all take
 * the first room that is set), and a move that replaced nothing finds every
 * row level and leaves the co-hosts' copies, and their own notes, alone.
 *
 * The rows are found through the reference, not through the booking the job
 * loaded: a v2 reschedule can hand the references to a successor booking
 * while the create is in flight, and the new id must still land on its row
 * (or the next job would see the deleted id and write a third event).
 */
async function replaceBookingEvent(
  db: Db,
  referenceId: string,
  next: { externalEventId: string; externalCalendarId: string | null; meetingUrl: string | null; allRows: boolean },
): Promise<void> {
  if (!next.allRows) {
    await fillBookingReference(db, referenceId, next);
    return;
  }
  // Read committed (Postgres): a statement that started before that reschedule
  // committed still looks for the old booking and can match no row. So the
  // write is checked, and run once more on a fresh snapshot when it did not land.
  for (let attempt = 0; attempt < 2; attempt++) {
    await db.run(
      sql`UPDATE booking_reference
              SET external_event_id = CASE WHEN id = ${referenceId} THEN ${next.externalEventId} ELSE external_event_id END,
                  external_calendar_id = CASE WHEN id = ${referenceId} THEN ${next.externalCalendarId} ELSE external_calendar_id END,
                  meeting_url = CASE WHEN id = ${referenceId} THEN ${next.meetingUrl} ELSE NULL END
              WHERE booking_id = (SELECT booking_id FROM booking_reference WHERE id = ${referenceId})
                AND type = 'calendar_event'`
    );
    const row = await db.get<{ external_event_id: string | null }>(
      sql`SELECT external_event_id FROM booking_reference WHERE id = ${referenceId}`,
    );
    if (!row || row.external_event_id === next.externalEventId) return;
  }
  throw new Error(`the event written again for reference ${referenceId} could not be stored`);
}

/**
 * The one event whose calendar provider may notify the guest: the organizer's
 * own (the first of `destinations` on a calendar the organizer owns), else the
 * one written to the first destination, which mints the room. Every other
 * host's copy is written, moved and deleted with the provider quiet, so the
 * guest hears from one event, never one per host. `destinations` are the
 * events' destination refs (null: the first destination).
 */
export function invitingDestination(
  ctx: Pick<CalendarWriteContext, 'organizerDestinationRefs' | 'destinationRefs'>,
  destinations: ReadonlyArray<string | null | undefined>,
): string | null {
  const refs = destinations.map((d) => d ?? ctx.destinationRefs[0] ?? null).filter((d): d is string => !!d);
  return (
    refs.find((d) => ctx.organizerDestinationRefs.includes(d)) ??
    refs.find((d) => d === ctx.destinationRefs[0]) ??
    refs[0] ??
    null
  );
}

/**
 * How long a calendar change waits before its first attempt, so the invitee's
 * email that the same request queues has marked it by then
 * (`tagCalendarChangeWithInviteeEmail`). Far below the conferencing grace on
 * that email (`CONFERENCING_LINK_GRACE_MS`), so the join link is still minted
 * first.
 */
export const INVITEE_EMAIL_GRACE_MS = 3_000;

/**
 * How many times a calendar DELETE looks at the invitee's cancellation email
 * before deciding who tells the guest. A deleted event cannot be cancelled
 * again later, so unlike a create or a move (see `reinvite`) the delete must
 * know first. The looks are counted on the row's own mark (`emailWaits`),
 * apart from the write's failures, and have their own room in its attempt
 * budget (the delete row is queued with `DEFAULT_MAX_ATTEMPTS +
 * INVITEE_EMAIL_MAX_LOOKS`). Once they are spent, the email is taken back if
 * it has not started going out, and the provider sends its own cancellation,
 * as it did before; one already being sent is waited for, up to
 * `INVITEE_EMAIL_MAX_LOOKS` looks in all.
 */
export const INVITEE_EMAIL_WAIT_ATTEMPTS = 3;

/**
 * The most looks a delete takes in all, the ones at an email being sent right
 * now included. Past it the provider cancels whatever the email does: a
 * delete must never be left undone.
 */
export const INVITEE_EMAIL_MAX_LOOKS = 2 * INVITEE_EMAIL_WAIT_ATTEMPTS;

/** The least wait between two looks at the cancellation email. */
export const INVITEE_EMAIL_RETRY_MS = 3_000;

/**
 * Thrown by a calendar job that must first see another row settle: a delete
 * while the invitee's cancellation email is still queued and the bounded wait
 * has room, or a `reinvite` whose change has not run yet. Retryable: the
 * worker backs it off and looks again, and `last_error` names the wait.
 */
export class InviteeEmailPendingError extends Error {
  readonly retryAfterMs = INVITEE_EMAIL_RETRY_MS;
}

/**
 * The single place the booking lifecycle reaches the CalendarProvider PORT to
 * WRITE events out (and the availability path reaches it to READ busy times via
 * `provider`). Fully behind the port; no vendor is named here (R15) — only the
 * generic port + `booking_reference`.
 *
 * DURABILITY (B7 / audit DM1): the lifecycle no longer fire-and-forgets the
 * write. Each transition ENQUEUES an `outbox` row; the OutboxWorker drains it
 * with retry+backoff and calls `runCalendarJob` below. So:
 *   - Contract B8: a calendar failure NEVER rolls back the booking — the
 *     lifecycle only enqueues (a fast local INSERT) and returns; the actual
 *     vendor call happens out-of-band in the worker.
 *   - No silent loss: a provider outage retries instead of vanishing.
 *   - Idempotent: the DH1 claim (`booking_reference` unique index) means a retry
 *     cannot double-create a remote event.
 *   - OSS clone-and-run: the default provider is disabled (`enabled === false`),
 *     so nothing is ever enqueued and behavior is unchanged.
 */
@Injectable()
export class CalendarEffects {
  private readonly log = new Logger('CalendarEffects');
  /** The display cache of busy reads (ADR 0009); null when off or with no calendar. */
  private readonly busyCache: BusyCache | null;
  private readonly display: CalendarProvider;

  constructor(
    @Inject(CALENDAR) private readonly calendar: CalendarProvider,
    @Inject(DB) private readonly db: Db,
    // Optional and LAST so the specs that build this positionally keep working.
    // Without an env there is no cache, and `displayProvider` is the raw one.
    @Optional() @Inject(ENV) env?: ServerEnv,
    // The mail transport, read only for whether it delivers at all
    // (`providerInvites`). Absent: assumed to.
    @Optional() @Inject(EMAIL) private readonly email?: Pick<EmailProvider, 'delivers'>,
  ) {
    const ttlMs = env?.CALENDAR_BUSY_CACHE_TTL_MS ?? 0;
    this.busyCache =
      env && calendar.enabled && ttlMs > 0
        ? new BusyCache({
            ttlMs,
            maxStaleMs: env.CALENDAR_BUSY_CACHE_MAX_STALE_MS ?? BUSY_CACHE_DEFAULTS.maxStaleMs,
            maxEntries: env.CALENDAR_BUSY_CACHE_MAX_ENTRIES ?? BUSY_CACHE_DEFAULTS.maxEntries,
            readTimeoutMs: env.CALENDAR_BUSY_READ_TIMEOUT_MS ?? BUSY_CACHE_DEFAULTS.readTimeoutMs,
            failureCooldownMs: BUSY_CACHE_DEFAULTS.failureCooldownMs,
            warn: (line) => this.log.warn(line),
          })
        : null;
    this.display = this.busyCache ? new CachedBusyProvider(calendar, this.busyCache) : calendar;
  }

  /**
   * The wired provider, read FRESH on every call. Everything that DECIDES
   * something reads busy through this one: a hold, a booking, a reschedule, a
   * host's confirmation, the connection self-test. Never cached (ADR 0009).
   */
  get provider(): CalendarProvider {
    return this.calendar;
  }

  /**
   * The provider for reads that only SHOW availability: the booking and team
   * pages, the manage page's reschedule picker, the host's new-booking screen,
   * the slot reads of the machine and v2 surfaces. Busy comes from a short
   * per-connection cache, with the last good read standing in (for a bounded
   * time) when the calendar fails or is slow. Never hand it to a write path:
   * a time it shows is re-checked fresh through `provider` before anything is
   * held or booked.
   */
  get displayProvider(): CalendarProvider {
    return this.display;
  }

  /**
   * A booking became `accepted` (fresh accept, host on-behalf, team, or a
   * pending→accepted confirm): queue a durable create of the remote event.
   */
  onBookingAccepted(uid: string): void {
    this.forgetBusy(uid);
    this.enqueue('create', uid);
  }

  /** A booking was cancelled/declined: queue a durable delete of its event(s). */
  onBookingCancelled(uid: string): void {
    this.forgetBusy(uid);
    this.enqueue('delete', uid);
  }

  /** A booking moved (reschedule): queue a durable MOVE of the existing event. */
  onBookingRescheduled(uid: string): void {
    this.forgetBusy(uid);
    this.enqueue('reschedule', uid);
  }

  /**
   * A booking changed in a way that writes nothing to a calendar (a request
   * made or declined): only this process's cached busy reads for its hosts are
   * cleared. Other replicas catch up within the cache's TTL.
   */
  onBookingChanged(uid: string): void {
    this.forgetBusy(uid);
  }

  /**
   * A repeating host event was written (ADR 0012): queue its ONE repeating
   * event on the host's calendar. `anchorUid` is one of its dates (the row the
   * outbox files the job under); the job reads the series itself.
   */
  onSeriesCreated(seriesId: string, anchorUid: string): void {
    this.enqueueSeries('series-create', seriesId, anchorUid);
  }

  /** A series' rule changed (ended before a date, or moved whole): queue the update of its event. */
  onSeriesChanged(seriesId: string, anchorUid: string): void {
    this.enqueueSeries('series-update', seriesId, anchorUid);
  }

  /** A series was cancelled whole: queue the delete of its event (the calendar tells the attendees). */
  onSeriesDeleted(seriesId: string, anchorUid: string): void {
    this.enqueueSeries('series-delete', seriesId, anchorUid);
  }

  /** Dates of a series taken off it after it was written (left out by the extension, or cancelled past a cut): cancel each on the calendar, by original start. */
  onSeriesDatesCancelled(seriesId: string, anchorUid: string, startsMs: readonly number[]): void {
    for (const startMs of startsMs) this.enqueueSeries('occurrence-cancel', seriesId, anchorUid, startMs);
  }

  /**
   * The calendar side of cancelling a series from a date on (the MCP's
   * cancel_booking with a scope and the dashboard's Cancel share it): the
   * series' event deleted or cut, and any date moved on its own past the cut
   * cancelled alone. The calendar tells the attendees.
   */
  afterSeriesCancelled(
    out: { seriesId: string; cancelled: readonly string[]; calendar: 'delete' | 'trim' | 'none'; occurrenceCancels: readonly number[] },
    anchorUid: string,
  ): void {
    if (out.calendar === 'delete') this.onSeriesDeleted(out.seriesId, anchorUid);
    else {
      if (out.calendar === 'trim') this.onSeriesChanged(out.seriesId, anchorUid);
      this.onSeriesDatesCancelled(out.seriesId, anchorUid, out.occurrenceCancels);
    }
    for (const uid of out.cancelled) this.onBookingChanged(uid);
  }

  /**
   * A series job. Due at once (a host event has no invitee email to wait for),
   * and ordered with every other calendar change of the same series, so a date
   * cancelled right after the series was made never runs before its create.
   */
  private enqueueSeries(action: CalendarAction, seriesId: string, anchorUid: string, occurrenceStartMs?: number): void {
    if (!this.calendar.enabled) return;
    this.forgetBusy(anchorUid);
    void enqueueOutbox(this.db, {
      kind: 'calendar',
      action,
      bookingUid: anchorUid,
      orderKey: `series:${seriesId}`,
      payload: JSON.stringify({ series: { id: seriesId, ...(occurrenceStartMs !== undefined ? { occurrenceStartMs } : {}) } }),
    }).catch((err) => {
      this.log.error(`failed to enqueue calendar ${action} for series ${seriesId}: ${String(err)}`);
    });
  }

  /**
   * Clear this process's cached busy reads for the calendars of a booking's
   * hosts. Never throws and never blocks the caller: the cache only feeds what
   * a page shows, and a stale display costs at most one TTL.
   */
  private forgetBusy(uid: string): void {
    const cache = this.busyCache;
    if (!cache) return;
    void loadBookingHostConnectionRefs(this.db, uid)
      .then((refs) => cache.invalidate(refs))
      .catch((err) => this.log.warn(`could not clear cached busy reads: ${err instanceof Error ? err.name : 'error'}`));
  }

  /**
   * Record the transition on the outbox. No-op when no calendar is wired (the
   * OSS default) so a bare clone enqueues nothing. The enqueue itself is a fast
   * local INSERT; we keep the call site synchronous (never blocks the booking
   * response) and only log if the enqueue itself fails.
   */
  private enqueue(action: CalendarAction, uid: string): void {
    if (!this.calendar.enabled) return;
    void enqueueOutbox(this.db, {
      kind: 'calendar',
      action,
      bookingUid: uid,
      // A short head start for the invitee's email, which the same request
      // queues right after and which marks this row (`providerInvites`). Well
      // inside the grace a conferencing email waits for this write's link, so
      // the link still comes first.
      nextAttemptAt: Date.now() + INVITEE_EMAIL_GRACE_MS,
      // A delete may wait for its cancellation email; the wait has its own budget.
      ...(action === 'delete' ? { maxAttempts: DEFAULT_MAX_ATTEMPTS + INVITEE_EMAIL_MAX_LOOKS } : {}),
    })
      .then((rowId) => this.hostEventRow(rowId, uid))
      .catch((err) => {
        this.log.error(`failed to enqueue calendar ${action} for ${uid}: ${String(err)}`);
      });
  }

  /**
   * A host event's calendar row (ADR 0011, 0012), adjusted once queued: no
   * invitee email marks it, so it is due at once (the tool that made it waits
   * for the video link), and a date of a series is ordered with its series'
   * jobs. Done AFTER the insert, so every other booking's row is queued exactly
   * as fast as before and its invitee email still finds it.
   */
  private async hostEventRow(rowId: string, uid: string): Promise<void> {
    const row = await this.db.get<{ event_type_id: string | null; recurring_event_id: string | null }>(
      sql`SELECT event_type_id, recurring_event_id FROM booking WHERE uid = ${uid} LIMIT 1`,
    );
    if (!row || row.event_type_id != null) return;
    const orderKey = row.recurring_event_id ? `series:${row.recurring_event_id}` : uid;
    await this.db.run(
      sql`UPDATE outbox SET next_attempt_at = ${Date.now()}, order_key = ${orderKey}
          WHERE id = ${rowId} AND status = 'pending' AND lease_until IS NULL`,
    );
  }

  /**
   * The worker's executor for a claimed calendar outbox row. Performs the real
   * vendor write via the port and THROWS on failure so the worker retries
   * (idempotent via the DH1 claim). No-op when the provider is disabled.
   */
  async runCalendarJob(
    action: CalendarAction,
    uid: string,
    payload: string | null = null,
    job?: CalendarJobRow,
  ): Promise<void> {
    if (!this.calendar.enabled) return;
    // A repeating host event (ADR 0012): its jobs, and the per-date changes of its occurrences.
    const seriesJob = readSeriesJob(payload);
    if (seriesJob) {
      await this.runSeriesJob(action, seriesJob);
      this.forgetBusy(uid);
      return;
    }
    // One read of the booking: whether it is a date of a series (only a host
    // event can be) and, for a write or a move, whether it is still on.
    const row = await this.db.get<{ status: string; event_type_id: string | null; recurring_event_id: string | null }>(
      sql`SELECT status, event_type_id, recurring_event_id FROM booking WHERE uid = ${uid} LIMIT 1`,
    );
    if (action !== 'reinvite' && row && row.event_type_id == null && row.recurring_event_id) {
      const occurrence = await seriesOfBooking(this.db, uid);
      if (occurrence) {
        await this.runOccurrenceJob(action, uid, occurrence.series, occurrence.occurrence.occurrenceStartMs);
        this.forgetBusy(uid);
        return;
      }
    }
    // The invitee email queued for this very change, when there is one.
    const mark = readCalendarChangeMark(payload);
    const inviteeEmailId = mark?.inviteeEmailId;
    if (job) job = { ...job, mark };
    if (action !== 'delete') {
      // A write or a move is for a booking that is ON. One that was cancelled
      // or declined while this row waited (a retry can wait hours) must not
      // put an event back on the host's calendar: nothing would ever delete
      // it. Skipped, not retried; the delete queued behind it runs next.
      if (row && row.status !== 'accepted') {
        throw new OutboxSkipError(`calendar ${action} for ${uid} skipped: the booking is ${row.status}`);
      }
    }
    if (action === 'reinvite') {
      await this.reinviteGuest(uid, inviteeEmailId);
    } else if (action === 'delete') {
      await this.removeEvent(uid, inviteeEmailId, job);
    } else if (action === 'reschedule') {
      await this.moveEvent(uid, inviteeEmailId, job);
    } else {
      await this.writeEvent(uid, inviteeEmailId, job);
    }
    // The hosts' calendars now hold (or no longer hold) the event, so a read
    // cached before this write is out of date on this process.
    this.forgetBusy(uid);
  }

  /**
   * A true reschedule: MOVE the existing remote event(s) to the booking's new
   * time via `updateEvent`, keeping the same `externalEventId` so attendees see
   * the event move (no cancel + fresh invite, no duplicate). Slate's reschedule
   * keeps the same booking uid, so the stored `booking_reference` rows are the
   * events to move. If nothing was written yet (e.g. accepted then rescheduled
   * before the create drained), fall back to a fresh create.
   */
  private async moveEvent(uid: string, inviteeEmailId?: string, job?: CalendarJobRow): Promise<void> {
    const ctx = await loadBookingForCalendarWrite(this.db, uid);
    if (!ctx) return;
    const refs = await loadBookingReferences(this.db, ctx.bookingId, 'calendar_event');
    const movable = refs.filter((r) => r.externalEventId);
    if (movable.length === 0) {
      // The same change, so the same email: the tag rides along.
      await this.writeEvent(uid, inviteeEmailId, job);
      return;
    }
    // Organizer's destination first, mirroring write-out: only that event may
    // (re)mint a room, so a move can never split a team booking into two rooms.
    const organizerRef = ctx.destinationRefs[0];
    const ordered = [...movable].sort((a, b) =>
      Number(b.destination === organizerRef) - Number(a.destination === organizerRef),
    );
    const wantsLink = wantsConferencingLink(ctx.locationKind, ctx.location);
    // Already have a room? Then never ask for another. This is what keeps a
    // RETRIED move (the outbox re-runs the whole job after a partial failure)
    // from churning a fresh room on every attempt against a backend that
    // reissues rather than echoes.
    const storedUrl = refs.find((r) => r.meetingUrl)?.meetingUrl ?? null;
    const sendInvitations = await this.providerInvites(ctx, inviteeEmailId, { job });
    const inviting = invitingDestination(ctx, ordered.map((r) => r.destination));
    let meetingUrl: string | null = null;
    // Set once the organizer's event had to be written again: its room went
    // with the deleted event, so every row and every co-host copy follows the
    // new one (or none).
    let roomReplaced = false;
    // Set when a co-host's copy was found behind the booking's room (below).
    let repaired = false;
    for (const ref of ordered) {
      // Identity, not position: if NO movable ref belongs to the organizer, none
      // is the organizer, and nobody re-mints — rather than promoting an
      // arbitrary co-host and minting a second room behind the invitee's back.
      const isOrganizer = ref.destination === organizerRef;
      const notifies = (ref.destination ?? ctx.destinationRefs[0] ?? null) === inviting;
      const connectionRef = ref.destination ?? ctx.destinationRefs[0] ?? '';
      const calendarId = ref.externalCalendarId ?? ctx.destinationCalendarIds[connectionRef];
      // A co-host's row that does not hold the booking's room: an earlier
      // attempt of this move wrote the organizer's event again and stopped
      // before this copy (`replaceBookingEvent` cleared the row), so the copy
      // still shows the dead room. Rows are level on every other move.
      const stale = !isOrganizer && Boolean(storedUrl) && ref.meetingUrl !== storedUrl;
      if (stale) repaired = true;
      const updated = await this.calendar.updateEvent({
        connectionRef,
        calendarId,
        externalEventId: ref.externalEventId!,
        title: ctx.title,
        // Only a booking whose body came from a template sends one (absent
        // leaves the event's body as it is); an emptied one is sent empty, to
        // clear it. A co-host's copy keeps its join line, with the room the
        // organizer's event has now.
        // Without a template a co-host's copy is rewritten ONLY when its join
        // line is out of date: the organizer's event was written again in
        // this run (`roomReplaced`) or in an earlier attempt of it (`stale`),
        // or this move gave the booking a room it did not have stored (the
        // first one, or another one). An ordinary move sends no body, so what
        // a co-host wrote on their own copy stays. Co-host copies are written
        // quietly.
        ...(ctx.description !== null ||
        (!isOrganizer && (roomReplaced || stale || (meetingUrl !== null && meetingUrl !== storedUrl)))
          ? { description: eventBody(ctx, isOrganizer ? null : roomReplaced ? meetingUrl : (meetingUrl ?? storedUrl)) ?? '' }
          : {}),
        startUtc: ctx.startUtc,
        endUtc: ctx.endUtc,
        attendeeEmails: attendeesFor(ctx, ref.destination ?? ctx.destinationRefs[0]),
        organizerEmail: ctx.organizerEmail,
        requestConferenceLink: wantsLink && isOrganizer && !storedUrl,
        timeZone: ctx.attendeeTimeZone,
        sendInvitations: notifies && sendInvitations,
        // This caller can recover from a deleted event (below): ask the backend
        // to say so rather than fail.
        reportDeleted: true,
      });
      if (updated.cancelled) {
        // The host deleted this event on their calendar, and the provider kept
        // it deleted through the move (Google answers success with the event
        // still cancelled). The booking was moved on purpose and is still on,
        // so write the event again at the new time, and keep the new id so the
        // next move or cancel reaches it. Stored right after the create: a
        // retry then moves the new event instead of writing a second one.
        this.log.warn(`event of ${uid} was deleted on the calendar; writing it again at the new time`);
        const created = await this.calendar.createEvent({
          connectionRef,
          calendarId,
          title: ctx.title,
          startUtc: ctx.startUtc,
          endUtc: ctx.endUtc,
          attendeeEmails: attendeesFor(ctx, connectionRef),
          organizerEmail: ctx.organizerEmail,
          description: eventBody(ctx, isOrganizer ? null : roomReplaced ? meetingUrl : (meetingUrl ?? storedUrl)),
          // The deleted event took its room with it: the organizer's new event
          // asks for a fresh one, which then reaches every row below.
          requestConferenceLink: wantsLink && isOrganizer,
          timeZone: ctx.attendeeTimeZone,
          sendInvitations: notifies && sendInvitations,
        });
        const replacesRoom = isOrganizer && (wantsLink || Boolean(storedUrl));
        await replaceBookingEvent(this.db, ref.id, {
          externalEventId: created.externalEventId,
          externalCalendarId: created.externalCalendarId ?? calendarId ?? null,
          // The organizer's new room (or none) on its row and the dead one off
          // every co-host row, in the same statement as the new id: a retry
          // never finds the new event beside the dead room, and knows which
          // copies still show it. A co-host's replacement keeps the booking's room.
          meetingUrl: replacesRoom ? (created.meetingUrl ?? null) : (roomReplaced ? meetingUrl : (storedUrl ?? null)),
          allRows: replacesRoom,
        });
        if (replacesRoom) {
          meetingUrl = created.meetingUrl ?? null;
          roomReplaced = true;
        }
        continue;
      }
      if (isOrganizer) meetingUrl = updated.meetingUrl ?? null;
    }
    // Persist ONLY a non-null URL, and ONLY after every move landed — one
    // booking-wide UPDATE rather than per-ref inside the loop. A throw partway
    // through would otherwise leave some rows on the new room and some on the
    // old, and the email, the manage page and /v1 could each read a different
    // one. A backend that keeps the same room and simply does not echo it must
    // never blank a good stored link.
    //
    // After a repair the room goes back on every row even when the backend did
    // not echo it: that is what marks the co-hosts' copies as up to date, so
    // the next move leaves them alone.
    const settled = meetingUrl ?? (repaired ? storedUrl : null);
    if (settled) await setBookingReferenceMeetingUrl(this.db, ctx.bookingId, settled);
  }

  /**
   * C2: ONE conferencing room per booking, not one per host.
   *
   * `destinationRefs` is ordered organizer-first (its documented contract), and
   * only `[0]` requests a link. A collective booking used to set
   * `requestConferenceLink` on every destination, minting a room per host for a
   * single meeting and leaving which one the invitee got to a `LIMIT 1`. The
   * co-hosts' events are created in a second pass carrying the organizer's URL
   * as description text — the port already has `description`, so #60's
   * `CreateEventInput` contract is untouched.
   *
   * Sequential and fail-fast: if the organizer's create throws, the whole job
   * throws and the outbox retries it, with the DH1 claim keeping destinations
   * that already succeeded from being written twice.
   */
  private async writeEvent(uid: string, inviteeEmailId?: string, job?: CalendarJobRow): Promise<void> {
    const ctx = await loadBookingForCalendarWrite(this.db, uid);
    if (!ctx || ctx.destinationRefs.length === 0) return;
    const wantsLink = wantsConferencingLink(ctx.locationKind, ctx.location);
    const sendInvitations = await this.providerInvites(ctx, inviteeEmailId, { job });
    const inviting = invitingDestination(ctx, ctx.destinationRefs);
    // The room, once the organizer's destination has minted it. Every later
    // destination is told about it instead of asking for one of its own.
    let meetingUrl: string | null = null;
    for (const [index, connectionRef] of ctx.destinationRefs.entries()) {
      const isOrganizer = index === 0;
      const notifies = connectionRef === inviting;
      // DH1: claim (booking_id, destination) FIRST. A retry / concurrent confirm
      // loses the claim → skips createEvent → no duplicate external event.
      const claimId = await claimBookingDestination(this.db, ctx.bookingId, connectionRef);
      if (!claimId) {
        // Already written by an earlier partial run. If that was the organizer's
        // destination, adopt the room it minted rather than minting a second one.
        if (isOrganizer && wantsLink) {
          const existing = await loadBookingReferences(this.db, ctx.bookingId, 'calendar_event');
          meetingUrl =
            existing.find((r) => r.destination === connectionRef)?.meetingUrl ??
            existing.find((r) => r.meetingUrl)?.meetingUrl ??
            null;
        }
        continue;
      }
      let created;
      try {
        created = await this.calendar.createEvent({
          connectionRef,
          calendarId: ctx.destinationCalendarIds[connectionRef],
          title: ctx.title,
          startUtc: ctx.startUtc,
          endUtc: ctx.endUtc,
          attendeeEmails: attendeesFor(ctx, connectionRef),
          organizerEmail: ctx.organizerEmail,
          // The booking's rendered body (none without a template), and on a
          // co-host's copy the organizer's room as text: only the organizer's
          // destination is allowed to mint one.
          description: eventBody(ctx, meetingUrl),
          // B9: the booking's snapshotted location KIND triggers the link — no
          // vendor literal on the public path (R15, ADR 0008).
          requestConferenceLink: wantsLink && isOrganizer,
          timeZone: ctx.attendeeTimeZone,
          sendInvitations: notifies && sendInvitations,
        });
      } catch (err) {
        // createEvent failed → drop the claim so a later retry can re-create.
        await releaseBookingReference(this.db, claimId);
        throw err;
      }
      if (isOrganizer && wantsLink) meetingUrl = created.meetingUrl ?? null;
      await fillBookingReference(this.db, claimId, {
        externalEventId: created.externalEventId,
        // Preserve the exact provider-calendar target for a later reschedule.
        // Some backends only return the event id, so fall back to the selected
        // calendar beneath the connection rather than to the connection itself.
        externalCalendarId:
          created.externalCalendarId ?? ctx.destinationCalendarIds[connectionRef] ?? null,
        // The organizer's room on EVERY row — never a competing URL a co-host's
        // backend volunteered unasked. That is what makes the readers' `LIMIT 1`
        // deterministic without an ORDER BY.
        meetingUrl: isOrganizer ? (created.meetingUrl ?? null) : meetingUrl,
      });
    }
  }

  /**
   * F4 (2026-10-30 production E2E): whether the calendar provider should email
   * the attendees itself for this change. The invitee used to get two
   * invitations per booking, and two cancellations: this service's email with
   * its .ics, and the provider's own.
   *
   * The provider stays quiet only on evidence that our email replaces its own:
   * this calendar row carries the id of the invitee email queued for this very
   * change (`tagCalendarChangeWithInviteeEmail`, set by the email side right
   * after it queues that email), that email is still on its way or was
   * accepted by the mail service, and the mail transport actually delivers.
   * Anything else keeps the provider inviting, so the guest is never left with
   * no invitation at all:
   *  - the account switched that email off, or the invitee has no address
   *    (no email is queued, so nothing marks the row);
   *  - the email failed to queue, or was queued after this row already ran;
   *  - the mail service refused it, or the transport gave up on it;
   *  - the transport is log-only or noop (`delivers === false`);
   *  - the booking has guests this service never emails (extra attendees,
   *    guests added later), for whom the provider's invitation is the only one;
   *  - a calendar change no invitee email goes with (guests added, a seat
   *    taken on a shared event).
   *
   * An email still on its way can yet be refused. A create or a move written
   * quietly on one is recorded on its own row (`providerMuted`), and if that
   * email then ends unsent, a `reinvite` job has the provider invite the guest
   * after all (`reinviteGuest`). Once recorded, every retry of that change
   * stays quiet too, so the reinvite is the one way the guest hears from the
   * provider about it: a retry cannot tell whether an earlier attempt already
   * wrote the organizer's event (saving it again unchanged notifies nobody),
   * and inviting from both would tell the guest twice. Only one event ever
   * notifies the guest, the organizer's (`invitingDestination`); the other
   * hosts' copies are always written quietly. A deleted event cannot be cancelled again, so a
   * delete (`waitForEmail`) first looks at its email a few times, stays quiet
   * only once the mail service has accepted it, and otherwise takes the email
   * back (unless it is being sent right now) and lets the provider cancel.
   */
  private async providerInvites(
    ctx: CalendarWriteContext,
    inviteeEmailId: string | undefined,
    opts: { job?: CalendarJobRow; waitForEmail?: boolean } = {},
  ): Promise<boolean> {
    // A create or a move an earlier attempt wrote quietly: stay quiet, and
    // leave the guest to the reinvite if the email never goes out. (A delete
    // has no reinvite; it decides on its email's outcome every time.)
    if (!opts.waitForEmail && opts.job?.mark?.providerMuted) return false;
    if ((ctx.otherGuestCount ?? 0) > 0) return true;
    if (this.email?.delivers === false) return true;
    if (!inviteeEmailId) return true;
    const email = await this.db.get<{ status: string }>(
      sql`SELECT status FROM outbox
          WHERE id = ${inviteeEmailId} AND kind = 'email' AND booking_uid = ${ctx.uid}
          LIMIT 1`,
    );
    // Refused (skipped), given up on (failed) or dropped (gone): it replaces nothing.
    if (email?.status !== 'pending' && email?.status !== 'done') return true;
    if (email.status === 'pending' && opts.waitForEmail) {
      const job = opts.job;
      const waits = job?.mark?.emailWaits ?? 0;
      // Each look is counted on the row's own mark, never in its failures.
      const look = async (why: string): Promise<never> => {
        await writeCalendarChangeMark(this.db, job!.id, { ...job!.mark, inviteeEmailId, emailWaits: waits + 1 });
        throw new InviteeEmailPendingError(why);
      };
      if (job && waits < INVITEE_EMAIL_WAIT_ATTEMPTS) {
        await look(
          `waiting for the invitee's email before deleting the event of ${ctx.uid} (look ${waits + 1}/${INVITEE_EMAIL_WAIT_ATTEMPTS}); the calendar's own cancellation goes out after that`,
        );
      }
      // Still not sent after the wait: take it back, so the guest does not get
      // ours later on top of the provider's, and let the provider tell them.
      const reason = `not sent: the calendar sent its own cancellation for ${ctx.uid}`;
      if (await skipQueuedOutboxRow(this.db, inviteeEmailId, reason)) return true;
      const now = await this.db.get<{ status: string }>(
        sql`SELECT status FROM outbox WHERE id = ${inviteeEmailId} LIMIT 1`,
      );
      if (now?.status === 'pending' && job && waits < INVITEE_EMAIL_MAX_LOOKS) {
        // Being sent right now: its outcome decides, within the looks left.
        await look(`the invitee's email for ${ctx.uid} is being sent; deciding after it`);
      }
      if (now?.status !== 'done') return true;
    }
    if (opts.job) {
      // Recorded before the write: a quiet write that lands and then fails to
      // record would leave nobody to invite the guest if the email is refused.
      await writeCalendarChangeMark(this.db, opts.job.id, { ...opts.job.mark, inviteeEmailId, providerMuted: true });
    }
    return false;
  }

  private async removeEvent(uid: string, inviteeEmailId?: string, job?: CalendarJobRow): Promise<void> {
    const ctx = await loadBookingForCalendarWrite(this.db, uid);
    if (!ctx) return;
    const refs = await loadBookingReferences(this.db, ctx.bookingId, 'calendar_event');
    const sendInvitations = await this.providerInvites(ctx, inviteeEmailId, { job, waitForEmail: true });
    const written = refs.filter((r) => r.externalEventId);
    const inviting = invitingDestination(ctx, written.map((r) => r.destination));
    for (const ref of written) {
      const connectionRef = ref.destination ?? ctx.destinationRefs[0] ?? '';
      await this.calendar.deleteEvent({
        connectionRef,
        externalEventId: ref.externalEventId!,
        sendInvitations: connectionRef === inviting && sendInvitations,
      });
    }
    // Only the calendar's rows: the CRM's reference points at a meeting that
    // is PATCHed to cancelled, not deleted, and is still needed to do that.
    await deleteBookingReferences(this.db, ctx.bookingId, 'calendar_event');
  }

  /**
   * A series job (ADR 0012). The series is read fresh, so a job that waited
   * writes what the series is now: a create after a cut writes the cut rule,
   * and an update before the create has run finds nothing to update.
   */
  private async runSeriesJob(action: CalendarAction, job: SeriesJob): Promise<void> {
    const series = await loadHostEventSeries(this.db, job.id);
    if (!series || series.calendarState === 'not_connected') return;
    if (action === 'series-create' || action === 'create') {
      if (series.status === 'cancelled') return;
      await this.writeSeries(series);
      return;
    }
    if (!series.calendarEventId || !series.calendarDestination) return;
    if (action === 'series-delete') {
      await this.calendar.deleteEvent({
        connectionRef: series.calendarDestination,
        externalEventId: series.calendarEventId,
        sendInvitations: true,
      });
      await markSeriesCalendarDeleted(this.db, series.id);
      return;
    }
    if (series.calendarState === 'deleted') return;
    if (action === 'occurrence-cancel') {
      if (job.occurrenceStartMs === undefined) return;
      this.requireRecurrence(series.calendarDestination);
      await this.calendar.deleteEvent({
        connectionRef: series.calendarDestination,
        externalEventId: series.calendarEventId,
        occurrenceStartUtc: new Date(job.occurrenceStartMs).toISOString(),
        sendInvitations: true,
      });
      return;
    }
    if (action === 'series-update') {
      this.requireRecurrence(series.calendarDestination);
      const ctx = await this.seriesContext(series);
      const first = firstOccurrenceOrNull(series);
      if (!first) {
        // Cut before its first date: nothing of the series is left on the calendar.
        await this.runSeriesJob('series-delete', { id: series.id });
        return;
      }
      const updated = await this.calendar.updateEvent({
        connectionRef: series.calendarDestination,
        calendarId: series.calendarCalendarId ?? ctx.calendarId,
        externalEventId: series.calendarEventId,
        title: series.title,
        ...(series.description !== null ? { description: series.description } : {}),
        startUtc: new Date(first.startMs).toISOString(),
        endUtc: new Date(first.endMs).toISOString(),
        attendeeEmails: ctx.attendees,
        organizerEmail: ctx.organizerEmail,
        requestConferenceLink: wantsConferencingLink(series.locationKind, null) && !series.meetingUrl,
        timeZone: series.anchor.timeZone,
        sendInvitations: true,
        recurrence: await this.recurrenceOf(series),
        // A 404/410 comes back as cancelled and is skipped below, not retried to failure.
        reportDeleted: true,
      });
      if (updated.cancelled) {
        // Accepted but still deleted (Google): recorded as such, never as done.
        throw new OutboxSkipError(`series ${series.id} not updated: its event was deleted on the calendar`);
      }
      if (updated.meetingUrl) await setSeriesMeetingUrl(this.db, series.id, updated.meetingUrl);
    }
  }

  /**
   * A change made to ONE date of a series through the booking paths: a date
   * cancelled or moved on its own (`cancel_booking` / `reschedule_booking`
   * with scope `this`, the dashboard's cancel). Only that occurrence of the
   * series' event changes, found by its original start.
   */
  private async runOccurrenceJob(action: CalendarAction, uid: string, series: HostEventSeries, occurrenceStartMs: number): Promise<void> {
    if (action === 'create') {
      await this.runSeriesJob('series-create', { id: series.id });
      return;
    }
    if (series.calendarState !== 'queued' || !series.calendarEventId || !series.calendarDestination) return;
    if (action === 'delete') {
      await this.runSeriesJob('occurrence-cancel', { id: series.id, occurrenceStartMs });
      return;
    }
    if (action === 'reschedule') {
      const b = await this.db.get<{ status: string; start_ms: number | string; end_ms: number | string }>(
        sql`SELECT status, start_ms, end_ms FROM booking WHERE uid = ${uid} LIMIT 1`,
      );
      if (b?.status !== 'accepted') throw new OutboxSkipError(`calendar move for ${uid} skipped: the date is ${b?.status ?? 'gone'}`);
      this.requireRecurrence(series.calendarDestination);
      const ctx = await this.seriesContext(series);
      const moved = await this.calendar.updateEvent({
        connectionRef: series.calendarDestination,
        calendarId: series.calendarCalendarId ?? ctx.calendarId,
        externalEventId: series.calendarEventId,
        occurrenceStartUtc: new Date(occurrenceStartMs).toISOString(),
        title: series.title,
        startUtc: new Date(Number(b.start_ms)).toISOString(),
        endUtc: new Date(Number(b.end_ms)).toISOString(),
        attendeeEmails: ctx.attendees,
        organizerEmail: ctx.organizerEmail,
        timeZone: series.anchor.timeZone,
        sendInvitations: true,
      });
      if (moved.cancelled) {
        throw new OutboxSkipError(`calendar move for ${uid} skipped: the series' event was deleted on the calendar`);
      }
    }
  }

  /** Write a series' one repeating event, once (claimed like a booking's destination, DH1). */
  private async writeSeries(series: HostEventSeries): Promise<void> {
    const destination =
      series.calendarDestination ?? (await loadDestinationConnectionRefs(this.db, series.hostMemberId, null))[0] ?? null;
    if (!destination) return;
    this.requireRecurrence(destination);
    const token = await claimSeriesCalendar(this.db, series.id);
    if (!token) return; // already written, or being written by another attempt
    const ctx = await this.seriesContext(series);
    const first = firstOccurrence(series);
    let created;
    try {
      created = await this.calendar.createEvent({
        connectionRef: destination,
        calendarId: ctx.calendarId,
        title: series.title,
        description: series.description,
        startUtc: new Date(first.startMs).toISOString(),
        endUtc: new Date(first.endMs).toISOString(),
        attendeeEmails: ctx.attendees,
        organizerEmail: ctx.organizerEmail,
        requestConferenceLink: wantsConferencingLink(series.locationKind, null),
        timeZone: series.anchor.timeZone,
        // dCal emails nobody about a host event: the calendar invites the attendees, once for the series.
        sendInvitations: true,
        recurrence: await this.recurrenceOf(series),
      });
    } catch (err) {
      await releaseSeriesCalendar(this.db, series.id, token);
      throw err;
    }
    await fillSeriesCalendar(this.db, series.id, token, {
      externalEventId: created.externalEventId,
      externalCalendarId: created.externalCalendarId ?? ctx.calendarId ?? null,
      meetingUrl: created.meetingUrl ?? null,
      destination,
    });
  }

  /**
   * Never write a series as one lone event: a connection whose backend cannot
   * hold a repeating event (an overlay older than ADR 0012) skips the job.
   */
  private requireRecurrence(connectionRef: string): void {
    if (!calendarFeatures(this.calendar, connectionRef).recurrence) {
      throw new OutboxSkipError('the connected calendar cannot hold a repeating event, so the series was not written to it');
    }
  }

  /** Who is on a series' event (the host first) and where it is written. */
  private async seriesContext(
    series: HostEventSeries,
  ): Promise<{ attendees: string[]; organizerEmail: string | null; calendarId: string | undefined }> {
    const host = await this.db.get<{ email: string | null }>(
      sql`SELECT email FROM member WHERE id = ${series.hostMemberId} LIMIT 1`,
    );
    const organizerEmail = host?.email ?? null;
    const seen = new Set<string>();
    const attendees = [organizerEmail, ...series.attendees]
      .filter((e): e is string => !!e)
      .filter((e) => {
        const k = normalizeAttendeeEmail(e);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    // A host event names no calendar beneath the connection: the connection ref is the destination.
    return { attendees, organizerEmail, calendarId: undefined };
  }

  /**
   * The series' rule for the calendar, with the dates it must not have: those
   * skipped because something else was there, and those cancelled one by one
   * (and not moved), among the dates written so far.
   */
  private async recurrenceOf(series: HostEventSeries): Promise<EventRecurrence> {
    const first = firstOccurrence(series);
    const written = new Set(seriesDates(series, first.startMs, Math.max(series.materializedUntilMs, first.startMs + 1)).map((o) => o.startMs));
    const rows = await loadSeriesOccurrences(this.db, series.id);
    const live = new Set(rows.filter((r) => r.status === 'accepted' || r.status === 'pending').map((r) => r.occurrenceStartMs));
    const excluded = new Set<number>(series.skipped.map((d) => d.startMs));
    // A date cancelled on its own; never one replaced by a move, whose date lives on elsewhere.
    for (const r of rows) if (r.status === 'cancelled' && !r.rescheduled && !live.has(r.occurrenceStartMs)) excluded.add(r.occurrenceStartMs);
    return {
      rrule: rruleFor(series.anchor, series.rule),
      frequency: series.rule.frequency,
      interval: series.rule.interval,
      weekdays: series.rule.weekdays,
      count: series.rule.count,
      untilDate: series.rule.untilDate,
      startDate: series.anchor.startDate,
      timeZone: series.anchor.timeZone,
      excludedStartsUtc: [...excluded]
        .filter((ms) => written.has(ms))
        .sort((a, b) => a - b)
        .map((ms) => new Date(ms).toISOString()),
    };
  }

  /**
   * The invitee email a create or a move counted on ended unsent (refused by
   * the mail service, or given up on): have the provider invite the guest
   * after all, so they are not left with no invitation.
   *
   * Queued behind that change in the booking's calendar queue, so the change
   * has run by now. Nothing to do when it wrote with the provider inviting
   * (it saw the email's fate itself), when this already ran, or when the
   * booking is no longer on (the worker skips a reinvite for a cancelled one).
   *
   * Providers invite a guest when the guest is ADDED with notifications on; a
   * save that changes nothing sends nothing (checked against Google on
   * 2026-10-30). So on the organizer's event only: the guest is taken off
   * quietly, then put back with the provider inviting. Same event, same room
   * (no new room is asked for), and the body is left as it is. Only that one
   * event, so the guest gets one invitation, not one per host's copy.
   */
  private async reinviteGuest(uid: string, inviteeEmailId: string | undefined): Promise<void> {
    if (!inviteeEmailId) return;
    const change = await findCalendarChangeForInviteeEmail(this.db, uid, inviteeEmailId);
    if (!change || change.action === 'delete') return;
    if (change.status === 'pending') {
      // Not reachable through the ordered queue unless that change has never
      // run yet; it then reads the email's fate itself. Look again after it.
      throw new InviteeEmailPendingError(`the calendar ${change.action} of ${uid} has not run yet`);
    }
    if (!change.mark.providerMuted || change.mark.reinvited) return;
    // Only for an email that really ended unsent. The worker queues this job
    // just before it records that end, so a moment's `pending` is waited out.
    const email = await this.db.get<{ status: string }>(
      sql`SELECT status FROM outbox WHERE id = ${inviteeEmailId} AND kind = 'email' LIMIT 1`,
    );
    if (email?.status === 'done') return;
    if (email?.status === 'pending') {
      throw new InviteeEmailPendingError(`the invitee's email for ${uid} has not ended yet`);
    }
    const ctx = await loadBookingForCalendarWrite(this.db, uid);
    if (!ctx) return;
    const inviteeKey = ctx.inviteeKey ?? null;
    if (!inviteeKey || inviteeKey === normalizeAttendeeEmail(ctx.organizerEmail)) return;
    const refs = (await loadBookingReferences(this.db, ctx.bookingId, 'calendar_event')).filter((r) => r.externalEventId);
    const inviting = invitingDestination(ctx, refs.map((r) => r.destination));
    const target = refs.find((r) => (r.destination ?? ctx.destinationRefs[0] ?? null) === inviting);
    if (!target) {
      this.log.warn(`no organizer event to invite the guest of ${uid} from`);
      return;
    }
    const destination = target.destination ?? ctx.destinationRefs[0] ?? '';
    const attendees = attendeesFor(ctx, destination);
    const withoutGuest = attendees.filter((e) => normalizeAttendeeEmail(e) !== inviteeKey);
    // A provider keeps the guest list as it is when given none, so the guest
    // can be taken off only while someone else stays on (the organizer, on
    // their own event).
    if (withoutGuest.length === 0 || withoutGuest.length === attendees.length) {
      this.log.warn(`cannot re-invite the guest of ${uid}: the event has nobody else on it`);
      return;
    }
    const event = {
      // A deleted event comes back as cancelled (skipped below), on any backend.
      reportDeleted: true,
      connectionRef: destination,
      calendarId: target.externalCalendarId ?? ctx.destinationCalendarIds[destination],
      externalEventId: target.externalEventId!,
      title: ctx.title,
      startUtc: ctx.startUtc,
      endUtc: ctx.endUtc,
      organizerEmail: ctx.organizerEmail,
      timeZone: ctx.attendeeTimeZone,
    };
    // Two steps, each recorded once done. A retry never takes the guest off
    // again, and putting back a guest who is already on changes nothing, so
    // the provider never invites them twice.
    let mark = change.mark;
    // An event deleted on the calendar invites nobody: say so, never record a
    // reinvite that did not happen.
    const deleted = (): never => {
      throw new OutboxSkipError(`cannot re-invite the guest of ${uid}: the event was deleted on the calendar`);
    };
    if (!mark.guestRemoved) {
      if ((await this.calendar.updateEvent({ ...event, attendeeEmails: withoutGuest, sendInvitations: false })).cancelled) deleted();
      mark = { ...mark, guestRemoved: true };
      await writeCalendarChangeMark(this.db, change.id, mark);
    }
    if ((await this.calendar.updateEvent({ ...event, attendeeEmails: attendees, sendInvitations: true })).cancelled) deleted();
    await writeCalendarChangeMark(this.db, change.id, { ...mark, reinvited: true });
    this.log.log(`the provider invited the guest of ${uid}: the invitee email ${inviteeEmailId} was never sent`);
  }
}
