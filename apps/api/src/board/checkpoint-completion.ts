import { commitCheckpointReferences, type CheckpointReferenceMapping } from './checkpoint-references';
import { evaluateCompletion, outcomeInputError, routeOutcome, CompletionRequirement } from '@superpipeline/contract';
import type { BoardContext } from './context';
import { commitCompletion } from './completion-commit';
import type { CheckpointSubmission } from './checkpoint-proposal';
import type { ProposedCheckpointReceipt } from './checkpoint-candidate';
import type { CompleteVerbInput } from './model';
import { CIRCUIT_BREAKER_LIMIT } from './rules';
import { CheckpointRuleRefusal, missingHandoffKeys, type CheckpointRuleRefusalCode } from './checkpoint-refusal';

/** Actual Board SQLite/effect boundary; this is not a source-proof verifier or public route. */
export function checkpointTransaction(
  board: BoardContext,
  commit: () => ProposedCheckpointReceipt,
): ProposedCheckpointReceipt {
  if (!board.commitEffects) throw new Error('COMMIT_EFFECTS_REQUIRED');
  return board.commitEffects.run(board.ctx.storage, commit);
}

/** Reuse the real synchronous completion span only after candidate reporter authorization and stored-source binding.
 * Bound approval payloads need a separate contract review and are refused here. No async complete()
 * is smuggled into a void callback; return type is deliberately explicit.
 */
export function commitCheckpointCompletion(board: BoardContext, submission: CheckpointSubmission, mapping: CheckpointReferenceMapping): undefined {
  board.commitEffects?.requireActive();
  if (!board.commitEffects) throw new Error('COMMIT_EFFECTS_REQUIRED');
  const binding = submission.checkpoint.binding;
  const input: CompleteVerbInput = {
    runId: binding.runId,
    leaseEpoch: binding.leaseEpoch,
    agentId: binding.agentId,
    handoff: submission.handoff,
    outcome: submission.outcome,
    ...(submission.findings !== undefined ? { findings: submission.findings } : {}),
  };
  const authorized = board.authorizeRun(input);
  if (!authorized.ok) throw new Error(authorized.code);
  if (authorized.run.card_id !== binding.cardId || authorized.run.stage_key !== binding.stageKey)
    throw new Error('STALE_LEASE');
  const card = board.mustGetCard(binding.cardId);
  const stages = board.stages();
  const index = stages.findIndex((s) => s.key === card.currentStageKey);
  const stage = stages[index];
  if (!stage || stage.key !== binding.stageKey) throw new Error('STALE_LEASE');
  // From here the run and stage are the reporter's own: a refusal carries what the card is told.
  let rule: CompletionRequirement | null = stage.completion ?? null;
  const refuse = (code: CheckpointRuleRefusalCode, reason: string): never => {
    throw new CheckpointRuleRefusal(code, {
      cardId: binding.cardId, runId: binding.runId, leaseEpoch: binding.leaseEpoch, attemptId: binding.attemptId,
      stageKey: stage.key, reason, requirement: rule, missingHandoffKeys: missingHandoffKeys(rule, submission.handoff),
    });
  };
  const next = stages[index + 1];
  if (next?.approvalSubjectSchema && next.gate === 'approval' && !board.isAgentClaimable(next))
    refuse('APPROVAL_SUBJECT_REQUIRED', 'the next stage asks for an approval with a bound subject, which a settlement cannot carry');
  const badOutcome = outcomeInputError(input);
  if (badOutcome) refuse('INVALID_OUTCOME', badOutcome);
  let override: CompletionRequirement | undefined;
  if (card.spec && typeof card.spec === 'object' && !Array.isArray(card.spec) && card.spec.completion !== undefined) {
    const parsed = CompletionRequirement.safeParse(card.spec.completion);
    if (!parsed.success) return refuse('INVALID_COMPLETION_STATE', "the card's own completion rule is not a valid completion requirement");
    override = parsed.data;
  }
  commitCheckpointReferences(board, submission, mapping);
  const requirement = override ?? stage.completion;
  rule = requirement ?? null;
  if (requirement) {
    const references = board.sql
      .exec(
        `SELECT provider,source_type FROM card_references
         WHERE card_id=? AND (run_id=? OR added_by='user')`,
        binding.cardId,
        binding.runId,
      )
      .toArray()
      .map((row) => {
        if (typeof row.provider !== 'string' || typeof row.source_type !== 'string')
          throw new Error('INVALID_REFERENCE_STATE');
        return { provider: row.provider, sourceType: row.source_type };
      });
    const verdict = evaluateCompletion(requirement, { handoff: input.handoff, references });
    if (!verdict.met) refuse('COMPLETION_REQUIRED', verdict.reason ?? 'the completion requirement was not met');
  }
  const route = routeOutcome(
    { key: stage.key, ...(stage.returnStage ? { returnStage: stage.returnStage } : {}) },
    input,
    { returnsSoFar: Number(board.getCardRow(card.id)?.auto_returns ?? 0), limit: CIRCUIT_BREAKER_LIMIT },
  );
  if (route.kind === 'refuse') refuse('INVALID_OUTCOME', route.reason);
  const completion = commitCompletion(board, input, authorized.run, card, stages, null, true);
  // A refusal must roll back the owned transaction, including references and receipt.
  if (completion !== undefined) refuse('COMPLETION_REQUIRED', 'the completion requirement was not met');
  // The owned effect scope queues this alarm until the receipt/run transaction commits.
  void board.scheduleReclaim();
  return undefined;
}
