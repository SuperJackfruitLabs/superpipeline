/**
 * The repository access switch and the workspace client (`src/access/repo-access.ts`): which mode a
 * deployment is in, and what asking the workspace whether an agent may propose on repositories
 * sends, caches and answers. The fetcher is injected; no request leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REPO_ACCESS_LIMITS, clearRepoAccessCacheForTests, decideRepoAccess, repoAccessMode, type RepoAccessMode, type RepoTarget,
} from '../src/access/repo-access';
import { PLANE, PLANE_ENV } from './helpers/org-plane';

const CREDENTIAL = 'svc_0123456789abcdef0123:decide-secret-value';
const SUBJECT = 'prn_0123456789abcdef0a01';
const ON = { kind: 'enforce', url: PLANE, credential: CREDENTIAL } as const satisfies RepoAccessMode;
const API: RepoTarget = { system: 'forge', path: 'acme/api' };
const WEB: RepoTarget = { system: 'github', path: 'acme/web' };
const LOWER: RepoTarget = { system: 'forge', path: 'superjackfruitlabs/agentpod' };
const T0 = 1_800_000_000_000;

interface Sent { url: string; init: RequestInit; raw: string; body: { subject: string; verb: string; resources: RepoTarget[] } }

/** The JSON body a request carried, and its URL. */
function bodyOf(init?: RequestInit): { raw: string; body: Sent['body'] } {
  const raw = init?.body;
  if (typeof raw !== 'string') throw new Error('expected a JSON string body');
  const body: Sent['body'] = JSON.parse(raw);
  return { raw, body };
}
const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** A fetcher that records each request and answers allow (or what `answer` says) for every resource. */
function accounts(answer: (r: RepoTarget) => { allow: boolean; reasons: string[] } = () => ({ allow: true, reasons: ['grt_a'] })) {
  const sent: Sent[] = [];
  const impl: typeof fetch = async (input, init) => {
    const { raw, body } = bodyOf(init);
    sent.push({ url: urlOf(input), init: init ?? {}, raw, body });
    return Response.json({
      policyVersion: 7,
      decisions: body.resources.map((r, i) => ({ ...r, ...answer(r), decisionId: `pdc_${String(i).padStart(20, '0')}` })),
    });
  };
  return { sent, impl };
}
/** A workspace with no policy: every repository refused, no decision ids. */
const noPolicy: typeof fetch = async (_input, init) => Response.json({
  policyVersion: null,
  decisions: bodyOf(init).body.resources.map((r) => ({ ...r, allow: false, reasons: ['no-policy'], decisionId: null })),
});
const failing = (res: () => Response | Promise<Response>) => vi.fn<typeof fetch>(async () => res());

beforeEach(() => clearRepoAccessCacheForTests());
afterEach(() => vi.useRealTimers());

describe('repoAccessMode', () => {
  const plane = { ...PLANE_ENV };
  it.each([
    ['unset', {}, { kind: 'off' }],
    ['empty', { REPO_ACCESS: '' }, { kind: 'off' }],
    ['off', { REPO_ACCESS: 'off', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL, ...plane }, { kind: 'off' }],
    ['shadow', { REPO_ACCESS: 'shadow', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL, ...plane }, { kind: 'shadow', url: PLANE, credential: CREDENTIAL }],
    ['enforce', { REPO_ACCESS: 'enforce', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL, ...plane }, { kind: 'enforce', url: PLANE, credential: CREDENTIAL }],
    ['an unknown value', { REPO_ACCESS: 'on', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL, ...plane }, { kind: 'invalid', reason: 'REPO_ACCESS', enforce: true }],
    ['enforce without a credential', { REPO_ACCESS: 'enforce', ...plane }, { kind: 'invalid', reason: 'ACCESS_DECIDE_CREDENTIAL', enforce: true }],
    ['enforce with the plane off', { REPO_ACCESS: 'enforce', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL }, { kind: 'invalid', reason: 'ORG_PLANE', enforce: true }],
    ['enforce with the plane half set', { REPO_ACCESS: 'enforce', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL, ...plane, ORG_PLANE_URL: '' },
      { kind: 'invalid', reason: 'ORG_PLANE', enforce: true }],
    ['shadow without a credential', { REPO_ACCESS: 'shadow', ...plane }, { kind: 'invalid', reason: 'ACCESS_DECIDE_CREDENTIAL', enforce: false }],
    ['shadow with the plane off', { REPO_ACCESS: 'shadow', ACCESS_DECIDE_CREDENTIAL: CREDENTIAL }, { kind: 'invalid', reason: 'ORG_PLANE', enforce: false }],
  ] as const)('%s', (_name, env, expected) => {
    expect(repoAccessMode(env)).toEqual(expected);
  });
});

