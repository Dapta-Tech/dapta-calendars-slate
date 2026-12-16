/**
 * Postgres schema — THE SOURCE OF TRUTH. Postgres is what we trust: CI runs the
 * Postgres path first-class and production is managed Postgres. Full power: jsonb for
 * structured columns, the `booking_no_overlap` GiST EXCLUDE constraint (in the
 * migration). schema.sqlite.ts is a portable subset for zero-infra dev and never
 * limits this schema. Column names mirror it 1:1 so the repository is
 * dialect-agnostic; JSON columns are read through parseJsonColumn (object on PG,
 * string on SQLite) and written with a ::jsonb cast on PG.
 *
 * Booleans are INTEGER 0/1 on both engines (uniform reads); instants are BIGINT
 * epoch-ms (the int8range EXCLUDE operates over them).
 */
import { pgTable, primaryKey, text, bigint, integer, jsonb } from 'drizzle-orm/pg-core';

export const account = pgTable('account', {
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
  entitlementCheckedAt: bigint('entitlement_checked_at', { mode: 'number' }),
  // The account's choice to hide the Dapta branding on its public pages (0/1).
  // Honoured only while the verdict above reads 'paid': see showDaptaBranding.
  hideBranding: integer('hide_branding').notNull().default(0),
  // Onboarding gate 1 (ADR 0002): the workspace's qualification answers, keyed
  // by Forms' question bank. Written once, alongside the claim below.
  onboarding: jsonb('onboarding'),
  // The write-once qualification claim. NULL means "this account still owes
  // onboarding" — which is why migration 0013 STAMPS every pre-existing account,
  // so the wizard greets new signups only and never traps an existing host.
  onboardingCompletedAt: bigint('onboarding_completed_at', { mode: 'number' }),
  // O2 growth attribution: the 7-key allowlist blob captured at the front door
  // and claimed WRITE-ONCE onto this account. NULL is the truthful state for
  // organic traffic and for every account predating the migration — nothing
  // backfills it, because a synthetic value here can never be corrected.
  attribution: jsonb('attribution'),
  // The write-once attribution claim. Also refuses accounts older than the
  // 10-minute window, so a campaign click by the owner of an established
  // workspace can never restamp its origin.
  attributionClaimedAt: bigint('attribution_claimed_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/**
 * Retired public codes (legacy `acct-…`/`dev-…`, re-coded short codes): each
 * alias permanently resolves to its account so no shared link ever breaks —
 * the web layer 308-redirects alias URLs to the canonical code.
 */
export const accountAlias = pgTable('account_alias', {
  alias: text('alias').primaryKey(),
  accountId: text('account_id').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const member = pgTable('member', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  // Stable id of this member's user in an upstream identity service (the JWT
  // `sub`). Unique per account; the `workos` provider resolves/creates the
  // member projection by it. Nullable: seeded/local members have none.
  externalId: text('external_id'),
  // This member's user id at the OAuth authorization server MCP clients sign in
  // with (a token's `sub`), recorded by the host login provider at web login
  // (0028). One member per subject within an account; NULL until then.
  idpSubject: text('idp_subject'),
  // Epoch ms the identity service last vouched for this member (its token's
  // issue time at a web login), refreshed at most once a day (0028). An MCP
  // sign-in reaches only members seen recently.
  loginSeenAt: bigint('login_seen_at', { mode: 'number' }),
  // Epoch ms an invitation to this member last went out (0031 / sqlite 0030):
  // written by the invite, moved by each resend (`claimInvitationSend`, the
  // shared one-a-minute window), never cleared. NULL for a member who came in
  // any other way. Marks a membership this app granted: the only kind a request
  // may act in by naming the account (ADR 0010).
  invitedAt: bigint('invited_at', { mode: 'number' }),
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
  bookingPageStyle: jsonb('booking_page_style'),
  // The look before the last apply (0022): one step of undo, never rendered.
  brandBackup: jsonb('brand_backup'),
  brandAppliedAt: bigint('brand_applied_at', { mode: 'number' }),
  timeZone: text('time_zone').notNull().default('UTC'),
  weekStart: text('week_start').notNull().default('sunday'),
  locale: text('locale'),
  timeFormat: integer('time_format').notNull().default(12),
  defaultScheduleId: text('default_schedule_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// Invitation emails each account sent per UTC day (0032 / sqlite 0031): the
// atomic daily cap, taken by `takeInvitationQuota`.
export const memberInviteQuota = pgTable(
  'member_invite_quota',
  {
    accountId: text('account_id').notNull(),
    day: text('day').notNull(),
    sent: integer('sent').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.day] })],
);

export const schedule = pgTable('schedule', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id').notNull(),
  name: text('name').notNull(),
  timeZone: text('time_zone').notNull().default('UTC'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  /** Set when the schedule is one event type's private custom hours; NULL = reusable. */
  eventTypeId: text('event_type_id'),
});

export const availability = pgTable('availability', {
  id: text('id').primaryKey(),
  scheduleId: text('schedule_id').notNull(),
  days: text('days'),
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
  date: text('date'),
});

// The workspace brand kit (0023): one row per account; snapshotted into a
// member's branding on "Apply kit", rendered directly by team pages.
export const accountBranding = pgTable('account_branding', {
  accountId: text('account_id').primaryKey(),
  config: jsonb('config').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const team = pgTable('team', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug'),
  bio: text('bio'),
  logoUrl: text('logo_url'),
  timeZone: text('time_zone').notNull().default('UTC'),
  hideBranding: integer('hide_branding').notNull().default(0),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const teamMembership = pgTable('team_membership', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  teamId: text('team_id').notNull(),
  memberId: text('member_id').notNull(),
  role: text('role').notNull().default('member'),
  accepted: integer('accepted').notNull().default(0),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const eventType = pgTable('event_type', {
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
  locations: jsonb('locations'),
  bookingFields: jsonb('booking_fields'),
  /**
   * Per-event reminders + follow-up (#68). NULL = never configured (the read
   * falls back to the shipped defaults); `[]` = deliberately none. See
   * `reminders.ts` for the row shape and the copy-forward.
   */
  reminders: jsonb('reminders'),
  metadata: jsonb('metadata'),
  minimumBookingNotice: integer('minimum_booking_notice').notNull().default(120),
  /**
   * Booking window: invitees may book up to this many calendar days ahead
   * (today = day 0, in the schedule's zone; `bookingWindowEnd` in
   * @slate/engine). NULL = no limit, as before this existed. See migration 0035.
   */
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
   * See migration 0042.
   */
  allowConcurrentBookings: integer('allow_concurrent_bookings').notNull().default(0),
  seatsPerTimeSlot: integer('seats_per_time_slot'),
  /** Per-event calendar write destination override; NULL = fall back to the
   *  host's member-level `is_destination` calendar (calendar-refs.ts). */
  destinationCalendarId: text('destination_calendar_id'),
  /**
   * H2 (#108): intake question -> CRM contact property mappings, keyed by
   * provider. NULL = never configured, which is what every event type that
   * predates this reads as and delivers exactly as it did before.
   *
   * A COLUMN rather than a table (#64): it mirrors how `booking_fields`
   * already lives, needs no join on the booking hot path, and the editor
   * rewrites it wholesale anyway.
   */
  crmPropertyMappings: jsonb('crm_property_mappings'),
  /**
   * The calendar event's own title and description, as templates
   * (`Meeting Felipe - {{name}}`; `@slate/engine` template-calendar). Rendered
   * onto each booking when it is placed or moved. NULL = none: the title is the
   * event's name and the event has no description, as before these existed.
   */
  calendarTitleTemplate: text('calendar_title_template'),
  calendarDescriptionTemplate: text('calendar_description_template'),
  /**
   * Where the booking page sends the invitee after a booking, instead of
   * leaving them on the confirmation: an absolute https URL, checked by the API
   * (`isSuccessRedirectUrl`). NULL = none, the confirmation stays, as before
   * this existed. See migration 0034 (pg).
   */
  successRedirectUrl: text('success_redirect_url'),
  /**
   * Tracking and pixels on this event's booking page: `{ gtmId, metaPixelId,
   * posthogKey, posthogHost, hubspotTrackingId }`, each optional
   * (`eventTrackingSchema` in @slate/types). NULL = none, every event type
   * saved before this existed. See migration 0036.
   */
  tracking: jsonb('tracking'),
  /**
   * What the redirect after booking carries to the host's page: 'event' or
   * 'event_and_invitee' (`SUCCESS_REDIRECT_DATA_MODES` in @slate/types). NULL =
   * the address as typed. See migration 0037 (pg).
   */
  successRedirectData: text('success_redirect_data'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/**
 * Per-event conflict-calendar override: the set of `connected_calendar` rows
 * THIS event checks for conflicts. Empty for an event = fall back to the
 * host's member-level `check_conflicts` calendars (calendar-refs.ts).
 */
export const eventTypeConflictCalendar = pgTable('event_type_conflict_calendar', {
  eventTypeId: text('event_type_id').notNull(),
  connectedCalendarId: text('connected_calendar_id').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const eventTypeHost = pgTable('event_type_host', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  eventTypeId: text('event_type_id').notNull(),
  memberId: text('member_id').notNull(),
  isFixed: integer('is_fixed').notNull().default(0),
  priority: integer('priority'),
  weight: integer('weight'),
  scheduleId: text('schedule_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const booking = pgTable('booking', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  uid: text('uid').notNull().unique(),
  eventTypeId: text('event_type_id'),
  hostMemberId: text('host_member_id'),
  teamId: text('team_id'),
  title: text('title').notNull(),
  startMs: bigint('start_ms', { mode: 'number' }).notNull(),
  endMs: bigint('end_ms', { mode: 'number' }).notNull(),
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
  /**
   * The calendar event's body, rendered from the event type's description
   * template when the booking was placed (or last moved), like `title` is from
   * its title template. Every calendar write and both .ics files read it. NULL
   * = no description, which is every booking made without a template; '' = one
   * it had, cleared since (the next move clears it on the calendar too).
   */
  calendarDescription: text('calendar_description'),
  /**
   * 1 once the booking's one calendar event has more people on it than its
   * booker: someone took a seat, the booking was written with other
   * attendees, or guests were added. Its title and description then never
   * carry one invitee's data, even after the event type's seats are turned
   * off. NULL = the booker alone.
   */
  seated: integer('seated'),
  responses: jsonb('responses'),
  metadata: jsonb('metadata'),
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
  utm: jsonb('utm'),
  /**
   * The .ics SEQUENCE counter of the meeting this booking starts (the first of
   * its reschedule chain), bumped by `claimIcsSequence`. See migration 0038 (pg).
   */
  icsSequence: integer('ics_sequence').notNull().default(0),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const bookingAttendee = pgTable('booking_attendee', {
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
  /**
   * The attendee's chosen notification language (`en` | `es`), as `attendeeSchema`
   * has always accepted it. Persisted since H2 (#108), which maps it onto a CRM
   * contact property: the value arrived on every API booking and was dropped at
   * this layer, so a mapping onto it could never have delivered anything.
   * NULLABLE — every booking taken before this, and every caller that omits it.
   */
  language: text('language'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/** Post-create guests. Kept separate so case-insensitive dedupe has a safe unique key. */
export const bookingGuest = pgTable('booking_guest', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  email: text('email').notNull(),
  emailNormalized: text('email_normalized').notNull(),
  name: text('name'),
  timeZone: text('time_zone'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/** Assigned host set for multi-host bookings (collective / fixed_round_robin). */
export const bookingHost = pgTable('booking_host', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  memberId: text('member_id').notNull(),
  isFixed: integer('is_fixed').notNull().default(0),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const slotReservation = pgTable('slot_reservation', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  eventTypeId: text('event_type_id').notNull(),
  memberId: text('member_id').notNull(),
  slotStartMs: bigint('slot_start_ms', { mode: 'number' }).notNull(),
  slotEndMs: bigint('slot_end_ms', { mode: 'number' }).notNull(),
  // The handle a caller holds a slot by. Every read and delete of a hold keys on
  // it, so it is indexed by `slot_reservation_uid_idx` (migration
  // …_slot_reservation_uid_index). Not unique: nothing asserts uid uniqueness today.
  uid: text('uid').notNull(),
  releaseAtMs: bigint('release_at_ms', { mode: 'number' }).notNull(),
  isSeat: integer('is_seat').notNull().default(0),
  /** The overlap lane of the event this holds a time for (see `booking.overlap_lane`). */
  overlapLane: text('overlap_lane').notNull().default('host'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const connectedCalendar = pgTable('connected_calendar', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  memberId: text('member_id').notNull(),
  provider: text('provider').notNull(),
  externalId: text('external_id').notNull(),
  primaryEmail: text('primary_email'),
  /** The connected account's own profile photo, when the calendar backend
   *  reports one. A FALLBACK for the public page, never written onto the
   *  member — what a host uploads in the studio always wins. */
  avatarUrl: text('avatar_url'),
  isDestination: integer('is_destination').notNull().default(0),
  checkConflicts: integer('check_conflicts').notNull().default(1),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  /** Persisted health (last explicit probe): NULL last_check_at = never checked. */
  lastCheckAt: bigint('last_check_at', { mode: 'number' }),
  lastCheckOk: integer('last_check_ok'),
  lastCheckDetail: text('last_check_detail'),
});

/** Provider calendars discovered beneath a connected account/credential. */
export const providerCalendar = pgTable('provider_calendar', {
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
  lastSyncedAt: bigint('last_synced_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

/** Hashed, tenant/key/path-scoped mutation replay records (never stores plaintext keys). */
export const apiIdempotency = pgTable('api_idempotency', {
  id: text('id').primaryKey(),
  namespaceHash: text('namespace_hash').notNull().unique(),
  accountId: text('account_id').notNull(),
  apiKeyId: text('api_key_id').notNull(),
  method: text('method').notNull(),
  path: text('path').notNull(),
  requestHash: text('request_hash').notNull(),
  statusCode: integer('status_code'),
  responseBody: jsonb('response_body'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
});

export const apiKey = pgTable('api_key', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull().unique(),
  last4: text('last4').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  scopes: jsonb('scopes'),
  eventTypeIds: jsonb('event_type_ids'),
  lastUsedAtMs: bigint('last_used_at_ms', { mode: 'number' }),
  expiresAtMs: bigint('expires_at_ms', { mode: 'number' }),
  revokedAtMs: bigint('revoked_at_ms', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const webhook = pgTable('webhook', {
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
  eventTriggers: jsonb('event_triggers'),
  active: integer('active').notNull().default(1),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const bookingReference = pgTable('booking_reference', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull(),
  /** DH1: destination (connection ref) this event was written to; UNIQUE with booking_id. */
  destination: text('destination'),
  type: text('type').notNull(),
  externalEventId: text('external_event_id'),
  externalCalendarId: text('external_calendar_id'),
  meetingUrl: text('meeting_url'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/**
 * A repeating host event (ADR 0012): the rule, the attendees and the one
 * repeating event on the host's calendar. Its dated occurrences are `booking`
 * rows linked by `booking.recurring_event_id`. See migration 0041 (pg).
 */
export const hostEventSeries = pgTable('host_event_series', {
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
  attendees: jsonb('attendees'),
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
  materializedUntilMs: bigint('materialized_until_ms', { mode: 'number' }).notNull(),
  /** Dates left out because something else was there: [{ startMs, date, reason }]. */
  skipped: jsonb('skipped'),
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
  metadata: jsonb('metadata'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

/** B7/DM1: durable side-effect queue (calendar write-out + webhook delivery). */
export const outbox = pgTable('outbox', {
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
  nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }).notNull(),
  lastError: text('last_error'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  /** Epoch-ms until which a worker owns the row (0027); NULL = not claimed. */
  leaseUntil: bigint('lease_until', { mode: 'number' }),
  /** Which claim holds the lease; outcomes are written only by its holder. */
  leaseToken: text('lease_token'),
  /** Epoch-ms of the first failed attempt; the retry horizon counts from it. */
  firstFailedAt: bigint('first_failed_at', { mode: 'number' }),
  /** Rows of one kind sharing it go one at a time, in queue order (0027/0026). */
  orderKey: text('order_key'),
});

/**
 * Per-account notification controls (toggles + template overrides). Absent row
 * = shipped default (enabled, stock template); subject/body NULL = stock
 * template; reminder_lead_minutes = TEXT JSON array (reminder key only).
 */
export const notificationSetting = pgTable('notification_setting', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  emailKey: text('email_key').notNull(),
  enabled: integer('enabled').notNull().default(1),
  subject: text('subject'),
  body: text('body'),
  reminderLeadMinutes: text('reminder_lead_minutes'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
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
export const accountIntegration = pgTable('account_integration', {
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
  lastCheckAt: bigint('last_check_at', { mode: 'number' }),
  lastCheckOk: integer('last_check_ok'),
  lastCheckDetail: text('last_check_detail'),
  /** Structured provider error: `{ category, requiredGranularScopes }`. */
  lastErrorDetail: jsonb('last_error_detail'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

/**
 * One-off links (#69 / AB2, #110) — a GRANT over an event type, never a meeting.
 *
 * A host mints a token over an event type they ALREADY have, pastes it into one
 * message to one intended invitee, and it dies the moment a booking is made
 * against it. That is the whole of the concept, and it is why there is no
 * `length_minutes`, no `schedule_id` and no `title` here: an ad-hoc meeting that
 * exists only as a link is a second kind of bookable object, and it stays
 * deferred at #69. Everything this table holds describes the GRANT — which event
 * type, the token, who minted it, when, and what consumed it.
 *
 * Like the duplicate-booking guard it ships beside, this is **not a security
 * control**; the per-IP limiter in `apps/api/src/rate-limit.ts` is.
 *
 * `token` is stored IN CLEAR and is UNIQUE. Both halves are deliberate and
 * `docs/adr/0003-public-tokens-have-two-storage-policies.md` is where they were
 * decided — do not "fix" this to match `booking.manage_token_hash`. The unique
 * index is `one_off_link_token_uq`, in migration
 * `…_one_off_link.sql`: the schema files declare no indexes (there is no
 * drizzle-kit here — migrations are hand-written SQL applied by `migrate.ts`),
 * exactly as `slot_reservation.uid` and the `booking_no_overlap` EXCLUDE
 * constraint are already documented.
 *
 * Three nullable timestamps rather than a status column, so the row records
 * WHAT HAPPENED rather than a verdict someone has to keep in sync:
 * `consumed_at` + `consumed_booking_id` are written together when a booking
 * lands, and `revoked_at` when the host kills the link by hand. A later CANCEL
 * of that booking does NOT clear `consumed_at` — the link did its job the moment
 * it produced a booking, and the host mints another.
 */
export const oneOffLink = pgTable('one_off_link', {
  id: text('id').primaryKey(),
  /** Tenant scope (invariant 4). Every read and write passes it. */
  accountId: text('account_id').notNull(),
  /** The event type this grant opens. The grant's whole subject. */
  eventTypeId: text('event_type_id').notNull(),
  /** 256-bit base64url, IN CLEAR, globally unique — see ADR 0003 above. */
  token: text('token').notNull(),
  /** The member who minted it. Nullable: a member can be removed later. */
  createdByMemberId: text('created_by_member_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  /** Set when a booking was made against this link, `pending` included. */
  consumedAt: bigint('consumed_at', { mode: 'number' }),
  /** The booking that consumed it. Kept so the host's list can say which. */
  consumedBookingId: text('consumed_booking_id'),
  /** Set when the host revoked it by hand (ADR 0003: revocation must be real). */
  revokedAt: bigint('revoked_at', { mode: 'number' }),
});

/**
 * The embedded OAuth authorization server's storage (MCP connector, opt-in via
 * OAUTH_ENABLED). One row per artifact in the shape every oidc-provider adapter
 * uses, keyed by (kind, id): grants, refresh tokens, authorization codes,
 * dynamically registered clients, interactions and sessions, plus two kinds of
 * ours, `GrantMeta` (what Connected apps lists) and `ConsentTicket` (the
 * single-use proof of a consent decision). Bearer ids are stored as their
 * SHA-256. `payload` is JSON as TEXT on both dialects: it is never queried
 * inside. Indexes live in migration `…_oauth_record.sql`.
 */
export const oauthRecord = pgTable(
  'oauth_record',
  {
    kind: text('kind').notNull(),
    id: text('id').notNull(),
    payload: text('payload').notNull(),
    /** The connection an artifact belongs to; revoking it deletes on this. */
    grantId: text('grant_id'),
    uid: text('uid'),
    /** Tenant scope of `GrantMeta` rows (invariant 4); NULL on other kinds. */
    accountId: text('account_id'),
    expiresAt: bigint('expires_at', { mode: 'number' }),
    consumedAt: bigint('consumed_at', { mode: 'number' }),
  },
  (t) => [primaryKey({ columns: [t.kind, t.id] })],
);

export const pgSchema = {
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
