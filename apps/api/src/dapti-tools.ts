/**
 * The internal tool door's PORT: may a server-to-server assistant list dCal's
 * MCP tools and run them as a person of an account?
 *
 * dCal ships an MCP server (`POST /mcp`) for any client a person connects. A
 * deployment can also host an assistant inside its own app that calls the same
 * tools server to server, with the workspace and the person already verified on
 * its side. Rather than copy the tools into that assistant, the API exposes them
 * on two internal routes (`dapti-tools.controller.ts`) that run the SAME
 * `McpGateway.execute` the MCP endpoint runs: same handlers, roles, scopes,
 * write limiter, timeout and audit line.
 *
 * Open-core split (public port, private adapter), like `entitlements.provider.ts`:
 *   - OSS default: `DisabledDaptiToolGateway`. With `DAPTI_SERVICE_KEY` unset
 *     (every fork) the routes answer 404 exactly as a route that does not exist.
 *   - Cloud: `ServiceKeyDaptiToolGateway`, which accepts a request only when its
 *     `x-dapta-service-token` header equals the key (constant time).
 *
 * Never expose these routes on a public host: the key is the only credential
 * (docs/adr/0013).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import * as z from 'zod4';
import type { ServerEnv } from '@slate/config/env';
import { TOOLS, type ToolDef } from './mcp/tools';

/** The header the caller sends the service key in. */
export const DAPTI_SERVICE_TOKEN_HEADER = 'x-dapta-service-token';

export interface DaptiToolGateway {
  /** False on every fork: the routes then do not exist (404). */
  readonly enabled: boolean;
  /** True when `token` is the service key. Constant time; false when disabled. */
  authorize(token: string | undefined): boolean;
}

/** OSS default: no key, no routes. */
export class DisabledDaptiToolGateway implements DaptiToolGateway {
  readonly enabled = false;
  authorize(): boolean {
    return false;
  }
}

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/** The routes are on, behind the shared service key. */
export class ServiceKeyDaptiToolGateway implements DaptiToolGateway {
  readonly enabled = true;
  /** Only the digest is kept, so both sides of the comparison have one fixed length. */
  private readonly keyDigest: Buffer;

  constructor(serviceKey: string) {
    if (!serviceKey.trim()) throw new Error('ServiceKeyDaptiToolGateway needs a non-empty key');
    this.keyDigest = digest(serviceKey.trim());
  }

  authorize(token: string | undefined): boolean {
    if (typeof token !== 'string' || token.length === 0) return false;
    return timingSafeEqual(digest(token.trim()), this.keyDigest);
  }
}

/** Env-driven selection: disabled unless `DAPTI_SERVICE_KEY` is set. */
export function resolveDaptiToolGateway(env: Pick<ServerEnv, 'DAPTI_SERVICE_KEY'>): DaptiToolGateway {
  const key = env.DAPTI_SERVICE_KEY?.trim();
  return key ? new ServiceKeyDaptiToolGateway(key) : new DisabledDaptiToolGateway();
}

// --- The manifest ----------------------------------------------------------------

/**
 * How the assistant's scope pin treats a tool: `WRITE` changes something
 * persistent, `READ` reads the account's data, `NOT_WRITE` neither writes nor
 * reads the account's data (who the caller is, which accounts they reach).
 */
export type DaptiClass = 'WRITE' | 'NOT_WRITE' | 'READ';

/** The read-only tools that read no data of the account: the caller's own identity and account list. */
export const NOT_WRITE_TOOLS: ReadonlySet<string> = new Set(['list_my_accounts', 'whoami']);

/**
 * The tools whose result can carry text a member of the public typed (an
 * invitee's name, notes, answers, guests, cancellation reasons, the domain of
 * their email, or the title of a booking a conflict names, which "may name the
 * invitee"). The assistant skips its memory extraction for a turn that called
 * any of them. A tool that only echoes what the CALLER sent (an attendee list
 * of `create_event`) or what the host wrote (event type titles) is not here.
 *
 *   - `get_booking`: the whole `invitee_supplied` block.
 *   - `list_bookings`, `list_pending_bookings`: `invitee_email_domain`.
 *   - `reschedule_booking`, `create_event`: a refusal names the booking in the way, whose title may name its invitee.
 */
export const READS_RESPONSES_TOOLS: ReadonlySet<string> = new Set([
  'create_event',
  'get_booking',
  'list_bookings',
  'list_pending_bookings',
  'reschedule_booking',
]);

/** One tool as the manifest lists it. */
export interface DaptiManifestTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolDef['annotations'] & { title: string };
  dapti_class: DaptiClass;
  reads_responses: boolean;
}

export interface DaptiManifest {
  /** SHA-256 (hex) of the tool list sorted by name: changes whenever any tool does. */
  version: string;
  tools: DaptiManifestTool[];
}

/** `WRITE` for anything that writes (every destructive tool among them), then `NOT_WRITE` or `READ`. */
export function daptiClassOf(tool: Pick<ToolDef, 'name' | 'write' | 'annotations'>): DaptiClass {
  if (tool.write || !tool.annotations.readOnlyHint) return 'WRITE';
  return NOT_WRITE_TOOLS.has(tool.name) ? 'NOT_WRITE' : 'READ';
}

/** The argument the scope pin stamps on every call. The routes ignore its value. */
const PINNED_WORKSPACE_ARG = {
  type: 'string',
  description: 'The workspace this call acts in. Set by the server; any value is ignored.',
} as const;

/**
 * The tool's input schema as a JSON Schema, in the shape the public MCP lists
 * it, with one change: the public `account_id` (the account choice of a sign-in
 * that reaches several) is replaced by `workspace_id`, which the assistant's
 * scope pin stamps on every tool. The door acts in exactly one account, the
 * pinned one, so the model never chooses it; the call route drops both names
 * from the arguments whatever they say (docs/adr/0013).
 */
export function inputSchemaOf(def: ToolDef): Record<string, unknown> {
  // `account_id` is added by the MCP gateway on top of `def.input`, so it is not in this schema to begin with.
  const schema = z.toJSONSchema(def.input, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete schema['$schema'];
  const properties = (schema['properties'] ?? {}) as Record<string, unknown>;
  return { ...schema, properties: { ...properties, workspace_id: PINNED_WORKSPACE_ARG } };
}

/** The manifest for `tools` (the whole catalog by default). */
export function buildDaptiManifest(tools: readonly ToolDef[] = TOOLS): DaptiManifest {
  const listed: DaptiManifestTool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: inputSchemaOf(t),
    annotations: { title: t.title, ...t.annotations },
    dapti_class: daptiClassOf(t),
    reads_responses: READS_RESPONSES_TOOLS.has(t.name),
  }));
  const sorted = [...listed].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const version = createHash('sha256').update(JSON.stringify(sorted), 'utf8').digest('hex');
  return { version, tools: listed };
}

let cached: DaptiManifest | null = null;

/** The catalog's manifest, built once per process (the catalog never changes at runtime). */
export function daptiManifest(): DaptiManifest {
  cached ??= buildDaptiManifest();
  return cached;
}
