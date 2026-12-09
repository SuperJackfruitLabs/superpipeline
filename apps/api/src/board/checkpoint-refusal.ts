import type { CompletionRequirement } from '@superpipeline/contract';
import type { BoardContext } from './context';

/** Refusals the stage's own rules make: the same body gets the same answer however often it is sent. */
export type CheckpointRuleRefusalCode =
  | 'COMPLETION_REQUIRED'
  | 'INVALID_OUTCOME'
  | 'APPROVAL_SUBJECT_REQUIRED'
  | 'INVALID_COMPLETION_STATE';

export interface CheckpointRefusalFacts {
  cardId: string;
  runId: string;
  leaseEpoch: number;
  attemptId: string;
  stageKey: string;
  reason: string;
  requirement: CompletionRequirement | null;
  missingHandoffKeys: string[];
}

/**
 * Thrown inside the settlement transaction once the run and stage are known to be the reporter's.
 * The message stays the bare code, so the caller's answer is unchanged; the facts are what the
 * card is told after the transaction has rolled back.
 */
export class CheckpointRuleRefusal extends Error {
  constructor(
    readonly code: CheckpointRuleRefusalCode,
    readonly facts: CheckpointRefusalFacts,
  ) {
    super(code);
  }
}

/** The handoff keys a completion rule names that the settlement left out or blank. */
export function missingHandoffKeys(requirement: CompletionRequirement | null, handoff: Record<string, string>): string[] {
  return (requirement?.handoff ?? []).filter((key) => {
    // An inherited name (`toString`) is not a string, so it reads as missing.
    const value: unknown = handoff[key];
    return typeof value !== 'string' || value.trim() === '';
  });
}

/**
 * The refusal, on the card's replay, as an `error` activity. Nothing else changes: the run keeps
 * working and the card stays in its stage. Written after the rollback, so it is the only write.
 *
 * Once per distinct refusal: a reporter retrying the same body (or another body refused for the
 * same reason) on the same run and attempt finds the activity already there.
 */
export function recordCheckpointRefusal(board: Pick<BoardContext, 'sql' | 'now' | 'emit'>, refusal: CheckpointRuleRefusal): boolean {
  const f = refusal.facts;
  const detail = JSON.stringify({
    parameter: f.requirement,
    result: { met: false, code: refusal.code, reason: f.reason, missingHandoffKeys: f.missingHandoffKeys },
    signal: null,
    checkpoint: { runId: f.runId, leaseEpoch: f.leaseEpoch, attemptId: f.attemptId, stageKey: f.stageKey },
  });
  const seen = board.sql
    .exec(
      `SELECT 1 FROM activities WHERE run_id = ? AND card_id = ? AND type = 'error' AND detail_json = ? LIMIT 1`,
      f.runId,
      f.cardId,
      detail,
    )
    .toArray();
  if (seen.length) return false;
  const body =
    `The board refused this run's checkpoint settlement (${refusal.code}): ${f.reason}. ` +
    `The card stays in this stage; the run (attempt ${f.attemptId}) is not finished.`;
  board.sql.exec(
    `INSERT INTO activities (run_id, card_id, type, ephemeral, body, action, detail_json, ts)
     VALUES (?, ?, 'error', 0, ?, NULL, ?, ?)`,
    f.runId,
    f.cardId,
    body,
    detail,
    board.now(),
  );
  board.emit('activity', { runId: f.runId, cardId: f.cardId, activityType: 'error' });
  return true;
}
