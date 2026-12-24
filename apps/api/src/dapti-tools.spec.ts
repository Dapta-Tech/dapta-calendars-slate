/**
 * The internal tool door's port and manifest, without the app: the switch, the
 * key comparison, who is staff, and how every catalog tool is classed.
 */
import { describe, expect, it } from 'vitest';
import { serverEnvSchema } from '@slate/config/env';
import {
  DisabledDaptiToolGateway,
  NOT_WRITE_TOOLS,
  READS_RESPONSES_TOOLS,
  ServiceKeyDaptiToolGateway,
  buildDaptiManifest,
  daptiManifest,
  resolveDaptiToolGateway,
} from './dapti-tools';
import { TOOLS } from './mcp/tools';
import { isStaffEmail, upstreamWorkspaceIdOf } from './staff';

const KEY = 'k'.repeat(40);

describe('resolveDaptiToolGateway', () => {
  it('is off without a key, so a fork has no internal routes', () => {
    expect(resolveDaptiToolGateway({ DAPTI_SERVICE_KEY: undefined })).toBeInstanceOf(DisabledDaptiToolGateway);
    expect(resolveDaptiToolGateway({ DAPTI_SERVICE_KEY: '  ' })).toBeInstanceOf(DisabledDaptiToolGateway);
    expect(new DisabledDaptiToolGateway().authorize()).toBe(false);
  });

  it('accepts exactly the key', () => {
    const gateway = resolveDaptiToolGateway({ DAPTI_SERVICE_KEY: KEY });
    expect(gateway.enabled).toBe(true);
    expect(gateway.authorize(KEY)).toBe(true);
    for (const token of [undefined, '', 'k', `${KEY}k`, KEY.slice(1), KEY.toUpperCase()]) expect(gateway.authorize(token)).toBe(false);
  });

  it('counts the 32 characters without the spaces around the key', () => {
    const parse = (value: string) => serverEnvSchema.shape.DAPTI_SERVICE_KEY.safeParse(value);
    expect(parse(`${'k'.repeat(31)} `).success).toBe(false);
    expect(parse(` ${'k'.repeat(32)}\n`)).toMatchObject({ success: true, data: 'k'.repeat(32) });
    expect(parse('  ')).toMatchObject({ success: true, data: undefined });
  });

  it('refuses to be built without a key', () => {
    expect(() => new ServiceKeyDaptiToolGateway(' ')).toThrow();
  });
});

describe('isStaffEmail', () => {
  it('matches the operator domain exactly, with or without the leading @', () => {
    for (const domain of ['@operator.example', 'operator.example', ' @Operator.Example ']) {
      expect(isStaffEmail('ana@operator.example', domain)).toBe(true);
      expect(isStaffEmail('Ana@OPERATOR.example', domain)).toBe(true);
    }
  });

  it('is nobody when the domain is unset or the email is missing', () => {
    expect(isStaffEmail('ana@operator.example', undefined)).toBe(false);
    expect(isStaffEmail('ana@operator.example', '  ')).toBe(false);
    expect(isStaffEmail(undefined, '@operator.example')).toBe(false);
    expect(isStaffEmail('', '@operator.example')).toBe(false);
  });

  it('is never a suffix match, a second @ or a smuggled character', () => {
    for (const email of [
      'x@evil-operator.com',
      'x@sub.operator.example',
      'x@operator.example.evil.test',
      'evil@x.com@operator.example',
      '@operator.example',
      'a b@operator.example',
      'a@operator.example\n',
      'a@operator.example ',
    ])
      expect(isStaffEmail(email, '@operator.example'), email).toBe(false);
  });
});

describe('upstreamWorkspaceIdOf', () => {
  it('names only accounts the identity service owns', () => {
    expect(upstreamWorkspaceIdOf('3b2c1f4e-0000-4000-8000-000000000001')).toBe('3b2c1f4e-0000-4000-8000-000000000001');
    for (const id of [null, undefined, '', 'local:abc', 'dev:ana@example.test', 'legacy:7']) expect(upstreamWorkspaceIdOf(id)).toBeNull();
  });
});

/**
 * The class of every tool, by name. A new tool fails this spec until it is
 * placed here: WRITE (writes something persistent, every destructive tool
 * included), NOT_WRITE (reads no data of the account) or READ.
 */
