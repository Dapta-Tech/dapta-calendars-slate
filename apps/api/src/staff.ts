/**
 * Who the deployment's STAFF are: people whose verified email is on the
 * operator's domain (`OPERATOR_EMAIL_DOMAIN`, the same setting that provisions
 * an operator as `admin` when they land in a customer's account). A pure
 * function, so every surface that asks applies the same rule. On the internal
 * tool door the email is the one the in-cluster caller signed into the call's
 * scope, judged on every call, never a flag (docs/adr/0013).
 */

/**
 * One local part, one `@`, one domain, no whitespace or control character
 * anywhere, and the domain EXACTLY the configured one (never a suffix, so
 * `evil@x.operator.example` and `evil@notoperator.example` are not staff of
 * `operator.example`). Unset or blank configuration: nobody is staff.
 */
export function isStaffEmail(email: string | null | undefined, operatorDomain: string | null | undefined): boolean {
  const configured = operatorDomain?.trim().toLowerCase().replace(/^@/, '');
  if (!configured || !email) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(email)) return false;
  const parts = email.toLowerCase().split('@');
  if (parts.length !== 2 || !parts[0]) return false;
  return parts[1] === configured;
}

/**
 * The identity service's workspace id behind a local account's `external_id`,
 * or null for an account it does not own (none, or a local-only
 * `local:`/`dev:`/`legacy:` id). Only such an account can be named by the door.
 */
export function upstreamWorkspaceIdOf(externalId: string | null | undefined): string | null {
  if (!externalId || externalId.startsWith('local:') || externalId.startsWith('dev:') || externalId.startsWith('legacy:')) return null;
  return externalId;
}
