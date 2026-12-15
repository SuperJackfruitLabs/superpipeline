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
