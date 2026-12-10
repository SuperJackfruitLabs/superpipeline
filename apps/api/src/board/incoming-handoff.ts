import type { BoardContext } from './context';
import type { StageDef } from './model';

/**
 * The handoff a card carries into a stage a person moves it to.
 *
 * `cards.handoff_json` is the live input the next claim and the run context read, and every
 * completion overwrites it. A move used to leave it alone, so a card moved back into a stage
 * carried that stage's own superseded output as its input: a pull-request stage retried after it
 * reported "not opened" was handed "not opened", not the commit and branch the stage before it
 * settled.
 *
 * The rule: the handoff of the card's most recent SETTLED run at a stage ordered before the target.
 * Settled means the run completed and its completion advanced the card: outcome `completed`, and
 * no routed outcome other than `pass` (a judge's `changes-needed` or a `needs-person` completes the
 * run but sends the card back or stops it, so its handoff was never anyone's input downstream). A
 * refused completion is `blocked` and does not count. Most recent rather than nearest stage: when
 * the card has been round the loop again, the latest upstream work is what a normal advance would
 * have carried. With no settled run upstream (the first stage, or a card that never ran) the stage
 * starts with no handoff, as a new card does.
 *
 * A move is the only path that uses this. The paths that route work back with findings (a judge's
 * return, a reviewer's request-changes, a resume) write their own handoff on purpose.
 */
export function upstreamHandoffJson(sql: BoardContext['sql'], stages: readonly StageDef[], cardId: string, toStageKey: string): string | null {
  const at = stages.findIndex((s) => s.key === toStageKey);
  const before = at === -1 ? [] : stages.slice(0, at).map((s) => s.key);
  if (before.length === 0) return null;
  const row = sql
    .exec(
      `SELECT handoff_json FROM runs
        WHERE card_id = ? AND outcome = 'completed'
          AND stage_key IN (${before.map(() => '?').join(', ')})
          AND COALESCE(json_extract(completion, '$.outcome'), 'pass') = 'pass'
        ORDER BY ended_at DESC, rowid DESC LIMIT 1`,
      cardId,
      ...before,
    )
    .toArray()[0];
  return typeof row?.handoff_json === 'string' ? row.handoff_json : null;
}