describe('decideRepoAccess', () => {
  it('sends one request: the endpoint, the bearer, and the repositories exactly as stored', async () => {
    const { sent, impl } = accounts();
    const answer = await decideRepoAccess(ON, SUBJECT, [API, LOWER], T0, impl);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${PLANE}/api/access/decide`);
    expect(sent[0]?.init.method).toBe('POST');
    expect(new Headers(sent[0]?.init.headers).get('Authorization')).toBe(`Bearer ${CREDENTIAL}`);
    expect(new Headers(sent[0]?.init.headers).get('Content-Type')).toBe('application/json');
    // Review Focus 4: the path is sent byte for byte, never re-cased to match a grant.
    expect(sent[0]?.raw).toBe(JSON.stringify({ subject: SUBJECT, verb: 'propose', resources: [API, LOWER] }));
    expect(answer).toEqual({
      ok: true, stale: false,
      verdicts: [
        { ...API, allow: true, reasons: ['grt_a'], decisionId: 'pdc_00000000000000000000' },
        { ...LOWER, allow: true, reasons: ['grt_a'], decisionId: 'pdc_00000000000000000001' },
      ],
    });
  });

  it('reuses an answer for 60 s, asks again after, and sends only what is not cached', async () => {
    const { sent, impl } = accounts((r) => r.path === 'acme/web' ? { allow: false, reasons: ['no-grant'] } : { allow: true, reasons: ['grt_a'] });
    await decideRepoAccess(ON, SUBJECT, [API], T0, impl);
    const again = await decideRepoAccess(ON, SUBJECT, [API], T0 + 59_999, impl);
    expect(sent).toHaveLength(1);
    expect(again).toMatchObject({ ok: true, stale: false, verdicts: [{ ...API, allow: true }] });
    // A new repository beside a cached one: only the new one is asked about; order is kept.
    const mixed = await decideRepoAccess(ON, SUBJECT, [WEB, API], T0 + 1_000, impl);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body.resources).toEqual([WEB]);
    expect(mixed).toMatchObject({ ok: true, verdicts: [{ ...WEB, allow: false, reasons: ['no-grant'] }, { ...API, allow: true }] });
    // A denial is cached too.
    await decideRepoAccess(ON, SUBJECT, [WEB], T0 + 2_000, impl);
    expect(sent).toHaveLength(2);
    // Another principal is another question.
    await decideRepoAccess(ON, 'prn_0123456789abcdef0b02', [API], T0 + 2_000, impl);
    expect(sent).toHaveLength(3);
    await decideRepoAccess(ON, SUBJECT, [API], T0 + 61_000, impl);
    expect(sent).toHaveLength(4);
    expect(sent[3]?.body.resources).toEqual([API]);
  });

  it('gives up after 3 s on a workspace that never answers', async () => {
    vi.useFakeTimers();
    const hang = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const pending = decideRepoAccess(ON, SUBJECT, [API], T0, hang);
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(REPO_ACCESS_LIMITS.timeoutMs - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, error: 'timeout' });
    expect(hang.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('answers from an answer up to 15 min old when the workspace fails, and not after', async () => {
    const { impl } = accounts();
    await decideRepoAccess(ON, SUBJECT, [API, WEB], T0, impl);
    const down = failing(() => new Response('boom', { status: 500 }));
    expect(await decideRepoAccess(ON, SUBJECT, [API, WEB], T0 + 14 * 60_000, down)).toMatchObject({
      ok: true, stale: true, verdicts: [{ ...API, allow: true }, { ...WEB, allow: true }],
    });
    expect(down).toHaveBeenCalledTimes(1);
    expect(await decideRepoAccess(ON, SUBJECT, [API, WEB], T0 + 16 * 60_000, down)).toEqual({ ok: false, error: 'unreachable' });
  });

  it.each([
    ['423 (suspended)', () => new Response(null, { status: 423 }), 'refused'],
    ['403', () => new Response(null, { status: 403 }), 'refused'],
    ['a decision count that does not match', () => Response.json({ policyVersion: 1, decisions: [] }), 'invalid_response'],
  ] as const)('never lets an older answer stand in for %s', async (_name, res, error) => {
    const { impl } = accounts();
    await decideRepoAccess(ON, SUBJECT, [API], T0, impl);
    expect(await decideRepoAccess(ON, SUBJECT, [API], T0 + 2 * 60_000, failing(res))).toEqual({ ok: false, error });
  });

  it('after an outage, asks nothing for 5 s (an older answer still stands in), then asks again', async () => {
    const { impl } = accounts();
    await decideRepoAccess(ON, SUBJECT, [API], T0, impl);
    const down = failing(() => new Response(null, { status: 503 }));
    const t = T0 + 2 * 60_000;
    expect(await decideRepoAccess(ON, SUBJECT, [WEB], t, down)).toEqual({ ok: false, error: 'unreachable' });
    expect(await decideRepoAccess(ON, 'prn_0123456789abcdef0b02', [API], t + 4_999, down)).toEqual({ ok: false, error: 'unreachable' });
    expect(await decideRepoAccess(ON, SUBJECT, [API], t + 4_999, down)).toMatchObject({ ok: true, stale: true });
    expect(down).toHaveBeenCalledTimes(1);
    expect(await decideRepoAccess(ON, SUBJECT, [WEB], t + 5_000, down)).toEqual({ ok: false, error: 'unreachable' });
    expect(down).toHaveBeenCalledTimes(2);
    // An answer ends the outage at once.
    const { sent, impl: back } = accounts();
    expect(await decideRepoAccess(ON, SUBJECT, [WEB], t + 10_000, back)).toMatchObject({ ok: true, stale: false });
    expect(sent).toHaveLength(1);
  });

  it('a timeout counts as an outage too', async () => {
    vi.useFakeTimers();
    const hang = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const pending = decideRepoAccess(ON, SUBJECT, [API], T0, hang);
    await vi.advanceTimersByTimeAsync(REPO_ACCESS_LIMITS.timeoutMs);
    expect(await pending).toEqual({ ok: false, error: 'timeout' });
    expect(await decideRepoAccess(ON, SUBJECT, [WEB], T0 + 1_000, hang)).toEqual({ ok: false, error: 'timeout' });
    expect(hang).toHaveBeenCalledTimes(1);
  });

  it('more than 32 repositories is never asked: internal', async () => {
    const { sent, impl } = accounts();
    const many = Array.from({ length: 33 }, (_, i): RepoTarget => ({ system: 'forge', path: `acme/r${i}` }));
    expect(await decideRepoAccess(ON, SUBJECT, many, T0, impl)).toEqual({ ok: false, error: 'internal' });
    expect(sent).toHaveLength(0);
    expect(await decideRepoAccess(ON, SUBJECT, many.slice(0, 32), T0, impl)).toMatchObject({ ok: true });
  });

  it('an answer lost from the cache meanwhile is internal, not a throw', async () => {
    const { impl } = accounts();
    await decideRepoAccess(ON, SUBJECT, [API], T0, impl);
    // The cache is emptied while WEB is being asked, so API's fresh answer is gone when read back.
    const forgetful: typeof fetch = async (input, init) => { clearRepoAccessCacheForTests(); return impl(input, init); };
    expect(await decideRepoAccess(ON, SUBJECT, [API, WEB], T0 + 1_000, forgetful)).toEqual({ ok: false, error: 'internal' });
  });

  it('does not answer stale when one of the repositories was never asked about', async () => {
    const { impl } = accounts();
    await decideRepoAccess(ON, SUBJECT, [API], T0, impl);
    const down = failing(() => new Response('boom', { status: 502 }));
    expect(await decideRepoAccess(ON, SUBJECT, [API, WEB], T0 + 2 * 60_000, down)).toEqual({ ok: false, error: 'unreachable' });
  });

  it.each([
    ['401', 401, 'refused'],
    ['403', 403, 'refused'],
    ['423', 423, 'refused'],
    ['429', 429, 'unreachable'],
    ['500', 500, 'unreachable'],
    ['a redirect', 302, 'unreachable'],
  ] as const)('a %s answer is %s', async (_name, status, error) => {
    const res = failing(() => new Response(null, { status, headers: status === 302 ? { Location: 'https://elsewhere.test/' } : {} }));
    expect(await decideRepoAccess(ON, SUBJECT, [API], T0, res)).toEqual({ ok: false, error });
    expect(res.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it.each([
    ['two decisions for three resources', (rs: RepoTarget[]) => ({ policyVersion: 1, decisions: rs.slice(0, 2).map((r) => ({ ...r, allow: true, reasons: [], decisionId: null })) })],
    ['decisions out of order', (rs: RepoTarget[]) => ({ policyVersion: 1, decisions: rs.toReversed().map((r) => ({ ...r, allow: true, reasons: [], decisionId: null })) })],
    ['a re-cased path', (rs: RepoTarget[]) => ({ policyVersion: 1, decisions: rs.map((r) => ({ ...r, path: r.path.toUpperCase(), allow: true, reasons: [], decisionId: null })) })],
    ['allow as a string', (rs: RepoTarget[]) => ({ policyVersion: 1, decisions: rs.map((r) => ({ ...r, allow: 'true', reasons: [], decisionId: null })) })],
    ['a reason that is not a string', (rs: RepoTarget[]) => ({ policyVersion: 1, decisions: rs.map((r) => ({ ...r, allow: false, reasons: [1], decisionId: null })) })],
    ['a malformed decision id', (rs: RepoTarget[]) => ({ policyVersion: 1, decisions: rs.map((r) => ({ ...r, allow: true, reasons: [], decisionId: 'pdc_x' })) })],
    ['no policy version', (rs: RepoTarget[]) => ({ decisions: rs.map((r) => ({ ...r, allow: true, reasons: [], decisionId: null })) })],
    ['no decisions', () => ({ policyVersion: 1 })],
  ])('%s is an invalid response', async (_name, body) => {
    const impl: typeof fetch = async (_input, init) => Response.json(body(bodyOf(init).body.resources));
    expect(await decideRepoAccess(ON, SUBJECT, [API, WEB, LOWER], T0, impl)).toEqual({ ok: false, error: 'invalid_response' });
  });

  it('a body that is not JSON is an invalid response', async () => {
    expect(await decideRepoAccess(ON, SUBJECT, [API], T0, failing(() => new Response('<html>', { status: 200 }))))
      .toEqual({ ok: false, error: 'invalid_response' });
  });

  it('accepts a no-policy answer: every repository refused, no decision ids', async () => {
    expect(await decideRepoAccess(ON, SUBJECT, [API], T0, noPolicy)).toEqual({
      ok: true, stale: false, verdicts: [{ ...API, allow: false, reasons: ['no-policy'], decisionId: null }],
    });
  });

  it('never puts the credential in an answer or a log line, even when the error carries it', async () => {
    const warn = vi.spyOn(console, 'warn');
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    try {
      const thrower = failing(() => { throw new Error(`connect failed for Bearer ${CREDENTIAL}`); });
      const answer = await decideRepoAccess(ON, SUBJECT, [API], T0, thrower);
      expect(answer).toEqual({ ok: false, error: 'unreachable' });
      const printed = JSON.stringify([answer, warn.mock.calls, log.mock.calls, error.mock.calls]);
      expect(printed).not.toContain('decide-secret-value');
      expect(printed).not.toContain(CREDENTIAL);
    } finally {
      warn.mockRestore(); log.mockRestore(); error.mockRestore();
    }
  });

  it('asks nothing for no repositories', async () => {
    const { sent, impl } = accounts();
    expect(await decideRepoAccess(ON, SUBJECT, [], T0, impl)).toEqual({ ok: true, stale: false, verdicts: [] });
    expect(sent).toHaveLength(0);
  });
});
