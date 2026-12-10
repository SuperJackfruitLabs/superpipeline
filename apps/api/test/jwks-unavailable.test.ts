import { SELF } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { setupCatalog } from './helpers/catalog';
import { APP_AUD, KID, MCP_AUD, PLANE, PLANE_JWKS, planeKeys, planeToken, withOrgPlane } from './helpers/org-plane';
import {
  JWKS_MAX_STALE_MS,
  KID_REFRESH_MIN_INTERVAL_MS,
  __resetJwksCacheForTests,
  verifyJwsVerdict,
  type JwsOptions,
} from '../src/auth/hub-jwt';
import { verifyOrgPlaneVerdict, type OrgPlaneConfig } from '../src/auth/org-plane';

/**
 * A key set we could not fetch is not a bad token.
 *
 * Each Worker isolate holds its own JWKS cache. When the issuer's key endpoint failed for under a
 * minute, the isolates that started during it had nothing cached, verified nothing and answered
 * 401 — while warm isolates accepted the same token in the same second. A client told 401 throws
 * the token away; told 503 with Retry-After, it waits and sends it again.
 */

const CFG: OrgPlaneConfig = { issuer: PLANE, jwksUrl: PLANE_JWKS, audience: APP_AUD, mcpAudience: MCP_AUD, url: PLANE };
const OPTS = (fetchImpl: typeof fetch): JwsOptions => ({
  issuer: PLANE,
  jwksUrl: PLANE_JWKS,
  audience: APP_AUD,
  requiredClaims: ['exp', 'iat', 'jti', 'sub'],
  fetch: fetchImpl,
});

type Answer = 'up' | 'down' | 'throw' | { status: number; headers?: Record<string, string> };
let answer: Answer = 'up';
let calls = 0;
let extraKeys: unknown[] = [];

/** The plane's key set, with `extraKeys` appended to its `keys` array. */
async function keySetBody(): Promise<string> {
  const { jwksBody } = await planeKeys();
  if (extraKeys.length === 0) return jwksBody;
  return `${jwksBody.slice(0, -2)},${extraKeys.map((k) => JSON.stringify(k)).join(',')}]}`;
}

const issuer: typeof fetch = async () => {
  calls++;
  if (answer === 'throw') throw new Error('connection refused');
  if (answer === 'down') return new Response('bad gateway', { status: 502 });
  if (answer !== 'up') return new Response('{"message":"Too many requests"}', { status: answer.status, headers: answer.headers });
  return new Response(await keySetBody(), { headers: { 'content-type': 'application/json' } });
};

const get = (token: string) => SELF.fetch('https://api.test/v1/boards', { headers: { Authorization: `Bearer ${token}` } });

/** Move the cache's clock (Date.now) without moving jose's (new Date()), so tokens stay in date. */
const realNow = Date.now.bind(Date);
let offset = 0;
function advance(ms: number) {
  offset += ms;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
}

beforeAll(setupCatalog);
beforeEach(() => {
  __resetJwksCacheForTests();
  offset = 0;
  answer = 'up';
  calls = 0;
  extraKeys = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetJwksCacheForTests();
});

