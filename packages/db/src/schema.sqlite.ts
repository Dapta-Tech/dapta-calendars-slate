/**
 * SQLite schema — a PORTABLE SUBSET of the Postgres source-of-truth
 * (schema.pg.ts), for zero-infra local dev only. Mirrors Postgres 1:1 on
 * table/column names (so the repository is dialect-agnostic). Where Postgres
 * uses jsonb / the GiST EXCLUDE constraint, SQLite uses text / an app-level
 * check. SQLite never dictates the schema — Postgres does; this only tracks it.
 *
 * Portable column choices: text UUID PKs (crypto.randomUUID()), instants as
 * INTEGER epoch-ms, dates "YYYY-MM-DD" / times "HH:mm" as TEXT, booleans as
 * INTEGER 0/1, arrays / structured config as TEXT JSON.
 */
import { primaryKey, sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';

export const account = sqliteTable('account', {
  id: text('id').primaryKey(),
  // The canonical public code: a 6-char unambiguous short code for new
  // accounts (see @slate/engine short-links); legacy `acct-…`/`dev-…` codes
  // are re-coded by the migrate() data fixup and kept alive in account_alias.
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  // Stable id of this account in an upstream identity service, used by the
  // `workos` auth provider to project the external tenant onto a local account.
  // Nullable + unique (NULLs distinct): seeded/local accounts have none.
  externalId: text('external_id'),
  // Premium vanity slug (globally unique, [a-z0-9-]{3,30}); when set it is the
  // canonical public code and `code` stays as a permanent alias.
  vanitySlug: text('vanity_slug'),
  // Cached IAM verdict ('paid' | 'free'; NULL = never checked) + check time.
  // IAM is the source of truth — this is never a Calendars-side billing state.
  daptaEntitlement: text('dapta_entitlement'),
  entitlementCheckedAt: integer('entitlement_checked_at'),
  // The account's choice to hide the Dapta branding on its public pages (0/1).
  // Honoured only while the verdict above reads 'paid': see showDaptaBranding.
  hideBranding: integer('hide_branding').notNull().default(0),
  // Onboarding gate 1 (ADR 0002): the workspace's qualification answers, keyed
  // by Forms' question bank. Written once, alongside the claim below.
  // Postgres `jsonb` ↔ SQLite `text` JSON, per the dual-dialect parity rule.
  onboarding: text('onboarding'),
  // The write-once qualification claim. NULL means "this account still owes
  // onboarding" — which is why migration 0012 STAMPS every pre-existing account,
  // so the wizard greets new signups only and never traps an existing host.
  onboardingCompletedAt: integer('onboarding_completed_at'),
  // O2 growth attribution: the 7-key allowlist blob captured at the front door
  // and claimed WRITE-ONCE onto this account. NULL is the truthful state for
  // organic traffic and for every account predating the migration — nothing
  // backfills it, because a synthetic value here can never be corrected.
  // Postgres `jsonb` ↔ SQLite `text` JSON, per the dual-dialect parity rule.
  attribution: text('attribution'),
  // The write-once attribution claim. Also refuses accounts older than the
  // 10-minute window, so a campaign click by the owner of an established
  // workspace can never restamp its origin.
  attributionClaimedAt: integer('attribution_claimed_at'),
  createdAt: integer('created_at').notNull(),
});

/**
 * Retired public codes (legacy `acct-…`/`dev-…`, re-coded short codes): each
 * alias permanently resolves to its account so no shared link ever breaks —
 * the web layer 308-redirects alias URLs to the canonical code.
 */
export const accountAlias = sqliteTable('account_alias', {
  alias: text('alias').primaryKey(),
  accountId: text('account_id').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const member = sqliteTable('member', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  // Stable id of this member's user in an upstream identity service (the JWT
  // `sub`). Unique per account; the `workos` provider resolves/creates the
  // member projection by it. Nullable: seeded/local members have none.
  externalId: text('external_id'),
  // This member's user id at the OAuth authorization server MCP clients sign in
  // with (a token's `sub`), recorded by the host login provider at web login
  // (0027). One member per subject within an account; NULL until then.
  idpSubject: text('idp_subject'),
  // Epoch ms the identity service last vouched for this member (its token's
  // issue time at a web login), refreshed at most once a day (0027). An MCP
  // sign-in reaches only members seen recently.
  loginSeenAt: integer('login_seen_at'),
  // Epoch ms an invitation to this member last went out (0031 / sqlite 0030):
  // written by the invite, moved by each resend (`claimInvitationSend`, the
  // shared one-a-minute window), never cleared. NULL for a member who came in
  // any other way. Marks a membership this app granted: the only kind a request
  // may act in by naming the account (ADR 0010).
  invitedAt: integer('invited_at'),
  handle: text('handle'),
  displayName: text('display_name'),
  email: text('email'),
  // Account-level role (distinct from team_membership.role): `owner` | `admin` |
  // `member`. Every account keeps ≥1 owner (last-owner guard). Default `member`;
  // the first member of an account is promoted to `owner` (seed + migration backfill).
  role: text('role').notNull().default('member'),
  // Lifecycle: `active` | `invited` (invited-by-email, not yet signed in) |
  // `disabled` (revoked access, row kept for history). Default `active`.
  status: text('status').notNull().default('active'),
  avatarUrl: text('avatar_url'),
  coverUrl: text('cover_url'),
  brandColor: text('brand_color'),
  layout: text('layout'),
  bookingPageStyle: text('booking_page_style'),
  // The look before the last apply (0021): one step of undo, never rendered.
  brandBackup: text('brand_backup'),
  brandAppliedAt: integer('brand_applied_at'),
  timeZone: text('time_zone').notNull().default('UTC'),
  weekStart: text('week_start').notNull().default('sunday'),
  locale: text('locale'),
  timeFormat: integer('time_format').notNull().default(12),
  defaultScheduleId: text('default_schedule_id'),
  createdAt: integer('created_at').notNull(),
});

// Invitation emails each account sent per UTC day (0032 / sqlite 0031): the
// atomic daily cap, taken by `takeInvitationQuota`.
export const memberInviteQuota = sqliteTable(
  'member_invite_quota',
  {
    accountId: text('account_id').notNull(),
    day: text('day').notNull(),
    sent: integer('sent').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.day] })],
);

