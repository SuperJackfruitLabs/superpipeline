/**
 * Asking the workspace whether an agent may propose on repositories (accounts `decideAccess`,
 * `POST /api/access/decide`). A stage's repository list says where each repository lives; with
 * `REPO_ACCESS` on, the workspace says who may write to it, and both must allow.
 *
 * The switch is `REPO_ACCESS`: unset, empty or `off` asks nothing (standalone, and today's
 * behaviour). `shadow` and `enforce` need the Organization plane on and `ACCESS_DECIDE_CREDENTIAL`;
 * a half-configured deployment is `invalid`, which `enforce` (or an unknown value) turns into a
 * refused claim, never an allowed one.
 *
 * Answers are cached per isolate for a minute, allow and deny alike, and an answer up to fifteen
 * minutes old stands in when the workspace cannot be reached (a timeout or an outage), never when it
 * refuses this board or answers in a way the board cannot read. After an outage the workspace is
 * not asked again for five seconds, so successive claims do not each wait out the timeout. The
 * credential is sent as a bearer and appears in no answer, error or log line.
 */
import type { Env } from '../env';
import { orgPlaneMode } from '../auth/org-plane';
import { logWarn } from '../log';

export const REPO_ACCESS_LIMITS = { timeoutMs: 3000, freshMs: 60_000, staleMaxMs: 900_000, maxTargets: 32, outageMs: 5000 } as const;

export type RepoAccessMode =
  | { kind: 'off' }
  | { kind: 'shadow' | 'enforce'; url: string; credential: string }
  // `enforce` is false only when REPO_ACCESS is `shadow`: a shadow deployment never refuses.
  | { kind: 'invalid'; reason: 'REPO_ACCESS' | 'ACCESS_DECIDE_CREDENTIAL' | 'ORG_PLANE'; enforce: boolean };

type ModeEnv = Pick<Env, 'REPO_ACCESS' | 'ACCESS_DECIDE_CREDENTIAL' | 'ORG_PLANE_ISSUER' | 'ORG_PLANE_JWKS_URL' | 'ORG_PLANE_AUDIENCE' | 'ORG_PLANE_URL'>;

export function repoAccessMode(env: ModeEnv): RepoAccessMode {
  const raw = (env.REPO_ACCESS ?? '').trim();
  if (raw === '' || raw === 'off') return { kind: 'off' };
  if (raw !== 'shadow' && raw !== 'enforce') return { kind: 'invalid', reason: 'REPO_ACCESS', enforce: true };
  const enforce = raw === 'enforce';
  const plane = orgPlaneMode(env);
  if (plane.kind !== 'on') return { kind: 'invalid', reason: 'ORG_PLANE', enforce };
  const credential = (env.ACCESS_DECIDE_CREDENTIAL ?? '').trim();
  if (credential === '') return { kind: 'invalid', reason: 'ACCESS_DECIDE_CREDENTIAL', enforce };
  return { kind: raw, url: plane.cfg.url, credential };
}

export type RepoTarget = { system: 'forge' | 'github'; path: string };
export type RepoVerdict = RepoTarget & { allow: boolean; reasons: string[]; decisionId: string | null };
export type RepoAccessAnswer =
  | { ok: true; verdicts: RepoVerdict[]; stale: boolean }
  // `internal`: the board could not put the question (more than 32 repositories, or a lost answer).
  | { ok: false; error: 'timeout' | 'unreachable' | 'refused' | 'invalid_response' | 'internal' };
type RepoAccessError = Extract<RepoAccessAnswer, { ok: false }>['error'];
type Outage = Extract<RepoAccessError, 'timeout' | 'unreachable'>;
const isOutage = (e: RepoAccessError): e is Outage => e === 'timeout' || e === 'unreachable';

/** Request and answer of `decideAccess` (treaty plane API), only the part this client reads. */
interface AccessDecideRequest { subject: string; verb: 'propose'; resources: RepoTarget[] }
interface AccessDecision { system: string; path: string; allow: boolean; reasons: string[]; decisionId: string | null }

type Cached = { allow: boolean; reasons: string[]; decisionId: string | null; atMs: number };
const cache = new Map<string, Cached>();
/** The last outage per workspace URL: until `untilMs`, a question that needs asking is not asked. */
const outages = new Map<string, { error: Outage; untilMs: number }>();
const keyOf = (subject: string, t: { system: string; path: string }) => JSON.stringify([subject, t.system, t.path, 'propose']);

export function clearRepoAccessCacheForTests(): void {
  cache.clear();
  outages.clear();
}

const DECISION_ID = /^pdc_[0-9a-f]{20}$/;

/** The decisions, when the body answers exactly `sent`, in order; else null. */
function parseDecisions(body: unknown, sent: RepoTarget[]): AccessDecision[] | null {
  if (body === null || typeof body !== 'object') return null;
  const policyVersion: unknown = Reflect.get(body, 'policyVersion');
  const decisions: unknown = Reflect.get(body, 'decisions');
  if (policyVersion !== null && !Number.isInteger(policyVersion)) return null;
  if (!Array.isArray(decisions) || decisions.length !== sent.length) return null;
  const out: AccessDecision[] = [];
  for (const [i, d] of decisions.entries()) {
    if (d === null || typeof d !== 'object') return null;
    const [system, path, allow, reasons, decisionId] = ['system', 'path', 'allow', 'reasons', 'decisionId'].map((k): unknown => Reflect.get(d, k));
    if (typeof system !== 'string' || typeof path !== 'string') return null;
    if (system !== sent[i]?.system || path !== sent[i]?.path) return null;
    if (typeof allow !== 'boolean') return null;
    if (!Array.isArray(reasons)) return null;
    const words = reasons.filter((r): r is string => typeof r === 'string');
    if (words.length !== reasons.length) return null;
    const id = decisionId === null ? null : typeof decisionId === 'string' && DECISION_ID.test(decisionId) ? decisionId : undefined;
    if (id === undefined) return null;
    out.push({ system, path, allow, reasons: words, decisionId: id });
  }
  return out;
}