describe('a JWKS that cannot be fetched is not a refused token', () => {
  it('cold cache, issuer answering 5xx: jwks_unavailable with a retry hint, not a token refusal', async () => {
    answer = 'down';
    const v = await verifyJwsVerdict(await planeToken(), OPTS(issuer));
    expect(v).toEqual({ ok: false, reason: 'jwks_unavailable', retryAfterS: 5 });
  });

  it('cold cache, fetch throwing (refused, timed out): jwks_unavailable', async () => {
    answer = 'throw';
    expect(await verifyJwsVerdict(await planeToken(), OPTS(issuer))).toMatchObject({ ok: false, reason: 'jwks_unavailable' });
  });

  it("takes the issuer's rate-limit wait (Better Auth's X-Retry-After) as its own, capped at a minute", async () => {
    answer = { status: 429, headers: { 'X-Retry-After': '42' } };
    expect(await verifyJwsVerdict(await planeToken(), OPTS(issuer))).toMatchObject({ reason: 'jwks_unavailable', retryAfterS: 42 });
    __resetJwksCacheForTests();
    answer = { status: 429, headers: { 'Retry-After': '600' } };
    expect(await verifyJwsVerdict(await planeToken(), OPTS(issuer))).toMatchObject({ reason: 'jwks_unavailable', retryAfterS: 60 });
  });

  it('backs off after a failed fetch instead of asking again for every request, then recovers', async () => {
    answer = 'down';
    await verifyJwsVerdict(await planeToken(), OPTS(issuer));
    await verifyJwsVerdict(await planeToken(), OPTS(issuer));
    expect(calls).toBe(1);
    answer = 'up';
    advance(6_000);
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('serves the last good keys past the TTL while the issuer is down, within the staleness bound', async () => {
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    answer = 'down';
    advance(11 * 60 * 1000); // TTL (10 min) lapsed: a refresh is due and fails
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('stops serving them past the bound: jwks_unavailable, not verified against keys nobody confirmed', async () => {
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    answer = 'down';
    advance(10 * 60 * 1000 + JWKS_MAX_STALE_MS + 1000);
    expect(await verifyJwsVerdict(await planeToken(), OPTS(issuer))).toMatchObject({ ok: false, reason: 'jwks_unavailable' });
  });

  it('an unknown kid whose refresh fails is jwks_unavailable, not unknown_kid', async () => {
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    answer = 'down';
    const v = await verifyJwsVerdict(await planeToken({}, { kid: 'rotated-in' }), OPTS(issuer));
    expect(v).toMatchObject({ ok: false, reason: 'jwks_unavailable' });
    // …and the set it already had still verifies the old key, offline.
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    expect(calls).toBe(2);
  });
});

describe('an unknown kid: one refresh, rate-limited, then refuse', () => {
  it('verifies a key rotated in after the cache was warm, with one refresh', async () => {
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    const rotated = await generateKeyPair('EdDSA', { extractable: true });
    extraKeys = [{ ...(await exportJWK(rotated.publicKey)), alg: 'EdDSA', kid: 'rotated-in' }];
    const v = await verifyJwsVerdict(await planeToken({}, { kid: 'rotated-in', key: rotated.privateKey }), OPTS(issuer));
    expect(v.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('refreshes at most once per interval for kids it does not know, and refuses them as unknown_kid', async () => {
    expect((await verifyJwsVerdict(await planeToken(), OPTS(issuer))).ok).toBe(true);
    expect(await verifyJwsVerdict(await planeToken({}, { kid: 'made-up-1' }), OPTS(issuer))).toEqual({ ok: false, reason: 'unknown_kid' });
    expect(calls).toBe(2);
    for (const kid of ['made-up-2', 'made-up-3', 'made-up-4']) {
      expect(await verifyJwsVerdict(await planeToken({}, { kid }), OPTS(issuer))).toEqual({ ok: false, reason: 'unknown_kid' });
    }
    expect(calls).toBe(2); // no request at the issuer per made-up kid
    advance(KID_REFRESH_MIN_INTERVAL_MS + 1000);
    await verifyJwsVerdict(await planeToken({}, { kid: 'made-up-5' }), OPTS(issuer));
    expect(calls).toBe(3); // the interval passed: one more refresh allowed
  });
});

describe('why a token was refused, as a code', () => {
  const other = generateKeyPair('EdDSA', { extractable: true });

  it.each([
    ['expired', () => planeToken({}, { exp: '-1m' })],
    ['bad_signature', async () => planeToken({}, { key: (await other).privateKey })],
    ['unknown_kid', () => planeToken({}, { kid: 'nowhere' })],
    ['audience_mismatch', () => planeToken({}, { aud: 'https://elsewhere.test' })],
    ['issuer_mismatch', () => planeToken({}, { iss: 'https://elsewhere.test' })],
    ['missing_claim', () => planeToken({ jti: undefined })],
    ['claims_invalid', () => planeToken({ org: 'not-an-org' })],
    ['unsupported_alg', () => new SignJWT({}).setProtectedHeader({ alg: 'HS256', kid: KID }).sign(new TextEncoder().encode('k'.repeat(32)))],
  ] as const)('%s', async (reason, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await make();
    const v = await verifyOrgPlaneVerdict(token, CFG, APP_AUD, issuer);
    expect(v).toMatchObject({ ok: false, reason });
    // Logged once, as the code, and never the token or any part of it.
    expect(warn).toHaveBeenCalledWith('org-plane: token refused', { reason });
    const logged = JSON.stringify(warn.mock.calls);
    for (const part of token.split('.').filter((p) => p.length > 8)) expect(logged).not.toContain(part);
  });

  it('a good token is not logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await verifyOrgPlaneVerdict(await planeToken(), CFG, APP_AUD, issuer)).ok).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('at the edge: 503 with Retry-After, never 401', () => {
  it('answers 503 token_check_unavailable with Retry-After when the keys cannot be fetched', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withOrgPlane(
      async () => {
        const res = await get(await planeToken());
        expect(res.status).toBe(503);
        expect(res.headers.get('Retry-After')).toBe('42');
        expect(await res.json()).toMatchObject({ error: 'token_check_unavailable' });
      },
      undefined,
      () => new Response('{"message":"Too many requests"}', { status: 429, headers: { 'X-Retry-After': '42' } }),
    );
  });

  it('the same token is accepted once the keys are back', async () => {
    let up = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withOrgPlane(
      async () => {
        const token = await planeToken();
        expect((await get(token)).status).toBe(503);
        up = true;
        advance(6_000);
        expect((await get(token)).status).toBe(200);
      },
      undefined,
      (body) => (up ? new Response(body, { headers: { 'content-type': 'application/json' } }) : new Response('bad gateway', { status: 502 })),
    );
  });

  it('still answers 401 for a token that is actually bad, with the keys in hand', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withOrgPlane(async () => {
      expect((await get(await planeToken({}, { exp: '-1m' }))).status).toBe(401);
    });
  });
});
