/**
 * The workspace's answer for a claim's repositories: may the claiming agent propose on every
 * repository the bench claim would hand out? Only reads; parking a denied card is the claim's
 * business (`claims.ts`), and the eligibility read reports the same verdict without parking.
 *
 * `REPO_ACCESS=off` (or an ordinary card) asks nothing. `enforce` refuses: a refusal or an agent
 * with no workspace principal is `denied`; a misconfigured deployment or an unanswered question is
 * `unavailable`, never allowed. `shadow` asks, logs anything short of an allow once, and allows.
 */
import { decideRepoAccess, repoAccessMode, type RepoAccessAnswer, type RepoTarget } from '../access/repo-access';
import { logWarn } from '../log';
import type { CheckpointPolicy } from './checkpoint-proposal';
import type { ClaimsDeps } from './claims';

export type ClaimAccess =
  | { kind: 'not-asked' } // mode off, or no policy (ordinary card)
  | { kind: 'allowed' } // enforce allowed, or shadow (whatever the workspace said)
  | { kind: 'denied'; words: string } // enforce: one or more refused, or no principal
  | { kind: 'unavailable'; why: string }; // enforce: invalid mode, timeout, unreachable, refused, invalid_response

type Unanswered = Extract<RepoAccessAnswer, { ok: false }>['error'];
const UNANSWERED: Record<Unanswered, string> = {
  timeout: 'the workspace did not answer in time',
  unreachable: 'the workspace could not be reached',
  refused: 'the workspace refused this board\'s credential',
  invalid_response: 'the workspace gave an answer this board cannot read',
  internal: 'the board could not put the question to the workspace',
};

const named = (t: RepoTarget) => `${t.system}:${t.path}`;

export async function claimAccess(
  env: ClaimsDeps['env'], who: { agentId: string; principalId: string | null }, policy: CheckpointPolicy | undefined, nowMs: number,
): Promise<ClaimAccess> {
  const mode = repoAccessMode(env);
  if (mode.kind === 'off' || policy === undefined) return { kind: 'not-asked' };
  const targets = policy.repositories.map((r): RepoTarget => ({ system: r.provider, path: r.repository }));
  const all = targets.map(named);
  const shadow = (refused: string[], reasons: string[]): ClaimAccess => {
    logWarn('repo_access_shadow', { agentId: who.agentId, principalId: who.principalId, refused, reasons });
    return { kind: 'allowed' };
  };
  if (mode.kind === 'invalid') {
    if (!mode.enforce) return shadow(all, [`misconfigured:${mode.reason}`]);
    return { kind: 'unavailable', why: `repository access is misconfigured (${mode.reason})` };
  }
  if (who.principalId === null) {
    if (mode.kind === 'shadow') return shadow(all, ['no-principal']);
    return {
      kind: 'denied',
      words: `${who.agentId} is not linked to a workspace principal, so the workspace cannot say whether it may propose on ${all.join(', ')}`,
    };
  }
  const answer = await decideRepoAccess(mode, who.principalId, targets, nowMs);
  if (!answer.ok) {
    if (mode.kind === 'shadow') return shadow(all, [answer.error]);
    return { kind: 'unavailable', why: UNANSWERED[answer.error] };
  }
  const refused = answer.verdicts.filter((v) => !v.allow);
  if (refused.length === 0) return { kind: 'allowed' };
  const reasons = [...new Set(refused.flatMap((v) => v.reasons))];
  if (mode.kind === 'shadow') return shadow(refused.map(named), reasons);
  return { kind: 'denied', words: `${who.agentId} may not propose on ${refused.map(named).join(', ')} in this workspace (${reasons.join(', ') || 'no reason given'})` };
}

/**
 * The workspace's answer for each candidate of one eligibility read, by agent id. One question per
 * distinct principal: the first is asked alone, the rest together, so a workspace that is down costs
 * one wait (after it, the client does not ask again for a few seconds and the rest answer at once).
 */
export async function eligibilityAccess(
  env: ClaimsDeps['env'], candidates: Array<{ agentId: string; principalId: string | null }>, policy: CheckpointPolicy | undefined, nowMs: number,
): Promise<Map<string, ClaimAccess>> {
  const out = new Map<string, ClaimAccess>();
  if (policy === undefined || candidates.length === 0) return out;
  const byPrincipal = new Map<string | null, Promise<ClaimAccess>>();
  // The first that will actually be asked (a candidate with no principal never is) goes alone.
  const first = candidates.find((who) => who.principalId !== null) ?? candidates[0];
  if (first) byPrincipal.set(first.principalId, Promise.resolve(await claimAccess(env, first, policy, nowMs)));
  for (const who of candidates)
    if (!byPrincipal.has(who.principalId)) byPrincipal.set(who.principalId, claimAccess(env, who, policy, nowMs));
  const answers = await Promise.all(candidates.map((who) => byPrincipal.get(who.principalId) ?? claimAccess(env, who, policy, nowMs)));
  for (const [i, who] of candidates.entries()) {
    const answer = answers[i];
    if (answer) out.set(who.agentId, answer);
  }
  return out;
}
