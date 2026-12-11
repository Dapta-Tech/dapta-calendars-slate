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
 * Two bookings of one host can overlap only if they are in different lanes, and
 * every busy read asks for the lane of the event it is evaluating and counts
 * only that lane. So an event with the option on blocks (and is blocked by)
 * itself alone, and normal events behave exactly as before. Holds
 * (`slot_reservation.overlap_lane`) follow the same rule.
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
 * The same lane is enforced twice, as every overlap guard is: in the app check
 * inside the write's transaction (both dialects) and by the Postgres
 * `booking_no_overlap` EXCLUDE, which compares `overlap_lane` too.
 */
import { sql, type Db } from './client';

/** The lane of every normal booking, host event and team booking. */
export const HOST_LANE = 'host';

/** The fields of an event type its lane is derived from. */
export interface LaneSource {
  id: string;
  team_id: string | null;
  allow_concurrent_bookings?: number | boolean | null;
}

/** The lane a booking (or hold) of this event type is written in. */
export function overlapLaneFor(eventType: LaneSource | null | undefined): string {
  if (!eventType) return HOST_LANE;
  // Personal events only (see the file header); `!!` reads 0/1 and booleans alike.
  if (eventType.team_id != null) return HOST_LANE;
  return eventType.allow_concurrent_bookings ? eventType.id : HOST_LANE;
}

/** The lane for an event type id (a booking's `event_type_id` may be null: a host event). */
export async function overlapLaneForId(db: Db, eventTypeId: string | null | undefined): Promise<string> {
  if (!eventTypeId) return HOST_LANE;
  const row = await db.get<LaneSource>(
    sql`SELECT id, team_id, allow_concurrent_bookings FROM event_type WHERE id = ${eventTypeId} LIMIT 1`,
  );
  return overlapLaneFor(row);
}
