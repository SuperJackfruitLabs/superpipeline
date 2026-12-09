/** Proposed service boundary. Repository deployment configuration leaves it off. */
import type { VerifiedCheckpointReporter } from '../auth/checkpoint-reporter';
import { tenantById } from '../db/catalog';
import type { BoardContext } from './context';
import type { BoardErrorCode, Result } from './model';
import { settleCheckpoint, type ProposedCheckpointReceipt } from './checkpoint-candidate';
import { checkpointTransaction, commitCheckpointCompletion } from './checkpoint-completion';
import { currentCheckpointSource } from './checkpoint-source';
import { readCheckpointReceipt, requireCheckpointActor } from './checkpoint-receipt';
import { CheckpointRuleRefusal, recordCheckpointRefusal } from './checkpoint-refusal';
import { logError } from '../log';

const codes = ['INVALID_CHECKPOINT', 'NOT_CHECKPOINT_REPORTER', 'STALE_LEASE', 'CHECKPOINT_CONFLICT',
  'CHECKPOINT_RECEIPT_MISSING', 'CHECKPOINT_RECEIPT_NOT_SAVED', 'INVALID_CHECKPOINT_RECEIPT',
  'CHECKPOINT_SOURCE_MISSING', 'INVALID_CHECKPOINT_SOURCE', 'CHECKPOINT_REFERENCE_MAPPING_REQUIRED',
  'INVALID_CHECKPOINT_REFERENCE', 'CHECKPOINT_REFERENCE_NOT_SAVED', 'COMPLETION_REQUIRED',
  'APPROVAL_SUBJECT_REQUIRED', 'INVALID_OUTCOME', 'INVALID_COMPLETION_STATE', 'INVALID_CHECKPOINT_STATE'] as const;
async function operation(board: BoardContext, perform: () => ProposedCheckpointReceipt | Promise<ProposedCheckpointReceipt>): Promise<Result<ProposedCheckpointReceipt>> {
  if (board.env.PROPOSED_CHECKPOINT_SETTLEMENT !== 'true')
    return { ok: false, code: 'CHECKPOINT_SETTLEMENT_DISABLED', message: 'checkpoint settlement is disabled' };
  if (!board.getMeta('boardId')) return { ok: false, code: 'NOT_INITIALIZED', message: 'board not found' };
  try { return { ok: true, value: await perform() }; }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    const code: BoardErrorCode = codes.find((candidate) => candidate === message) ?? 'CHECKPOINT_SETTLEMENT_FAILED';
    // A refusal by the stage's own rule says why in the rule's words, so the reporter can fail the run
    // with them (the same body is refused the same way on every retry). Every other answer is its code.
    if (error instanceof CheckpointRuleRefusal && code === error.code) return { ok: false, code, message: error.facts.reason };
    return { ok: false, code, message: code };
  }
}

export function submit(board: BoardContext, actor: VerifiedCheckpointReporter, runId: string, raw: Uint8Array) {
  return operation(board, async () => {
    const savedActor = { ...actor, scopes: [...actor.scopes] };
    const bytes = raw.slice();
    const source = currentCheckpointSource(board, runId);
    requireCheckpointActor(savedActor, source.tenantId, source.policy.reporterPrincipalId, board.nowMs(), 'checkpoints:submit');
    // The forge mapping comes from the actual tenant catalog, never report JSON.
    const tenant = await tenantById(board.env.DB, source.tenantId);
    if (!tenant || tenant.id !== source.tenantId) throw new Error('CHECKPOINT_REFERENCE_MAPPING_REQUIRED');
    const mapping = { tenantId: tenant.id, forgeHost: tenant.forgeHost, reporterPrincipalId: savedActor.principalId };
    try {
      return await settleCheckpoint({
        sql: board.sql, nowMs: () => board.nowMs(), reporter: () => savedActor,
        current: () => currentCheckpointSource(board, runId),
        transaction: (commit) => checkpointTransaction(board, commit),
        commit: (input) => commitCheckpointCompletion(board, input, mapping),
      }, bytes, runId);
    } catch (error) {
      // The settlement has rolled back. The caller's answer is unchanged; the card hears why
      // it did not move, which otherwise only the reporter's log would say.
      // A failed note must not change that answer.
      if (error instanceof CheckpointRuleRefusal) {
        try { recordCheckpointRefusal(board, error); }
        catch { logError('checkpoint refusal was not recorded on the card'); }
      }
      throw error;
    }
  });
}
export function read(board: BoardContext, actor: VerifiedCheckpointReporter, runId: string) {
  return operation(board, () => readCheckpointReceipt(board, actor, runId));
}
