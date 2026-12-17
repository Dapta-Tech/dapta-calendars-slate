import { createHash, randomUUID } from 'node:crypto';
import { Body, Controller, Get, Header, HttpCode, HttpException, Inject, Param, Post, Req } from '@nestjs/common';
import * as z from 'zod4';
import { z as zv3 } from 'zod';
import type { ServerEnv } from '@slate/config/env';
import { sql, type Db } from '@slate/db';
import { header, type ReqLike } from './auth.provider';
import { DAPTI_SERVICE_TOKEN_HEADER, daptiManifest, type DaptiManifest, type DaptiToolGateway } from './dapti-tools';
import { McpGateway } from './mcp/mcp.gateway';
import { ToolFailure, loginPrincipal, type McpCall } from './mcp/support';
import { TOOLS } from './mcp/tools';
import type { ExternalLogin, LoginAccount } from './oauth/external.service';
import { isAdmin } from './permissions';
import { annotateRequestAccount } from './request-log';
import { isStaffEmail, upstreamWorkspaceIdOf } from './staff';
import { DAPTI_TOOL_GATEWAY, DB, ENV } from './tokens';

/** The routes' own errors, in one shape: `{ error: { code, message } }`. */
function refuse(status: 400 | 401 | 403 | 404, code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, status);
}

const unauthorized = () => refuse(401, 'UNAUTHORIZED', 'Missing or invalid service token.');
const notFound = () => refuse(404, 'NOT_FOUND', 'Unknown workspace or tool.');
const notAMember = () => refuse(403, 'NOT_A_MEMBER', 'The user is not an active owner or admin of this workspace.');
const badRequest = () => refuse(400, 'BAD_REQUEST', 'Body failed validation.');

const scopeId = zv3.string().trim().min(1).max(128);

/** `POST /internal/dapti/tools/:name`. Unknown keys are dropped. */
const callBodySchema = zv3.object({
  /** The tool's arguments. Any `workspace_id` or `account_id` in them is ignored. */
  args: zv3.record(zv3.unknown()).optional(),
  /**
   * Who the call acts as, already verified by the caller: never taken from
   * `args`. `iam_user_email` is the email of the caller's verified identity
   * token, the only thing staff is judged on (`isStaffEmail`); any other key,
   * a boolean staff flag included, is dropped.
   */
  scope: zv3.object({ iam_user_id: scopeId, iam_workspace_id: scopeId, iam_user_email: zv3.string().trim().max(320).optional() }),
  /** The caller's trace id, reused as the audit line's request id when it is a short safe token. */
  trace_id: zv3.string().max(256).nullable().optional(),
});

/** Ids are stored lowercase UUIDs; an upper-case copy names the same workspace. */
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A trace id the audit line can carry as is. Same characters as the MCP endpoint's
 * `x-request-id` rule (request-log.ts), but 8–64 long: anything else gets a fresh UUID.
 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;

/**
 * The only spelling of these routes this service answers: lowercase, as the
 * in-cluster caller sends them. Express matches routes ignoring case, so
 * without this `/INTERNAL/dapti/tools` would reach the handler while an edge
 * rule that hides `/internal` (case-sensitive) lets it through.
 */
const IN_CLUSTER_PATH = /^\/internal\/dapti\/tools(?:\/[^/]+)?\/?$/;

/**
 * Set by an AWS load balancer on every request it forwards. A call through the
 * cluster's own Service never carries it, so its presence means the request
 * came from outside, whatever the ingress rules say.
 */
const LOAD_BALANCER_TRACE_HEADER = 'x-amzn-trace-id';

/** The synthetic sign-in a door call runs as, short lived: the call is verified by the caller, not by a token. */
const DOOR_TOKEN_TTL_MS = 60_000;

const TOOL_BY_NAME = new Map(TOOLS.map((def) => [def.name, def]));

type InternalReq = ReqLike & { method?: string; url?: string; originalUrl?: string };

/** The answer of a route that does not exist, word for word as Nest gives it. */
function noSuchRoute(req: { method?: string; url?: string }): HttpException {
  const path = (req.url ?? '').split('?')[0];
  return new HttpException({ message: `Cannot ${req.method ?? 'GET'} ${path}`, error: 'Not Found', statusCode: 404 }, 404);
}