const CLASSES: Record<string, 'WRITE' | 'NOT_WRITE' | 'READ'> = {
  find_available_slots: 'READ',
  find_team_slots: 'READ',
  hold_slot: 'WRITE',
  book_meeting: 'WRITE',
  book_team_meeting: 'WRITE',
  whoami: 'NOT_WRITE',
  list_my_accounts: 'NOT_WRITE',
  list_event_types: 'READ',
  get_booking_page_link: 'READ',
  get_event_type: 'READ',
  list_one_off_links: 'READ',
  list_schedules: 'READ',
  get_schedule: 'READ',
  list_calendar_connections: 'READ',
  get_brand_kit: 'READ',
  get_booking_page_settings: 'READ',
  list_teams: 'READ',
  list_team_members: 'READ',
  list_members: 'READ',
  list_notification_settings: 'READ',
  list_connection_calendars: 'READ',
  list_integrations: 'READ',
  list_crm_contact_properties: 'READ',
  list_bookings: 'READ',
  list_pending_bookings: 'READ',
  get_booking: 'READ',
  create_booking: 'WRITE',
  reschedule_booking: 'WRITE',
  confirm_booking: 'WRITE',
  decline_booking: 'WRITE',
  cancel_booking: 'WRITE',
  create_event: 'WRITE',
  check_attendee_availability: 'READ',
};

describe('the manifest', () => {
  const manifest = daptiManifest();

  it('lists exactly the tools of the catalog, in its order', () => {
    expect(manifest.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
  });

  it('classes every tool as the table says', () => {
    expect(Object.fromEntries(manifest.tools.map((t) => [t.name, t.dapti_class]))).toEqual(CLASSES);
  });

  it('classes every tool that writes, and every destructive one, as WRITE', () => {
    for (const def of TOOLS) {
      const t = manifest.tools.find((m) => m.name === def.name)!;
      if (def.write || def.annotations.destructiveHint) expect(t.dapti_class, def.name).toBe('WRITE');
      else expect(t.dapti_class, def.name).not.toBe('WRITE');
    }
  });

  it('marks the tools that can return text the public typed', () => {
    expect(manifest.tools.filter((t) => t.reads_responses).map((t) => t.name).sort()).toEqual([...READS_RESPONSES_TOOLS].sort());
    for (const name of [...READS_RESPONSES_TOOLS, ...NOT_WRITE_TOOLS]) expect(TOOLS.map((t) => t.name), name).toContain(name);
    // A tool that writes nothing and only echoes the caller's own input is not a reader of the public's text.
    for (const name of NOT_WRITE_TOOLS) expect(READS_RESPONSES_TOOLS.has(name), name).toBe(false);
  });

  it('gives every tool the workspace_id the scope pin sets, and never the public account_id', () => {
    for (const t of manifest.tools) {
      const properties = Object.keys((t.inputSchema['properties'] ?? {}) as object);
      expect(properties, t.name).toContain('workspace_id');
      expect(properties, t.name).not.toContain('account_id');
      expect(t.inputSchema['type'], t.name).toBe('object');
      expect(t.inputSchema, t.name).not.toHaveProperty('$schema');
    }
  });

  it('keeps each tool\'s own arguments and required list as the public MCP has them', () => {
    const book = manifest.tools.find((t) => t.name === 'cancel_booking')!;
    const def = TOOLS.find((t) => t.name === 'cancel_booking')!;
    expect(Object.keys(book.inputSchema['properties'] as object)).toEqual(expect.arrayContaining(Object.keys(def.input.shape)));
    expect(book.inputSchema['required']).toEqual(expect.arrayContaining(['booking_uid']));
  });

  it('carries the fields of the contract and nothing else', () => {
    expect(Object.keys(manifest).sort()).toEqual(['tools', 'version']);
    for (const t of manifest.tools)
      expect(Object.keys(t).sort(), t.name).toEqual(['annotations', 'dapti_class', 'description', 'inputSchema', 'name', 'reads_responses']);
  });

  it('has a stable version that changes with any tool', () => {
    expect(manifest.version).toMatch(/^[0-9a-f]{64}$/);
    expect(buildDaptiManifest().version).toBe(manifest.version);
    expect(buildDaptiManifest([...TOOLS].reverse()).version, 'order of the catalog does not matter').toBe(manifest.version);
    const changed = TOOLS.map((t, i) => (i === 0 ? { ...t, description: `${t.description} (changed)` } : t));
    expect(buildDaptiManifest(changed).version).not.toBe(manifest.version);
    const reclassed = TOOLS.map((t) => (t.name === 'get_booking' ? { ...t, write: true } : t));
    expect(buildDaptiManifest(reclassed).version).not.toBe(manifest.version);
  });
});
