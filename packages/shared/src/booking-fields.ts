/**
 * Booking-fields catalog + validators (ported from the OLD FE
 * `utils/booking-fields.ts`). Pure, framework-agnostic: used by the intake
 * config UI (available field types) and by the public booking form to validate
 * answers client-side (the server re-validates required-ness independently).
 */

export type BookingFieldType = 'text' | 'textarea' | 'email' | 'phone' | 'number' | 'select' | 'checkbox' | 'guests';

export interface BookingFieldDef {
  type: BookingFieldType;
  /** Human label shown in the intake-config picker. */
  label: string;
  /** Whether this type carries a fixed-options list (select). */
  hasOptions?: boolean;
}

/**
 * Names the booking page always asks by itself (fixed attendee fields). A
 * custom intake question reusing one of these would ask the attendee twice:
 * the editor refuses to save them and public/admin renders filter legacy ones
 * out (QA3 fix 3).
 */
export const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(['name', 'email', 'notes']);

export const isReservedFieldName = (name: string): boolean =>
  RESERVED_FIELD_NAMES.has(name.trim().toLowerCase());

/** The field types an organizer can add to an event's intake form. */
export const BOOKING_FIELD_CATALOG: BookingFieldDef[] = [
  { type: 'text', label: 'Short text' },
  { type: 'textarea', label: 'Long text' },
  { type: 'email', label: 'Email' },
  { type: 'phone', label: 'Phone' },
  { type: 'number', label: 'Number' },
  { type: 'select', label: 'Dropdown', hasOptions: true },
  { type: 'checkbox', label: 'Checkbox' },
  { type: 'guests', label: 'Additional guests (emails)' },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Permissive international phone: optional +, digits/spaces/dashes/parens, 7–20 digits.
const PHONE_RE = /^\+?[0-9()\s-]{7,20}$/;

// Shared runtime targets ES without Node or DOM type dependencies.
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return Infinity;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** One bare mailbox for a booking or calendar invitation. Keep tags and case intact.
 *  Some API contracts also apply their own stricter email syntax. */
export function isBookingEmail(value: unknown): boolean {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return false;
  const address = value.trim();
  if (address.length > 1024 || /[\s\p{Cc}\p{Cf}]/u.test(address)) return false;
  const [local, domain, extra] = address.split('@');
  if (!local || !domain || extra !== undefined || utf8Length(local) > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (/[(),:;<>"[\]\\]/.test(local)) return false;
  if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(domain)) return false;
  // WHATWG host parsing performs IDNA conversion in Node and the browser.
  // Limit the input to domain characters first. No URL is ever fetched.
  let ascii = domain;
  if (/[^\p{ASCII}]|(?:^|\.)xn--/iu.test(domain)) {
    try {
      const { URL } = globalThis as typeof globalThis & { URL: new (url: string) => { hostname: string } };
      ascii = new URL(`https://${domain}`).hostname;
    } catch {
      return false;
    }
  }
  if (utf8Length(local) + 1 + ascii.length > 254) return false;
  const labels = ascii.split('.');
  if (labels.length < 2 || /^\d+$/.test(labels.at(-1)!)) return false;
  return labels.every(
    (label) => /^[a-z0-9][a-z0-9-]{0,62}$/i.test(label) && !label.endsWith('-'),
  );
}

/** Validate a phone value → null if OK, else an error message. Empty is OK (required-ness is separate). */
export function phoneValidator(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  return PHONE_RE.test(v) ? null : 'Enter a valid phone number.';
}

/** Parse a guests field (comma/newline/semicolon-separated) into unique, trimmed emails. */
export function parseGuests(value: string): string[] {
  const seen = new Set<string>();
  for (const raw of value.split(/[,;\n]+/)) {
    const e = raw.trim().toLowerCase();
    if (e) seen.add(e);
  }
  return [...seen];
}

/** Validate a guests field → null if every entry is a valid email. Empty is OK. */
export function guestsValidator(value: string): string | null {
  const guests = parseGuests(value);
  if (guests.length === 0) return null;
  const bad = guests.find((email) => !isBookingEmail(email));
  return bad ? `Not a valid email: ${bad}` : null;
}

/** Dispatch a field value to its type validator (only phone/guests have extra rules). */
export function validateBookingFieldValue(type: string, value: string): string | null {
  if (type === 'phone') return phoneValidator(value);
  if (type === 'guests') return guestsValidator(value);
  if (type === 'email') return value.trim() && !EMAIL_RE.test(value.trim()) ? 'Enter a valid email.' : null;
  return null;
}