const shortHash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * `/internal/dapti/*`: the MCP tools for an in-app assistant that calls them
 * server to server (see `dapti-tools.ts` for the port, and docs/adr/0013).
 *
 *   - `GET  /internal/dapti/tools`: the manifest (every tool of the catalog,
 *     its input schema, annotations and how the assistant classes it).
 *   - `POST /internal/dapti/tools/:name`: run one tool as the person
 *     (`scope.iam_user_id`) in the account (`scope.iam_workspace_id`, the
 *     account's `external_id`), and answer the tool result unchanged.
 *
 * With the gateway off (no `DAPTI_SERVICE_KEY`) both answer the 404 of a route
 * that does not exist, before reading anything else. So does a request from
 * outside the cluster: a path not spelled exactly in lowercase, or one carrying
 * `x-amzn-trace-id` (a load balancer forwarded it). On, the service key is
 * checked first (401), then the tool (404), the body (400), the workspace (404)
 * and who the person is there (403):
 *
 *   1. An ACTIVE owner or admin of their own in the account (the rule of an
 *      external sign-in on `/mcp`) acts as that member.
 *   2. A membership of their own that is not active (disabled, an invitation)
 *      is never replaced: 403.
 *   3. Otherwise staff (`scope.iam_user_email` on `OPERATOR_EMAIL_DOMAIN`,
 *      judged on every call, never a flag) act as the account's owner under a
 *      staff identity of their own, only on an account the identity service
 *      owns (else 404). No row is written.
 *   4. Anyone else: 403 `NOT_A_MEMBER`.
 *
 * The call runs through the MCP endpoint's own `McpGateway.execute`, as an
 * external sign-in that reaches exactly this one account: so it takes the same
 * scopes, role checks (re-read on every call), per-member write bucket, 20 s
 * timeout, idempotency and audit line, marked `channel: "dapti"`.
 */
@Controller('internal/dapti')
export class DaptiToolsController {
  constructor(
    @Inject(DAPTI_TOOL_GATEWAY) private readonly gateway: DaptiToolGateway,
    @Inject(DB) private readonly db: Db,
    @Inject(McpGateway) private readonly mcp: McpGateway,
    @Inject(ENV) private readonly env: ServerEnv,
  ) {}

  /** Where a staff entry is logged (`dapti.staff_access`, one JSON line each). A field so specs can read it. */
  staffLogSink: (line: string) => void = (line) => process.stdout.write(`${line}\n`);

  @Get('tools')
  @Header('Cache-Control', 'no-store')
  manifest(@Req() req: InternalReq): DaptiManifest {
    this.admit(req);
    return daptiManifest();
  }

  @Post('tools/:name')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async call(@Req() req: InternalReq, @Param('name') name: string, @Body() body: unknown) {
    this.admit(req);
    const def = TOOL_BY_NAME.get(name);
    if (!def) throw notFound();
    const parsed = callBodySchema.safeParse(body);
    if (!parsed.success) throw badRequest();
    const { scope: sent, trace_id: traceId } = parsed.data;
    // One spelling of the person for the whole call (lookup, sign-in subject, hold and idempotency namespaces, staff identity, audit):
    // ids are stored lowercase, so an upper-case copy of a UUID-shaped `sub` names the same person.
    const scope = { ...sent, iam_user_id: UUID_SHAPED.test(sent.iam_user_id) ? sent.iam_user_id.toLowerCase() : sent.iam_user_id };

    const requestId = traceId && SAFE_REQUEST_ID.test(traceId) ? traceId : randomUUID();
    const { account, principalOf, staff } = await this.resolve(scope.iam_user_id, scope.iam_workspace_id, scope.iam_user_email);
    annotateRequestAccount(req, account.accountId);

    // The account is the pinned one. A `workspace_id` or `account_id` in the
    // arguments is dropped before the tool sees it, whatever it names.
    const { workspace_id: _workspace, account_id: _account, ...rest } = parsed.data.args ?? {};
    const input = z.safeParse(def.input, rest);
    if (!input.success) {
      // Where and why, never the value: the model corrects itself, the log keeps no argument.
      const issues = input.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`);
      const failure = new ToolFailure('VALIDATION_FAILED', 'The arguments do not match the tool\'s input schema.', issues.join('; '));
      return { isError: true, content: [{ type: 'text' as const, text: failure.render() }] };
    }

    const token: ExternalLogin = {
      subject: staff ? `staff:${scope.iam_user_id}` : scope.iam_user_id,
      expiresAtMs: Date.now() + DOOR_TOKEN_TTL_MS,
      clientId: 'dapti',
    };
    const call: McpCall = {
      requestId,
      protocolVersion: 'internal',
      ip: 'internal',
      principal: principalOf(token),
      login: { token, accounts: [account] },
      client: { name: 'dapti' },
      channel: 'dapti',
      pinnedAccountId: account.accountId,
      ...(staff ? { staff: true } : {}),
    };
    if (staff) this.logStaffEntry(requestId, account.accountId, scope.iam_user_id, def.name);
    return this.mcp.execute(def, input.data, call);
  }

  /**
   * 404 with the gateway off, and 404 for a request that did not come from
   * inside the cluster (any path not spelled exactly in lowercase, or a
   * request a load balancer forwarded), before the key is read: these routes
   * must not exist from outside, whatever the ingress does. Then 401 without
   * the right key.
   */
  private admit(req: InternalReq): void {
    if (!this.gateway.enabled) throw noSuchRoute(req);
    const rawPath = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
    if (!IN_CLUSTER_PATH.test(rawPath)) throw noSuchRoute(req);
    if (header(req, LOAD_BALANCER_TRACE_HEADER) !== undefined) throw noSuchRoute(req);
    if (!this.gateway.authorize(header(req, DAPTI_SERVICE_TOKEN_HEADER))) throw unauthorized();
  }

  /**
   * The account the workspace id names and the member the call acts as. Built
   * from this database on every call: the account by `external_id` (never a
   * local-only account), the person by their id in it (`member.external_id`,
   * the identity service's `sub`). This route never creates an account or a
   * member.
   */
  private async resolve(
    iamUserId: string,
    iamWorkspaceId: string,
    iamUserEmail: string | undefined,
  ): Promise<{ account: LoginAccount; principalOf: (token: ExternalLogin) => NonNullable<McpCall['principal']>; staff: boolean }> {
    const workspaceId = UUID_SHAPED.test(iamWorkspaceId) ? iamWorkspaceId.toLowerCase() : iamWorkspaceId;
    const userId = iamUserId;
    if (!upstreamWorkspaceIdOf(workspaceId)) throw notFound();
    const row = await this.db.get<{ id: string; name: string }>(sql`SELECT id, name FROM account WHERE external_id = ${workspaceId} LIMIT 1`);
    if (!row) throw notFound();

    const own = await this.db.get<{ id: string; role: string; status: string }>(
      sql`SELECT id, role, status FROM member WHERE account_id = ${row.id} AND external_id = ${userId} ORDER BY created_at ASC, id ASC LIMIT 1`,
    );
    if (own && own.status !== 'active') throw notAMember();
    if (own && isAdmin(own.role as never)) {
      const account: LoginAccount = { accountId: row.id, accountName: row.name, memberId: own.id };
      return { account, principalOf: (token) => loginPrincipal(account, token), staff: false };
    }

    // No owner or admin membership of their own: staff enter, anyone else is refused.
    if (!isStaffEmail(iamUserEmail, this.env.OPERATOR_EMAIL_DOMAIN)) throw notAMember();
    // A dashboard invitation (or a disabled row never bound to the identity) has no `external_id`, so the id lookup
    // above misses it. The verified email finds it: a membership of their own that is not active is never replaced.
    const unbound = await this.db.get<{ id: string }>(
      sql`SELECT id FROM member WHERE account_id = ${row.id} AND status <> 'active' AND lower(email) = ${iamUserEmail!.trim().toLowerCase()} LIMIT 1`,
    );
    if (unbound) throw notAMember();
    const owner = await this.db.get<{ id: string }>(
      sql`SELECT id FROM member WHERE account_id = ${row.id} AND role = 'owner' AND status = 'active' ORDER BY created_at ASC, id ASC LIMIT 1`,
    );
    if (!owner) throw notFound();
    const account: LoginAccount = { accountId: row.id, accountName: row.name, memberId: owner.id };
    const who = shortHash(iamUserId);
    return {
      account,
      // The owner's member, under an identity of its own: its rate-limit and idempotency
      // namespaces are never the owner's, and every audit line says who it was.
      principalOf: (token) => ({ ...loginPrincipal(account, token), keyId: `dapti-staff:${who.slice(0, 32)}`, prefix: `dapti:${who.slice(0, 8)}` }),
      staff: true,
    };
  }

  private logStaffEntry(requestId: string, accountId: string, iamUserId: string, tool: string): void {
    try {
      this.staffLogSink(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'info',
          msg: 'dapti.staff_access',
          channel: 'dapti',
          requestId,
          accountId,
          staff: `dapti:${shortHash(iamUserId).slice(0, 8)}`,
          tool,
        }),
      );
    } catch {
      /* logging must never break a call */
    }
  }
}