export const schedule = sqliteTable('schedule', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id').notNull(),
  name: text('name').notNull(),
  timeZone: text('time_zone').notNull().default('UTC'),
  createdAt: integer('created_at').notNull(),
  /** Set when the schedule is one event type's private custom hours; NULL = reusable. */
  eventTypeId: text('event_type_id'),
});

export const availability = sqliteTable('availability', {
  id: text('id').primaryKey(),
  scheduleId: text('schedule_id').notNull(),
  days: text('days'),
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
  date: text('date'),
});

// The workspace brand kit (0022): one row per account; snapshotted into a
// member's branding on "Apply kit", rendered directly by team pages.
export const accountBranding = sqliteTable('account_branding', {
  accountId: text('account_id').primaryKey(),
  config: text('config').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const team = sqliteTable('team', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug'),
  bio: text('bio'),
  logoUrl: text('logo_url'),
  timeZone: text('time_zone').notNull().default('UTC'),
  hideBranding: integer('hide_branding').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const teamMembership = sqliteTable('team_membership', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  teamId: text('team_id').notNull(),
  memberId: text('member_id').notNull(),
  role: text('role').notNull().default('member'),
  accepted: integer('accepted').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const eventType = sqliteTable('event_type', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id'),
  teamId: text('team_id'),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  lengthMinutes: integer('length_minutes').notNull(),
  scheduleId: text('schedule_id'),
  hidden: integer('hidden').notNull().default(0),
  schedulingType: text('scheduling_type'),
  /** Round robin only: 'availability' (NULL, the default) or 'equal'. See migration 0033 (pg). */
  rrDistribution: text('rr_distribution'),
  locations: text('locations'),
  bookingFields: text('booking_fields'),
  /**
   * Per-event reminders + follow-up (#68), JSON text. NULL = never configured
   * (the read falls back to the shipped defaults); `[]` = deliberately none.
   */
  reminders: text('reminders'),
  metadata: text('metadata'),
  minimumBookingNotice: integer('minimum_booking_notice').notNull().default(120),
  /** Booking window in calendar days ahead; NULL = no limit. See schema.pg.ts. */
  bookingWindowDays: integer('booking_window_days'),
  beforeEventBuffer: integer('before_event_buffer').notNull().default(0),
  afterEventBuffer: integer('after_event_buffer').notNull().default(0),
  slotInterval: integer('slot_interval'),
  requiresConfirmation: integer('requires_confirmation').notNull().default(0),
  /**
   * Duplicate-booking guard (#69/AB1): 1 = one normalized email may hold at
   * most one UPCOMING booking on this event type. Off (0) by default and off
   * on every already-saved event — turning it on is the host's choice. Not a
   * security control: email is verified nowhere, so it prevents accidents.
   */
  preventDuplicateBookings: integer('prevent_duplicate_bookings').notNull().default(0),
  /**
   * 1 = bookings of THIS event do not block the host's other events, and theirs
   * do not block this one (they keep to their own "overlap lane", see
   * `overlap-lane.ts`). Off (0) by default and off on every already-saved
   * event. Personal events only: a team event's value is stored but ignored.
   * See migration 0041.
   */
  allowConcurrentBookings: integer('allow_concurrent_bookings').notNull().default(0),
  seatsPerTimeSlot: integer('seats_per_time_slot'),
  /** Per-event calendar write destination override; NULL = fall back to the
   *  host's member-level `is_destination` calendar (calendar-refs.ts). */
  destinationCalendarId: text('destination_calendar_id'),
  /** H2 (#108): CRM contact property mappings, keyed by provider, as JSON text.
   *  NULL = never configured. The Postgres twin is `jsonb`. */
  crmPropertyMappings: text('crm_property_mappings'),
  /** The calendar title and description templates; NULL = none. See schema.pg.ts. */
  calendarTitleTemplate: text('calendar_title_template'),
  calendarDescriptionTemplate: text('calendar_description_template'),
  /** Redirect after booking (https URL); NULL = none. See schema.pg.ts. */
  successRedirectUrl: text('success_redirect_url'),
  /** Tracking and pixels on the booking page, as JSON text; NULL = none. See schema.pg.ts. */
  tracking: text('tracking'),
  /**
   * What the redirect after booking carries to the host's page: 'event' or
   * 'event_and_invitee' (`SUCCESS_REDIRECT_DATA_MODES` in @slate/types). NULL =
   * the address as typed. See migration 0037 (pg).
   */
  successRedirectData: text('success_redirect_data'),
  createdAt: integer('created_at').notNull(),
});

/**
 * Per-event conflict-calendar override: the set of `connected_calendar` rows
 * THIS event checks for conflicts. Empty for an event = fall back to the
 * host's member-level `check_conflicts` calendars (calendar-refs.ts).
 */
export const eventTypeConflictCalendar = sqliteTable('event_type_conflict_calendar', {
  eventTypeId: text('event_type_id').notNull(),
  connectedCalendarId: text('connected_calendar_id').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const eventTypeHost = sqliteTable('event_type_host', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  eventTypeId: text('event_type_id').notNull(),
  memberId: text('member_id').notNull(),
  isFixed: integer('is_fixed').notNull().default(0),
  priority: integer('priority'),
  weight: integer('weight'),
  scheduleId: text('schedule_id'),
  createdAt: integer('created_at').notNull(),
});

export const booking = sqliteTable('booking', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  uid: text('uid').notNull().unique(),
  eventTypeId: text('event_type_id'),
  hostMemberId: text('host_member_id'),
  teamId: text('team_id'),
  title: text('title').notNull(),
  startMs: integer('start_ms').notNull(),
  endMs: integer('end_ms').notNull(),
  status: text('status').notNull().default('accepted'),
  /** Human detail of the Where (address, number, custom label). */
  location: text('location'),
  /**
   * The event type's location kind, SNAPSHOTTED at booking time. Null for rows
   * written before the kind existed — the render falls back to `location`.
   */
  locationKind: text('location_kind'),
  meetingUrl: text('meeting_url'),
  attendeeTimeZone: text('attendee_time_zone'),
  /**
   * The language the invitee booked in (`en` | `es`): the invitee's emails are
   * written in it, the host's keep the host's own. Recorded only when known (the
   * booking page's language, an API caller's explicit `attendee.language`);
   * NULL, every booking before this column and every write naming none, keeps
   * the invitee's mail in the host's language. Deliberately NOT
   * `booking_attendee.language`, which the v2 surface fills with a default.
   */
  locale: text('locale'),
  /** The rendered calendar event body; NULL = none, '' = cleared. See schema.pg.ts. */
  calendarDescription: text('calendar_description'),
  /** 1 once the booking's calendar event is shared beyond its booker. See schema.pg.ts. */
  seated: integer('seated'),
  responses: text('responses'),
  metadata: text('metadata'),
  cancellationReason: text('cancellation_reason'),
  cancelledBy: text('cancelled_by'),
  rescheduled: integer('rescheduled'),
  fromReschedule: text('from_reschedule'),
  rescheduledFromUid: text('rescheduled_from_uid'),
  rescheduledToUid: text('rescheduled_to_uid'),
  reschedulingReason: text('rescheduling_reason'),
  rescheduledByEmail: text('rescheduled_by_email'),
  recurringEventId: text('recurring_event_id'),
  /**
   * Which bookings of the host this one competes with for time: `'host'` for
   * every normal booking, host event and series date; the event type's id for
   * a booking of an event with `allow_concurrent_bookings` on. Two bookings of
   * one host may overlap only in different lanes (`booking_no_overlap` on
   * Postgres, the same check in the app on both). See `overlap-lane.ts`.
   */
  overlapLane: text('overlap_lane').notNull().default('host'),
  /** Namespaced by account before it is stored (#104) — this `unique` is
   *  GLOBAL, so a raw caller-supplied key would be claimable across
   *  tenants. Go through `scopedIdempotencyKey` on every read and write. */
  idempotencyKey: text('idempotency_key').unique(),
  /**
   * The campaign the booking came from: `{ utm_source, utm_medium,
   * utm_campaign, utm_term, utm_content }`, each optional (`bookingUtmSchema`
   * in @slate/types). NULL = none. See migration 0037 (pg).
   */
  utm: text('utm'),
  /** The .ics SEQUENCE counter of the meeting this booking starts (see schema.pg.ts). */
  icsSequence: integer('ics_sequence').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const bookingAttendee = sqliteTable('booking_attendee', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  /**
   * `lower(trim(email))`, indexed, for the duplicate-booking guard (#69/AB1).
   * NULLABLE on purpose, unlike `booking_guest.email_normalized`: migrations
   * land before the API that writes this column, so rows inserted in that
   * window carry NULL. Every read coalesces — see `normalizedEmailSql`.
   * `+tags` are NOT stripped (#69: most providers treat them as distinct).
   */
  emailNormalized: text('email_normalized'),
  timeZone: text('time_zone'),
  phone: text('phone'),
  notes: text('notes'),
  /** Attendee notification language (`en` | `es`), persisted since H2 (#108).
   *  See the Postgres twin for why it was previously dropped. */
  language: text('language'),
  createdAt: integer('created_at').notNull(),
});

/** Post-create guests. Kept separate so case-insensitive dedupe has a safe unique key. */
export const bookingGuest = sqliteTable('booking_guest', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  email: text('email').notNull(),
  emailNormalized: text('email_normalized').notNull(),
  name: text('name'),
  timeZone: text('time_zone'),
  createdAt: integer('created_at').notNull(),
});

/** Assigned host set for multi-host bookings (collective / fixed_round_robin). */
export const bookingHost = sqliteTable('booking_host', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  memberId: text('member_id').notNull(),
  isFixed: integer('is_fixed').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const slotReservation = sqliteTable('slot_reservation', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  eventTypeId: text('event_type_id').notNull(),
  memberId: text('member_id').notNull(),
  slotStartMs: integer('slot_start_ms').notNull(),
  slotEndMs: integer('slot_end_ms').notNull(),
  // The handle a caller holds a slot by. Every read and delete of a hold keys on
  // it, so it is indexed by `slot_reservation_uid_idx` (migration
  // …_slot_reservation_uid_index). Not unique: nothing asserts uid uniqueness today.
  uid: text('uid').notNull(),
  releaseAtMs: integer('release_at_ms').notNull(),
  isSeat: integer('is_seat').notNull().default(0),
  /** The overlap lane of the event this holds a time for (see `booking.overlap_lane`). */
  overlapLane: text('overlap_lane').notNull().default('host'),
  createdAt: integer('created_at').notNull(),
});

export const connectedCalendar = sqliteTable('connected_calendar', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id').notNull(),
  /** Generic provider key (e.g. "google" | "outlook"); NO vendor bridge name. */
  provider: text('provider').notNull(),
  externalId: text('external_id').notNull(),
  primaryEmail: text('primary_email'),
  /** The connected account's own profile photo, when the calendar backend
   *  reports one. A FALLBACK for the public page, never written onto the
   *  member — what a host uploads in the studio always wins. */
  avatarUrl: text('avatar_url'),
  isDestination: integer('is_destination').notNull().default(0),
  checkConflicts: integer('check_conflicts').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  /** Persisted health (last explicit probe): NULL last_check_at = never checked. */
  lastCheckAt: integer('last_check_at'),
  lastCheckOk: integer('last_check_ok'),
  lastCheckDetail: text('last_check_detail'),
});

/** Provider calendars discovered beneath a connected account/credential. */
export const providerCalendar = sqliteTable('provider_calendar', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id').notNull(),
  connectedCalendarId: text('connected_calendar_id').notNull(),
  externalId: text('external_id').notNull(),
  name: text('name').notNull(),
  email: text('email'),
  isPrimary: integer('is_primary').notNull().default(0),
  readOnly: integer('read_only').notNull().default(1),
  accessRole: text('access_role').notNull().default('none'),
  source: text('source').notNull().default('shared'),
  canRead: integer('can_read').notNull().default(1),
  canReadFreeBusy: integer('can_read_free_busy').notNull().default(1),
  canCreate: integer('can_create').notNull().default(0),
  canUpdate: integer('can_update').notNull().default(0),
  canDelete: integer('can_delete').notNull().default(0),
  syncStatus: text('sync_status').notNull().default('healthy'),
  lastSyncedAt: integer('last_synced_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Hashed, tenant/key/path-scoped mutation replay records (never stores plaintext keys). */
export const apiIdempotency = sqliteTable('api_idempotency', {
  id: text('id').primaryKey(),
  namespaceHash: text('namespace_hash').notNull().unique(),
  accountId: text('account_id').notNull(),
  apiKeyId: text('api_key_id').notNull(),
  method: text('method').notNull(),
  path: text('path').notNull(),
  requestHash: text('request_hash').notNull(),
  statusCode: integer('status_code'),
  responseBody: text('response_body'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

export const apiKey = sqliteTable('api_key', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull().unique(),
  last4: text('last4').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  scopes: text('scopes'),
  eventTypeIds: text('event_type_ids'),
  lastUsedAtMs: integer('last_used_at_ms'),
  expiresAtMs: integer('expires_at_ms'),
  revokedAtMs: integer('revoked_at_ms'),
  createdAt: integer('created_at').notNull(),
});

export const webhook = sqliteTable('webhook', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id'),
  teamId: text('team_id'),
  eventTypeId: text('event_type_id'),
  subscriberUrl: text('subscriber_url').notNull(),
  /** LEGACY plaintext signing secret (W / #75). Read-only fallback: rows written
   *  before the envelope still sign, and are re-sealed into `secretCipher` the
   *  first time a key is present at signing time. Never written with a plaintext
   *  value by new code — only cleared to NULL on re-seal. */
  secret: text('secret'),
  /** AES-256-GCM envelope (`v1.<iv>.<tag>.<ciphertext>`) bound to
   *  `${accountId}:webhook:${id}`. Decrypted ONLY at signing time. */
  secretCipher: text('secret_cipher'),
  eventTriggers: text('event_triggers'),
  active: integer('active').notNull().default(1),
  createdAt: integer('created_at').notNull(),
});

export const bookingReference = sqliteTable('booking_reference', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  /** DH1: destination (connection ref) this event was written to; UNIQUE with booking_id. */
  destination: text('destination'),
  type: text('type').notNull(),
  externalEventId: text('external_event_id'),
  externalCalendarId: text('external_calendar_id'),
  meetingUrl: text('meeting_url'),
  createdAt: integer('created_at').notNull(),
});

/**
 * A repeating host event (ADR 0012): the rule, the attendees and the one
 * repeating event on the host's calendar. Its dated occurrences are `booking`
 * rows linked by `booking.recurring_event_id`. See migration 0041 (pg).
 */
export const hostEventSeries = sqliteTable('host_event_series', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  hostMemberId: text('host_member_id').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  locationKind: text('location_kind'),
  /** The zone the wall clock is kept in. */
  timeZone: text('time_zone').notNull(),
  /** First occurrence's date, YYYY-MM-DD in `time_zone`. */
  startDate: text('start_date').notNull(),
  /** Local start time, HH:mm, on every date. */
  startTime: text('start_time').notNull(),
  durationMinutes: integer('duration_minutes').notNull(),
  /** 'daily' | 'weekly'. */
  frequency: text('frequency').notNull(),
  intervalCount: integer('interval_count').notNull().default(1),
  /** Weekly: comma-separated days (monday,...). */
  weekdays: text('weekdays').notNull().default(''),
  occurrenceCount: integer('occurrence_count'),
  untilDate: text('until_date'),
  attendees: text('attendees'),
  /** 'active' (dates still to write), 'ended' (every date written) or 'cancelled'. */
  status: text('status').notNull().default('active'),
  /**
   * Bumped by every write that changes the series or its dates (written ahead,
   * cut, moved). A write that read an older revision gives way; each date is
   * keyed with the revision that wrote it, so a whole series moved onto its
   * old times writes them again.
   */
  revision: integer('revision').notNull().default(0),
  /** Occurrences starting before this are written as bookings (the rolling horizon). */
  materializedUntilMs: integer('materialized_until_ms').notNull(),
  /** Dates left out because something else was there: [{ startMs, date, reason }]. */
  skipped: text('skipped'),
  /** 'queued' | 'not_connected' | 'deleted'. */
  calendarState: text('calendar_state').notNull().default('not_connected'),
  calendarDestination: text('calendar_destination'),
  calendarEventId: text('calendar_event_id'),
  calendarCalendarId: text('calendar_calendar_id'),
  /** The write in flight for the calendar event (DH1-style claim), null when none. */
  calendarClaim: text('calendar_claim'),
  meetingUrl: text('meeting_url'),
  /** The series this one continues: a move of "this and following". */
  splitFrom: text('split_from'),
  /** Account-scoped like `booking.idempotency_key` (`scopedIdempotencyKey`). */
  idempotencyKey: text('idempotency_key').unique(),
  metadata: text('metadata'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** B7/DM1: durable side-effect queue (calendar write-out + webhook delivery). */
export const outbox = sqliteTable('outbox', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  action: text('action').notNull(),
  bookingUid: text('booking_uid'),
  accountId: text('account_id'),
  webhookId: text('webhook_id'),
  payload: text('payload'),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  nextAttemptAt: integer('next_attempt_at').notNull(),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  /** Epoch-ms until which a worker owns the row (0026); NULL = not claimed. */
  leaseUntil: integer('lease_until'),
  /** Which claim holds the lease; outcomes are written only by its holder. */
  leaseToken: text('lease_token'),
  /** Epoch-ms of the first failed attempt; the retry horizon counts from it. */
  firstFailedAt: integer('first_failed_at'),
  /** Rows of one kind sharing it go one at a time, in queue order (0027/0026). */
  orderKey: text('order_key'),
});

/**
 * Per-account notification controls (toggles + template overrides). Absent row
 * = shipped default (enabled, stock template); subject/body NULL = stock
 * template; reminder_lead_minutes = TEXT JSON array (reminder key only).
 */
export const notificationSetting = sqliteTable('notification_setting', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  emailKey: text('email_key').notNull(),
  enabled: integer('enabled').notNull().default(1),
  subject: text('subject'),
  body: text('body'),
  reminderLeadMinutes: text('reminder_lead_minutes'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * H1a (#63 / ADR 0001): ONE third-party integration credential per (account,
 * provider). The pasted private-app token is stored AES-256-GCM encrypted under
 * a `v1.<iv>.<tag>.<ciphertext>` envelope bound to (account_id, provider), and
 * is NEVER returned to a client — `label` + `token_last4` are the whole of what
 * a status view may show.
 *
 * Disconnecting is a SOFT delete: `status = 'disconnected'` and `token_cipher`
 * nulled. The row's `id` must survive, because `booking_reference.destination`
 * points at it — a hard delete would mint a new id on reconnect, orphan every
 * stored reference, and turn the first post-reconnect cancellation into a
 * duplicate meeting.
 *
 * Health mirrors `connected_calendar.last_check_*` so the two read alike, plus
 * `last_error_detail`: the STRUCTURED provider error (category + the missing
 * scope names), so a UI can name the exact checkbox that was missed rather than
 * re-parsing prose.
 */
export const accountIntegration = sqliteTable('account_integration', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  /** Vendor key, e.g. `hubspot`. UNIQUE with account_id. */
  provider: text('provider').notNull(),
  /** `connected` | `unhealthy` | `disconnected`. Never auto-disabled. */
  status: text('status').notNull().default('connected'),
  /** `v1.<iv>.<tag>.<ciphertext>`; NULL once disconnected (credential scrubbed). */
  tokenCipher: text('token_cipher'),
  label: text('label'),
  tokenLast4: text('token_last4'),
  lastCheckAt: integer('last_check_at'),
  lastCheckOk: integer('last_check_ok'),
  lastCheckDetail: text('last_check_detail'),
  /** Structured provider error: `{ category, requiredGranularScopes }` as TEXT JSON. */
  lastErrorDetail: text('last_error_detail'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * One-off links (#69 / AB2, #110) — see `schema.pg.ts` for the full rationale;
 * Postgres is the source of truth and this mirrors it 1:1 on table and column
 * names, with `bigint` epoch-ms landing as `integer`.
 *
 * A GRANT over an event type the host already has, never a meeting of its own:
 * no duration, no availability, no title. `token` is stored IN CLEAR and unique
 * per `docs/adr/0003-public-tokens-have-two-storage-policies.md`; the unique
 * index lives in the migration, not here, because these files declare no
 * indexes. `consumed_at` survives a later cancel of the booking that set it.
 */
export const oneOffLink = sqliteTable('one_off_link', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  eventTypeId: text('event_type_id').notNull(),
  token: text('token').notNull(),
  createdByMemberId: text('created_by_member_id'),
  createdAt: integer('created_at').notNull(),
  consumedAt: integer('consumed_at'),
  consumedBookingId: text('consumed_booking_id'),
  revokedAt: integer('revoked_at'),
});

export const oauthRecord = sqliteTable(
  'oauth_record',
  {
    kind: text('kind').notNull(),
    id: text('id').notNull(),
    payload: text('payload').notNull(),
    grantId: text('grant_id'),
    uid: text('uid'),
    accountId: text('account_id'),
    expiresAt: integer('expires_at'),
    consumedAt: integer('consumed_at'),
  },
  (t) => [primaryKey({ columns: [t.kind, t.id] })],
);

export const sqliteSchema = {
  account,
  member,
  schedule,
  availability,
  team,
  teamMembership,
  eventType,
  eventTypeHost,
  eventTypeConflictCalendar,
  booking,
  bookingAttendee,
  bookingGuest,
  bookingHost,
  slotReservation,
  connectedCalendar,
  providerCalendar,
  apiIdempotency,
  apiKey,
  webhook,
  bookingReference,
  outbox,
  notificationSetting,
  accountIntegration,
  oneOffLink,
  accountBranding,
  oauthRecord,
};
