/**
 * The claim's access verdict (`src/board/claim-access.ts`): for the repositories a bench claim would
 * hand out, what the workspace's answer means for this claim under each `REPO_ACCESS` mode.
 */
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPO_ACCESS_LIMITS } from '../src/access/repo-access';
import { claimAccess, eligibilityAccess } from '../src/board/claim-access';
import type { CheckpointPolicy } from '../src/board/checkpoint-proposal';
import { allowExcept, down, hangs, withAccounts } from './helpers/repo-access';

const AGENT = 'agt_writer';
const PRINCIPAL = 'prn_0123456789abcdef0a01';
const T0 = 1_800_000_000_000;
const POLICY: CheckpointPolicy = {
  version: 'superpipeline.checkpoint-policy.v1',
  kind: 'superbench',
  allowUnchanged: false,
  repositories: [
    { name: 'api', provider: 'forge', repository: 'acme/api' },
    { name: 'web', provider: 'github', repository: 'acme/web' },
  ],
  checkpointRepository: 'api',
  reporterPrincipalId: 'prn_coordinator1',
  nodeId: 'node_pilot01',
  executors: [{ agentId: AGENT, stationId: 'station_pilot01' }],
};
const who = { agentId: AGENT, principalId: PRINCIPAL };
const MANY: CheckpointPolicy = {
  ...POLICY, repositories: Array.from({ length: 33 }, (_, i) => ({ name: `r${i}`, provider: 'forge' as const, repository: `acme/r${i}` })),
};
const e = () => env;

afterEach(() => vi.useRealTimers());

/** Every `repo_access_shadow` line logged while `fn` ran. */
async function shadowLines(fn: () => Promise<void>): Promise<unknown[][]> {
  const warn = vi.spyOn(console, 'warn');
  try {
    await fn();
    return warn.mock.calls.filter((c) => c[0] === 'repo_access_shadow');
  } finally {
    warn.mockRestore();
  }
}

