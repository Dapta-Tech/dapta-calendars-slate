// @vitest-environment jsdom
/**
 * The editor's "Allow bookings at the same time as my other events" switch:
 * off by default, offered on personal events only, hydrated from the stored
 * value so an edit cannot switch it back off, and saved with the event.
 */
import { act, type AnchorHTMLAttributes, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMessages, type Locale } from '@slate/shared';
import type { EventType } from '@/lib/admin-api';

vi.mock('next/link', () => ({
  default: ({
    children,
    ...rest
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { children: ReactNode }) => (
    <a {...rest}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/components/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), toast: vi.fn() }),
}));
vi.mock('./actions', () => ({
  listOneOffLinksAction: vi.fn(async () => ({ ok: true, links: [] })),
  mintOneOffLinkAction: vi.fn(),
  revokeOneOffLinkAction: vi.fn(),
  saveEventTypeAction: vi.fn(),
  refreshCrmPropertiesAction: vi.fn(),
}));

import { saveEventTypeAction, type EventTypePayload } from './actions';
import { EventTypeForm } from './event-type-form';

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  vi.mocked(saveEventTypeAction).mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const event = (over: Partial<EventType> = {}): EventType => ({
  id: 'et-1',
  memberId: 'mem-1',
  teamId: null,
  slug: 'intro',
  title: 'Intro',
  description: null,
  lengthMinutes: 30,
  location: null,
  hidden: false,
  minimumBookingNotice: 120,
  beforeEventBuffer: 0,
  afterEventBuffer: 0,
  slotInterval: 30,
  schedulingType: null,
  requiresConfirmation: false,
  preventDuplicateBookings: false,
  allowConcurrentBookings: false,
  seatsPerTimeSlot: null,
  bookingFields: [],
  reminders: [],
  hostMemberIds: [],
  hosts: [],
  scheduleId: null,
  conflictCalendarIds: [],
  destinationCalendarId: null,
  crmPropertyMappings: null,
  ...over,
});

async function mount(initial: EventType, locale: Locale = 'en', team = false) {
  const msgs = getMessages(locale);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EventTypeForm
        initial={initial}
        messages={msgs.admin.eventTypes}
        locationLabels={msgs.location}
        scheduling={team ? msgs.scheduling : undefined}
        teamMembers={team ? [] : undefined}
        teamName={team ? 'Sales' : undefined}
        backHref="/admin/event-types"
        backLabel="Events"
        heading="Intro"
        locale={locale}
      />,
    ),
  );
  return container;
}


function toggle(el: HTMLElement, locale: Locale = 'en'): HTMLInputElement | undefined {
  const label = getMessages(locale).admin.eventTypes.concurrentBookings.label;
  const wrapper = [...el.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label));
  return wrapper?.querySelector('input') ?? undefined;
}

const saved = () => vi.mocked(saveEventTypeAction).mock.lastCall?.[0] as EventTypePayload | undefined;

async function save(el: HTMLElement) {
  await act(async () => el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
}

describe('Allow concurrent bookings, in the event type editor', () => {
  it('is off by default and saves false', async () => {
    const el = await mount(event());
    expect(toggle(el)!.checked).toBe(false);
    await save(el);
    expect(saved()?.allowConcurrentBookings).toBe(false);
  });

  it('opens on the stored value and saves a change', async () => {
    const el = await mount(event({ allowConcurrentBookings: true }));
    expect(toggle(el)!.checked).toBe(true);
    await save(el);
    expect(saved()?.allowConcurrentBookings).toBe(true);

    await act(async () => toggle(el)!.click());
    await save(el);
    expect(saved()?.allowConcurrentBookings).toBe(false);
  });

  it('is in Spanish on a Spanish editor', async () => {
    const el = await mount(event(), 'es');
    expect(toggle(el, 'es')).toBeDefined();
  });

  it('is not offered on a team event, and a team save never sends it', async () => {
    const el = await mount(event({ teamId: 'team-1', memberId: null, schedulingType: 'round_robin' }), 'en', true);
    expect(toggle(el)).toBeUndefined();
    await save(el);
    expect(saved()).not.toHaveProperty('allowConcurrentBookings');
  });
});