/** One `decideAccess` request, bounded by the timeout even when the fetcher ignores its signal. */
async function ask(
  mode: Extract<RepoAccessMode, { url: string }>, request: AccessDecideRequest, fetchImpl: typeof fetch,
): Promise<{ ok: true; decisions: AccessDecision[] } | { ok: false; error: Exclude<RepoAccessError, 'internal'>; status?: number }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve('timeout'); }, REPO_ACCESS_LIMITS.timeoutMs);
  });
  try {
    const res = await Promise.race([
      fetchImpl(`${mode.url}/api/access/decide`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mode.credential}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        // The bearer never follows a redirect off the configured origin.
        redirect: 'manual',
        signal: controller.signal,
      }),
      timedOut,
    ]);
    if (res === 'timeout') return { ok: false, error: 'timeout' };
    if (res.status === 401 || res.status === 403 || res.status === 423) return { ok: false, error: 'refused', status: res.status };
    if (res.status < 200 || res.status > 299) return { ok: false, error: 'unreachable', status: res.status };
    let body: unknown;
    try { body = await res.json(); } catch { return { ok: false, error: 'invalid_response', status: res.status }; }
    const decisions = parseDecisions(body, request.resources);
    return decisions ? { ok: true, decisions } : { ok: false, error: 'invalid_response', status: res.status };
  } catch {
    // The error itself is not kept: a fetch failure's message is not ours to print.
    return { ok: false, error: controller.signal.aborted ? 'timeout' : 'unreachable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Whether `subject` (a workspace principal id) may propose on each target, in the targets' order.
 * Only targets without a fresh cached answer are sent, in one request; none sends nothing.
 */
export async function decideRepoAccess(
  mode: Extract<RepoAccessMode, { url: string }>, subject: string, targets: RepoTarget[], nowMs: number,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<RepoAccessAnswer> {
  const fresh = (c: Cached | undefined) => c !== undefined && nowMs - c.atMs < REPO_ACCESS_LIMITS.freshMs;
  const missing: RepoTarget[] = [];
  const seen = new Set<string>();
  for (const t of targets) {
    const key = keyOf(subject, t);
    if (seen.has(key) || fresh(cache.get(key))) continue;
    seen.add(key);
    missing.push({ system: t.system, path: t.path });
  }
  // A stage holds at most 32 repositories (checkpoint-selection MAX_REPOSITORIES); more is never asked.
  if (missing.length > REPO_ACCESS_LIMITS.maxTargets) {
    logWarn('repo_access_unanswered', { error: 'internal', status: null, resources: missing.length });
    return { ok: false, error: 'internal' };
  }
  let stale = false;
  if (missing.length > 0) {
    const down = outages.get(mode.url);
    const suppressed = down !== undefined && nowMs < down.untilMs ? down.error : null;
    const asked = suppressed !== null
      ? { ok: false as const, error: suppressed, status: undefined }
      : await ask(mode, { subject, verb: 'propose', resources: missing }, fetchImpl);
    if (asked.ok) {
      outages.delete(mode.url);
      for (const d of asked.decisions)
        cache.set(keyOf(subject, d), { allow: d.allow, reasons: d.reasons, decisionId: d.decisionId, atMs: nowMs });
      prune(nowMs);
    } else {
      if (suppressed === null) {
        logWarn('repo_access_unanswered', { error: asked.error, status: asked.status ?? null, resources: missing.length });
        if (isOutage(asked.error)) outages.set(mode.url, { error: asked.error, untilMs: nowMs + REPO_ACCESS_LIMITS.outageMs });
      }
      // Only an outage lets an older answer stand in: a refusal of this board's credential, or an
      // answer the board cannot read, is never papered over with what the workspace said before.
      const usable = (c: Cached | undefined) => c !== undefined && nowMs - c.atMs < REPO_ACCESS_LIMITS.staleMaxMs;
      if (!isOutage(asked.error) || !targets.every((t) => usable(cache.get(keyOf(subject, t))))) return { ok: false, error: asked.error };
      stale = true;
    }
  }
  const verdicts: RepoVerdict[] = [];
  for (const t of targets) {
    const c = cache.get(keyOf(subject, t));
    if (!c) {
      logWarn('repo_access_unanswered', { error: 'internal', status: null, resources: targets.length });
      return { ok: false, error: 'internal' };
    }
    verdicts.push({ system: t.system, path: t.path, allow: c.allow, reasons: [...c.reasons], decisionId: c.decisionId });
  }
  return { ok: true, verdicts, stale };
}

/** Drop answers too old to stand in for the workspace, so the map stays as small as its use. */
function prune(nowMs: number): void {
  for (const [key, c] of cache) if (nowMs - c.atMs >= REPO_ACCESS_LIMITS.staleMaxMs) cache.delete(key);
}