describe('claimAccess', () => {
  it('off: not asked, nothing sent', () => withAccounts('off', async (fake) => {
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({ kind: 'not-asked' });
    expect(fake.urls).toEqual([]);
  }));

  it('an ordinary card (no policy) is never asked about', () => withAccounts('enforce', async (fake) => {
    expect(await claimAccess(e(), who, undefined, T0)).toEqual({ kind: 'not-asked' });
    expect(fake.urls).toEqual([]);
  }));

  it('enforce, every repository allowed: allowed, asked as provider and repository', () => withAccounts('enforce', async (fake) => {
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({ kind: 'allowed' });
    expect(fake.questions).toEqual([{
      subject: PRINCIPAL, verb: 'propose',
      resources: [{ system: 'forge', path: 'acme/api' }, { system: 'github', path: 'acme/web' }],
    }]);
  }));

  it('enforce, one of two refused: denied, naming only the refused one and its reasons', () => withAccounts('enforce', async (fake) => {
    fake.answer = allowExcept(['github:acme/web'], ['no-grant', 'dny_0000000001']);
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({
      kind: 'denied', words: `${AGENT} may not propose on github:acme/web in this workspace (no-grant, dny_0000000001)`,
    });
  }));

  it('enforce, both refused: every refused repository, each reason once', () => withAccounts('enforce', async (fake) => {
    fake.answer = allowExcept(['forge:acme/api', 'github:acme/web']);
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({
      kind: 'denied', words: `${AGENT} may not propose on forge:acme/api, github:acme/web in this workspace (no-grant)`,
    });
  }));

  it('enforce, no linked principal: denied without asking', () => withAccounts('enforce', async (fake) => {
    expect(await claimAccess(e(), { agentId: AGENT, principalId: null }, POLICY, T0)).toEqual({
      kind: 'denied',
      words: `${AGENT} is not linked to a workspace principal, so the workspace cannot say whether it may propose on forge:acme/api, github:acme/web`,
    });
    expect(fake.urls).toEqual([]);
  }));

  it.each([
    ['an unknown mode', 'on', {}],
    ['no credential', 'enforce', { ACCESS_DECIDE_CREDENTIAL: undefined }],
    ['the plane off', 'enforce', { ORG_PLANE_ISSUER: '' }],
  ])('enforce with %s: unavailable, nothing sent', (_name, mode, vars) => withAccounts(mode, async (fake) => {
    expect(await claimAccess(e(), who, POLICY, T0)).toMatchObject({ kind: 'unavailable' });
    expect(fake.urls).toEqual([]);
  }, vars));

  it('enforce, the workspace never answers: unavailable after 3 s', () => withAccounts('enforce', async (fake) => {
    vi.useFakeTimers();
    fake.answer = hangs;
    const pending = claimAccess(e(), who, POLICY, T0);
    await vi.advanceTimersByTimeAsync(REPO_ACCESS_LIMITS.timeoutMs);
    expect(await pending).toEqual({ kind: 'unavailable', why: 'the workspace did not answer in time' });
  }));

  it('enforce, the workspace is down: unavailable', () => withAccounts('enforce', async (fake) => {
    fake.answer = down;
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({ kind: 'unavailable', why: 'the workspace could not be reached' });
  }));

  it('enforce, the workspace refuses this board (423): unavailable', () => withAccounts('enforce', async (fake) => {
    fake.answer = () => new Response(null, { status: 423 });
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({ kind: 'unavailable', why: 'the workspace refused this board\'s credential' });
  }));

  it('enforce, a policy of more than 32 repositories: unavailable, nothing sent', () => withAccounts('enforce', async (fake) => {
    expect(await claimAccess(e(), who, MANY, T0)).toEqual({ kind: 'unavailable', why: 'the board could not put the question to the workspace' });
    expect(fake.urls).toEqual([]);
  }));

  it('shadow, a policy of more than 32 repositories: allowed, logged', () => withAccounts('shadow', async (fake) => {
    let verdict: unknown;
    const lines = await shadowLines(async () => { verdict = await claimAccess(e(), who, MANY, T0); });
    expect(verdict).toEqual({ kind: 'allowed' });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({ reasons: ['internal'] });
    expect(fake.urls).toEqual([]);
  }));

  // An answer that does not answer the question asked is no answer: fail closed, never allow.
  it('enforce, fewer decisions than repositories asked: unavailable', () => withAccounts('enforce', async (fake) => {
    fake.answer = (q) => Response.json({
      policyVersion: 3, decisions: q.resources.slice(0, 1).map((r) => ({ ...r, allow: true, reasons: ['grt_0000000001'], decisionId: null })),
    });
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({ kind: 'unavailable', why: 'the workspace gave an answer this board cannot read' });
  }));

  it('enforce, a decision for another path than the one asked: unavailable', () => withAccounts('enforce', async (fake) => {
    fake.answer = (q) => Response.json({
      policyVersion: 3,
      decisions: q.resources.map((r, i) => ({ ...r, path: i === 1 ? 'acme/other' : r.path, allow: true, reasons: ['grt_0000000001'], decisionId: null })),
    });
    expect(await claimAccess(e(), who, POLICY, T0)).toEqual({ kind: 'unavailable', why: 'the workspace gave an answer this board cannot read' });
  }));

  it('shadow, refused: allowed, and the refusal is logged once', () => withAccounts('shadow', async (fake) => {
    fake.answer = allowExcept(['github:acme/web']);
    let verdict: unknown;
    const lines = await shadowLines(async () => { verdict = await claimAccess(e(), who, POLICY, T0); });
    expect(verdict).toEqual({ kind: 'allowed' });
    expect(lines).toEqual([['repo_access_shadow', { agentId: AGENT, principalId: PRINCIPAL, refused: ['github:acme/web'], reasons: ['no-grant'] }]]);
  }));

  it('shadow, allowed: nothing logged', () => withAccounts('shadow', async () => {
    let verdict: unknown;
    expect(await shadowLines(async () => { verdict = await claimAccess(e(), who, POLICY, T0); })).toEqual([]);
    expect(verdict).toEqual({ kind: 'allowed' });
  }));

  it('shadow, the workspace is down: allowed, logged', () => withAccounts('shadow', async (fake) => {
    fake.answer = down;
    let verdict: unknown;
    const lines = await shadowLines(async () => { verdict = await claimAccess(e(), who, POLICY, T0); });
    expect(verdict).toEqual({ kind: 'allowed' });
    expect(lines).toEqual([['repo_access_shadow', {
      agentId: AGENT, principalId: PRINCIPAL, refused: ['forge:acme/api', 'github:acme/web'], reasons: ['unreachable'],
    }]]);
  }));

  it('shadow without a credential: allowed, logged once, nothing sent', () => withAccounts('shadow', async (fake) => {
    let verdict: unknown;
    const lines = await shadowLines(async () => { verdict = await claimAccess(e(), who, POLICY, T0); });
    expect(verdict).toEqual({ kind: 'allowed' });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({ refused: ['forge:acme/api', 'github:acme/web'], reasons: ['misconfigured:ACCESS_DECIDE_CREDENTIAL'] });
    expect(fake.urls).toEqual([]);
  }, { ACCESS_DECIDE_CREDENTIAL: undefined }));

  it('shadow, no linked principal: allowed, logged, nothing sent', () => withAccounts('shadow', async (fake) => {
    let verdict: unknown;
    const lines = await shadowLines(async () => { verdict = await claimAccess(e(), { agentId: AGENT, principalId: null }, POLICY, T0); });
    expect(verdict).toEqual({ kind: 'allowed' });
    expect(lines).toEqual([['repo_access_shadow', {
      agentId: AGENT, principalId: null, refused: ['forge:acme/api', 'github:acme/web'], reasons: ['no-principal'],
    }]]);
    expect(fake.urls).toEqual([]);
  }));
});

