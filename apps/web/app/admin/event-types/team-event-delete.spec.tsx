/**
 * Team events can be deleted from the dashboard. Before this, only personal
 * event rows had Delete, and a team refuses deletion while it still owns
 * events, so a team with events could never be deleted. Owners and admins
 * (the API's own rule) get Delete on team event rows, both on the Events list
 * and on the team's page; members don't.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AnchorHTMLAttributes, ReactElement, ReactNode } from 'react';

const admin = vi.hoisted(() => ({
  listEventTypes: vi.fn(),
  me: vi.fn(),
  listTeams: vi.fn(),
  teamEventTypes: vi.fn(),
  teamMembers: vi.fn(),
}));
vi.mock('@/lib/admin-api', () => ({
  adminApi: admin,
  isAdminRole: (role: string) => role === 'owner' || role === 'admin',
}));
const locale = vi.hoisted(() => ({ current: 'en' as 'en' | 'es' }));
vi.mock('@/lib/locale', () => ({ getLocale: async () => locale.current }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); } }));
vi.mock('next/link', () => ({
  default: ({ children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { children: ReactNode }) => (
    <a {...rest}>{children}</a>
  ),
}));
vi.mock('./event-row-actions', () => ({ EventRowActions: () => null }));
vi.mock('@/app/admin/event-types/event-row-actions', () => ({ EventRowActions: () => null }));
vi.mock('../teams/team-members-panel', () => ({ TeamMembersPanel: () => null }));
vi.mock('./delete-button', () => ({
  DeleteButton: ({ id, messages }: { id: string; messages: { delete: string } }) => (
    <button data-testid="delete" data-id={id}>{messages.delete}</button>
  ),
}));
vi.mock('@/app/admin/event-types/delete-button', () => ({
  DeleteButton: ({ id, messages }: { id: string; messages: { delete: string } }) => (
    <button data-testid="delete" data-id={id}>{messages.delete}</button>
  ),
}));

import EventTypesPage from './page';
import TeamDetail from '../teams/[id]/page';

const team = { id: 't1', name: 'North office', slug: 'north-office' };
const teamEvent = {
  id: 'et-team',
  title: 'North visit',
  slug: 'north-visit',
  lengthMinutes: 30,
  hidden: false,
  requiresConfirmation: false,
  schedulingType: 'round_robin',
};
const personalEvent = { ...teamEvent, id: 'et-mine', title: 'My call', slug: 'my-call' };

const deleteIds = (html: string) => [...html.matchAll(/data-testid="delete" data-id="([^"]+)"/g)].map((m) => m[1]);

describe('deleting team events from the dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    locale.current = 'en';
    admin.listEventTypes.mockResolvedValue([personalEvent]);
    admin.listTeams.mockResolvedValue([team]);
    admin.teamEventTypes.mockResolvedValue([teamEvent]);
    admin.teamMembers.mockResolvedValue([]);
  });

  const events = async () => renderToStaticMarkup((await EventTypesPage()) as ReactElement);
  const teamPage = async () =>
    renderToStaticMarkup((await TeamDetail({ params: Promise.resolve({ id: 't1' }) })) as ReactElement);

  it('offers Delete on team event rows to owners and admins, on the Events list and the team page', async () => {
    for (const role of ['owner', 'admin']) {
      admin.me.mockResolvedValue({ role, accountCode: 'acme', handle: 'jane' });
      expect(deleteIds(await events())).toEqual(['et-mine', 'et-team']);
      expect(deleteIds(await teamPage())).toEqual(['et-team']);
    }
  });

  it('keeps it off team event rows for members, who can still delete their own events', async () => {
    admin.me.mockResolvedValue({ role: 'member', accountCode: 'acme', handle: 'jane' });
    expect(deleteIds(await events())).toEqual(['et-mine']);
    expect(deleteIds(await teamPage())).toEqual([]);
  });

  it('labels the button in the reader’s language', async () => {
    admin.me.mockResolvedValue({ role: 'owner', accountCode: 'acme', handle: 'jane' });
    locale.current = 'es';
    expect(await teamPage()).toContain('>Eliminar</button>');
  });
});
