/**
 * Overlap lanes: which of a host's bookings compete for time.
 *
 * Until `allow_concurrent_bookings` every booking of a host blocked every other
 * one. Now each booking carries an `overlap_lane`:
 *
 *   - `'host'` for everything normal: events without the option, host events
 *     (no event type), series dates, and any TEAM event.
 *   - the event type's id for a booking of an event with the option on.
 *
 * Two bookings of one host can overlap only if they are in different lanes AND
 * belong to different events. Every busy read asks for the lane of the event it
 * is evaluating and counts that lane PLUS every booking of the same event type,
 * whatever lane it was written in ("the same event always competes", below). So
 * an event with the option on blocks (and is blocked by) itself alone, and
 * normal events behave exactly as before. Holds (`slot_reservation.overlap_lane`)
 * follow the same rule.
 *
 * The same-event rule exists because flipping `allow_concurrent_bookings` does
 * not rewrite existing rows: a booking made while the option was off sits in
 * lane `'host'`, one made while it was on sits in the event's own lane. Without
 * the rule, after a flip the event would read only its NEW lane and accept a
 * second booking at the very time of its first, for one host: a single-capacity
 * event double-booked. Group events keep their own rule on top (their bookings
 * are the event's own seats, see `loadBusyForHost`'s self-exclusion).
 *
 * Scope of v1: the option applies to PERSONAL events only. A team event's
 * stored value is ignored here (lane `'host'`), because a team booking is
 * assigned across several hosts and its round-robin/collective guards read
 * every host's busy time.
 *
 * NOT bypassed: busy time from a connected external calendar. dCal writes each
 * booking to the host's calendar, and an interval read back from it carries no
 * dCal event id, so it cannot be told apart from a foreign event. The option
 * therefore only helps a host who connects no calendar, or who turns conflict
 * checking off on it; connected-calendar busy keeps blocking every event.
 *
 * The same rule is enforced twice, as every overlap guard is: in the app check
 * inside the write's transaction (both dialects) and by two Postgres EXCLUDEs:
 * `booking_no_overlap` (host + lane) and `booking_no_overlap_event` (host +
 * event type).
 */
import { sql, type Db } from './client';

/** The lane of every normal booking, host event and team booking. */
export const HOST_LANE = 'host';

/** The fields of an event type its lane is derived from. */
export interface LaneSource {
  id: string;
  team_id: string | null;
  /** Required on purpose: a SELECT that forgets the column must fail typecheck, not read as "off". */
  allow_concurrent_bookings: number | boolean | null;
}

/**
 * What a booking, hold or move competes with: the lane of the event being
 * evaluated plus every booking of the same event type (any lane). `eventTypeId`
 * is null for a host event, which has no event type and so only its lane.
 */
export interface OverlapScope {
  lane: string;
  eventTypeId: string | null;
}

/** The scope of a host event (or any caller that has no event type): the host lane alone. */
export const HOST_SCOPE: OverlapScope = { lane: HOST_LANE, eventTypeId: null };

/** The scope an event type is evaluated (and written) in. */
export function overlapScopeFor(eventType: LaneSource | null | undefined): OverlapScope {
  return { lane: overlapLaneFor(eventType), eventTypeId: eventType?.id ?? null };
}

/** SQL: this booking (alias `b`) competes with the scope. */
export function bookingCompetesSql(scope: OverlapScope) {
  return scope.eventTypeId
    ? sql`(b.overlap_lane = ${scope.lane} OR b.event_type_id = ${scope.eventTypeId})`
    : sql`b.overlap_lane = ${scope.lane}`;
}

/** SQL: this hold (a bare `slot_reservation` row) competes with the scope. */
export function holdCompetesSql(scope: OverlapScope) {
  return scope.eventTypeId
    ? sql`(overlap_lane = ${scope.lane} OR event_type_id = ${scope.eventTypeId})`
    : sql`overlap_lane = ${scope.lane}`;
}

/** The lane a booking (or hold) of this event type is written in. */
export function overlapLaneFor(eventType: LaneSource | null | undefined): string {
  if (!eventType) return HOST_LANE;
  // Personal events only (see the file header); `!!` reads 0/1 and booleans alike.
  if (eventType.team_id != null) return HOST_LANE;
  return eventType.allow_concurrent_bookings ? eventType.id : HOST_LANE;
}

/** The scope for an event type id (a booking's `event_type_id` may be null: a host event). */
export async function overlapScopeForId(db: Db, eventTypeId: string | null | undefined): Promise<OverlapScope> {
  if (!eventTypeId) return HOST_SCOPE;
  const row = await db.get<LaneSource>(
    sql`SELECT id, team_id, allow_concurrent_bookings FROM event_type WHERE id = ${eventTypeId} LIMIT 1`,
  );
  // A vanished event type keeps its id in the scope: its old bookings still compete.
  return row ? overlapScopeFor(row) : { lane: HOST_LANE, eventTypeId };
}