describe('eligibilityAccess', () => {
  const candidates = [
    { agentId: 'agt_none', principalId: null },
    { agentId: 'agt_a', principalId: 'prn_0123456789abcdef0a01' },
    { agentId: 'agt_a2', principalId: 'prn_0123456789abcdef0a01' },
    { agentId: 'agt_b', principalId: 'prn_0123456789abcdef0b02' },
    { agentId: 'agt_c', principalId: 'prn_0123456789abcdef0c03' },
  ];

  it('one question per principal, none for the unlinked, each agent its own verdict', () => withAccounts('enforce', async (fake) => {
    fake.answer = (q, signal) => (q.subject === 'prn_0123456789abcdef0b02' ? allowExcept(['forge:acme/api']) : allowExcept())(q, signal);
    const got = await eligibilityAccess(e(), candidates, POLICY, T0);
    expect(Object.fromEntries([...got].map(([id, v]) => [id, v.kind]))).toEqual({
      agt_none: 'denied', agt_a: 'allowed', agt_a2: 'allowed', agt_b: 'denied', agt_c: 'allowed',
    });
    expect(fake.questions.map((q) => q.subject).toSorted()).toEqual(['prn_0123456789abcdef0a01', 'prn_0123456789abcdef0b02', 'prn_0123456789abcdef0c03']);
  }));

  it('a workspace that never answers costs one wait and one question, not one per candidate', () => withAccounts('enforce', async (fake) => {
    vi.useFakeTimers();
    fake.answer = hangs;
    const pending = eligibilityAccess(e(), candidates, POLICY, T0);
    await vi.advanceTimersByTimeAsync(REPO_ACCESS_LIMITS.timeoutMs);
    const got = await pending;
    expect(fake.questions).toHaveLength(1);
    expect([...got.values()].map((v) => v.kind)).toEqual(['denied', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
  }));

  it('no policy (or access off): nothing asked, no verdicts', () => withAccounts('enforce', async (fake) => {
    expect((await eligibilityAccess(e(), candidates, undefined, T0)).size).toBe(0);
    expect(fake.urls).toEqual([]);
  }));
});
