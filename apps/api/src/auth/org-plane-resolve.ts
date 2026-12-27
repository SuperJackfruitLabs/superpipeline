/**
 * Plane-mode resolution: the three siblings of `resolveHubUser` / `resolveHubAgent` /
 * `resolveHubService`, with the same refusals, keyed by `org` instead of `tenant`.
 */
import type { Env } from '../env';
import type { UserPrincipal, AgentPrincipal, ServicePrincipal, McpAuth } from './principal';
import { findAgentByExternal, findTenantByExternal, findUserByExternal } from '../db/catalog';
import { entitles, orgPlaneMode, verifyOrgPlaneVerdict, ORG_PLANE_SOURCE, type OrgPlaneClaims, type OrgPlaneConfig, type OrgPlaneVerdict } from './org-plane';
import { ensureOrgTenant, provisionOrgHuman } from './org-tenancy';
import { effectiveCapabilities } from '../db/implications';
import { logWarn } from '../log';
import { serviceExpiry } from './service-expiry';
import { readSessionToken, verifySession } from './session';

export function bearerOf(request: Request): string | null {
  const m = (request.headers.get('Authorization') ?? '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** One verify per (request, audience): the entitlement gate and the resolver share it. */
const memo = new WeakMap<Request, Map<string, Promise<OrgPlaneVerdict | null>>>();

/** The verdict on this request's bearer for `audience`, or null when it carries no plane token at all. */
export function planeVerdictFor(request: Request, cfg: OrgPlaneConfig, audience: string): Promise<OrgPlaneVerdict | null> {
  const token = bearerOf(request);
  // `spa_` is superpipeline's own credential and never a JWT; a value without two dots is not one either.
  if (!token || token.startsWith('spa_') || token.split('.').length !== 3) return Promise.resolve(null);
  let byAud = memo.get(request);
  if (!byAud) memo.set(request, (byAud = new Map()));
  let p = byAud.get(audience);
  if (!p) byAud.set(audience, (p = verifyOrgPlaneVerdict(token, cfg, audience)));
  return p;
}

export async function planeClaimsFor(request: Request, cfg: OrgPlaneConfig, audience: string): Promise<OrgPlaneClaims | null> {
  const verdict = await planeVerdictFor(request, cfg, audience);
  return verdict?.ok ? verdict.claims : null;
}

/**
 * An agent's or service's grant scopes, from its token's `scope` (contract §2: read grant scopes
 * only from agent/service tokens). Absent means NO scopes — `[]`, never `null`, which
 * `scopePermits` would read as an unscoped credential and permit everything.
 */
export function grantScopes(claims: Pick<OrgPlaneClaims, 'scope'>): string[] {
  return typeof claims.scope === 'string' ? claims.scope.split(' ').filter((s) => s !== '') : [];
}

export function productNotEnabled(org: string): Response {
  return Response.json({ error: 'product_not_enabled', org }, { status: 403 });
}

/**
 * The plane's signing keys could not be fetched, so the token was not checked: a 503 the client
 * retries, never the 401 that tells it the token is bad. Nothing has run when this is answered,
 * so a retry of any method is safe.
 */
export function tokenCheckUnavailable(retryAfterS = 5): Response {
  return Response.json(
    { error: 'token_check_unavailable', message: 'the organization plane\'s signing keys could not be fetched; retry shortly' },
    { status: 503, headers: { 'Retry-After': String(retryAfterS) } },
  );
}

/**
 * The refusals made before any route runs. Null when neither applies:
 *   - contract §2: a verified token whose `ent` lacks superpipeline is a 403 naming the org;
 *   - a token that could not be checked because the key set is unreachable is a 503 with
 *     Retry-After, so that every route below answers it the same way instead of each turning a
 *     null principal into a 401.
 */
export async function entitlementRefusal(request: Request, env: Env): Promise<Response | null> {
  const mode = orgPlaneMode(env);
  if (mode.kind !== 'on') return null;
  const path = new URL(request.url).pathname;
  const audience = path === '/mcp' ? mode.cfg.mcpAudience : mode.cfg.audience;
  const verdict = await planeVerdictFor(request, mode.cfg, audience);
  if (!verdict) return null;
  const refusal = !verdict.ok
    ? verdict.reason === 'jwks_unavailable' ? tokenCheckUnavailable(verdict.retryAfterS) : null
    : entitles(verdict.claims) ? null : productNotEnabled(verdict.claims.org);
  // A person signed in with a session cookie is who this request is: the web sends the app's
  // plane token beside the cookie only to carry an Accounts role (`withSessionPlaneRole`). A bearer
  // that cannot be checked, or is not entitled, then adds no role, and refusing the whole request
  // on it would let a key-set outage block a Deny or a stage rename. Without a cookie that
  // verifies, the bearer is the credential and both refusals stand.
  if (refusal && (await hasVerifiedSession(request, env))) return null;
  return refusal;
}

async function hasVerifiedSession(request: Request, env: Env): Promise<boolean> {
  const token = readSessionToken(request);
  return !!token && !!env.SESSION_SECRET && (await verifySession(token, env.SESSION_SECRET)) !== null;
}

export async function resolvePlaneUser(request: Request, env: Env, cfg: OrgPlaneConfig): Promise<UserPrincipal | null> {
  const claims = await planeClaimsFor(request, cfg, cfg.audience);
  if (!claims || !entitles(claims) || claims.principalKind !== 'human') return null;
  const tenantId = await ensureOrgTenant(env.DB, claims.org);
  const human = await provisionOrgHuman(env.DB, tenantId, claims);
  if (!human) {
    // Logged without claims: the useful fact is that a verified person could not be placed.
    logWarn('org-plane: a verified human could not be provisioned (unverified address, or an address held by a still-hub-mapped account)');
    return null;
  }
  // A token minted on a person's behalf (`act`) is the bridge speaking for them; the app's own is the web.
  return { userId: human.userId, tenantId, role: human.role, orgRole: orgRoleOf(claims), mayDispatch: claims.mayDispatch, via: claims.act?.sub ? 'matrix' : 'web' };
}

/**
 * A session-cookie person, with the Accounts workspace role from the app's own plane token when the
 * request carries one that names them. Only the role: the dispatch grant a card records is left as
 * the cookie path has always recorded it.
 *
 * The web signs in with a cookie, which carries no Accounts role; the app also holds a short-lived
 * plane token for this deployment and sends it with the acts that need the role. The token counts
 * only if it verifies for this audience, is a HUMAN token entitled to superpipeline, and maps to the
 * SAME local user and tenant as the cookie, by lookups only (nothing is provisioned or adopted
 * here). Anything else is ignored: the cookie person stands, with no Accounts role, and the request
 * is not refused for it. The token never changes who the user is.
 */
export async function withSessionPlaneRole(request: Request, env: Env, cfg: OrgPlaneConfig, user: UserPrincipal): Promise<UserPrincipal> {
  const claims = await planeClaimsFor(request, cfg, cfg.audience);
  if (!claims || !entitles(claims) || claims.principalKind !== 'human') return user;
  const [tenantId, mapped] = await Promise.all([
    findTenantByExternal(env.DB, ORG_PLANE_SOURCE, claims.org),
    findUserByExternal(env.DB, ORG_PLANE_SOURCE, claims.sub),
  ]);
  if (!tenantId || tenantId !== user.tenantId || !mapped || mapped.id !== user.userId) return user;
  return { ...user, orgRole: orgRoleOf(claims) };
}

/** A human token's Accounts workspace role: `owner` or `admin` as named, anything else `member` (fails closed). */
export function orgRoleOf(claims: Pick<OrgPlaneClaims, 'orgRole'>): 'owner' | 'admin' | 'member' {
  return claims.orgRole === 'owner' || claims.orgRole === 'admin' ? claims.orgRole : 'member';
}

export async function resolvePlaneAgent(request: Request, env: Env, cfg: OrgPlaneConfig): Promise<AgentPrincipal | null> {
  const claims = await planeClaimsFor(request, cfg, cfg.audience);
  if (!claims || !entitles(claims) || claims.principalKind !== 'agent') return null;
  const found = await findAgentByExternal(env.DB, ORG_PLANE_SOURCE, claims.sub);
  if (!found) return null;
  const tenantId = await findTenantByExternal(env.DB, ORG_PLANE_SOURCE, claims.org);
  if (!tenantId || tenantId !== found.tenantId) return null;
  return {
    tenantId: found.tenantId,
    agentId: found.agentId,
    capabilities: found.capabilities,
    concurrency: found.concurrency,
    externalId: claims.sub,
    scopes: grantScopes(claims),
    mayDispatch: claims.mayDispatch,
    queueing: {
      ownerUserId: found.ownerUserId,
      mayQueueTo: found.mayQueueTo,
      queueCeilingPerHour: found.queueCeilingPerHour,
      boardCeilingPerDay: found.boardCeilingPerDay,
    },
  };
}

export async function resolvePlaneService(request: Request, env: Env, cfg: OrgPlaneConfig): Promise<ServicePrincipal | null> {
  const claims = await planeClaimsFor(request, cfg, cfg.audience);
  if (!claims || !entitles(claims) || claims.principalKind !== 'service') return null;
  const tenantId = await findTenantByExternal(env.DB, ORG_PLANE_SOURCE, claims.org);
  if (!tenantId) return null;
  return { principalId: claims.sub, tenantId, scopes: grantScopes(claims), ...serviceExpiry(claims.exp) };
}

export async function resolvePlaneMcp(request: Request, env: Env, cfg: OrgPlaneConfig): Promise<McpAuth | null> {
  const claims = await planeClaimsFor(request, cfg, cfg.mcpAudience);
  if (!claims || !entitles(claims)) return null;
  if (claims.principalKind === 'agent') {
    const found = await findAgentByExternal(env.DB, ORG_PLANE_SOURCE, claims.sub);
    if (!found) return null;
    const tenantId = await findTenantByExternal(env.DB, ORG_PLANE_SOURCE, claims.org);
    if (!tenantId || tenantId !== found.tenantId) return null;
    return {
      tenantId,
      agentId: found.agentId,
      capabilities: await effectiveCapabilities(env.DB, tenantId, found.capabilities),
      scopes: grantScopes(claims),
      externalId: claims.sub,
    };
  }
  if (claims.principalKind === 'human') {
    const tenantId = await ensureOrgTenant(env.DB, claims.org);
    const human = await provisionOrgHuman(env.DB, tenantId, claims);
    if (!human) return null;
    // `scopes: []` registers only the unscoped (read) tools — TOOL_SCOPE gates the rest.
    return { tenantId, agentId: human.userId, capabilities: [], scopes: [], externalId: claims.sub };
  }
  return null;
}
