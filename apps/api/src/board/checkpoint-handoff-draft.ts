import { CompletionRequirement, evaluateCompletion, outcomeInputError, routeOutcome } from '@superpipeline/contract';
import type { JsonValue } from '../json';
import type { BoardContext } from './context';
import type { CardView, CompleteVerbInput, Result, Row, StageDef } from './model';
import type { HandoffDraft } from './views';
import { CIRCUIT_BREAKER_LIMIT } from './rules';

/**
 * What an agent on a checkpoint stage says it handed on, before its turn ends.
 *
 * On a checkpoint stage `complete` never settles the stage: the coordinator does, from the bench, once
 * the agent's turn has ended. So `complete` there RECORDS the agent's handoff and outcome against the
 * run instead, checked at once against the same rule the settlement will be checked against, so a
 * missing key is something the agent fixes in the same turn. The coordinator reads the draft from the
 * run (`GET runs/:runId`, `run.handoffDraft`) and carries it into the settlement it builds; the
 * settlement is checked again when it lands. Nothing here moves the card or ends the run.
 */
export type { HandoffDraft };

/** The settlement contract's handoff bounds (checkpoint-settlement.v1.json): a draft that fits them fits a settlement. */
const MAX_KEYS = 64;
const MAX_VALUE = 8192;
const KEY = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;

type DraftDeps = Pick<BoardContext, 'sql' | 'now' | 'mustGetCard' | 'getCardRow'>;

function handoffError(handoff: JsonValue | undefined): string | null {
  if (handoff === undefined || handoff === null) return null;
  if (typeof handoff !== 'object' || Array.isArray(handoff)) return 'the handoff must be an object of named text fields';
  const entries = Object.entries(handoff);
  if (entries.length > MAX_KEYS) return `the handoff has ${entries.length} fields; a checkpoint settlement carries at most ${MAX_KEYS}`;
  for (const [key, value] of entries) {
    if (!KEY.test(key)) return `handoff field "${key.slice(0, 80)}" is not a name a checkpoint settlement carries (a letter, then letters, digits, "-" or "_")`;
    if (typeof value !== 'string') return `handoff field "${key}" must be text`;
    if (value.length > MAX_VALUE) return `handoff field "${key}" is longer than ${MAX_VALUE} characters`;
  }
  return null;
}

const refused = (code: 'INVALID_CHECKPOINT' | 'INVALID_OUTCOME' | 'INVALID_COMPLETION_STATE' | 'COMPLETION_REQUIRED', message: string): Result<never> =>
  ({ ok: false, code, message });

/**
 * Record `input` as the run's handoff draft, or refuse it as the settlement would.
 *
 * The rule is the one `commitCheckpointCompletion` applies: the card's own completion rule over the
 * stage's, the handoff keys it names, and the outcome routed as the stage routes it. A rule's
 * `reference` is not checked here: the settlement links the bench's commits to the card before the rule
 * is read, so a reference the agent cannot add yet may be there by then.
 */
export function recordHandoffDraft(deps: DraftDeps, input: CompleteVerbInput, run: Row, card: CardView, stage: StageDef): Result<CardView & { handoffDraft: HandoffDraft }> {
  if (input.outcome === 'needs-person') return refused('INVALID_OUTCOME', 'a checkpoint stage records outcome "pass" or "changes-needed"');
  const badOutcome = outcomeInputError(input);
  if (badOutcome) return refused('INVALID_OUTCOME', badOutcome);
  if (input.findings !== undefined && input.findings.length > MAX_VALUE)
    return refused('INVALID_OUTCOME', `findings are at most ${MAX_VALUE} characters on a checkpoint stage`);
  const badHandoff = handoffError(input.handoff);
  if (badHandoff) return refused('INVALID_CHECKPOINT', badHandoff);
  const handoff: Record<string, string> = {};
  if (input.handoff && typeof input.handoff === 'object' && !Array.isArray(input.handoff))
    for (const [key, value] of Object.entries(input.handoff)) if (typeof value === 'string') handoff[key] = value;

  let requirement = stage.completion;
  if (card.spec && typeof card.spec === 'object' && !Array.isArray(card.spec) && card.spec.completion !== undefined) {
    const parsed = CompletionRequirement.safeParse(card.spec.completion);
    if (!parsed.success) return refused('INVALID_COMPLETION_STATE', "the card's own completion rule is not a valid completion requirement");
    requirement = parsed.data;
  }
  if (requirement) {
    const verdict = evaluateCompletion({ ...requirement, reference: undefined }, { handoff, references: [] });
    if (!verdict.met) return refused('COMPLETION_REQUIRED', verdict.reason ?? 'the completion requirement was not met');
  }
  const outcome = input.outcome ?? 'pass';
  const route = routeOutcome(
    { key: stage.key, ...(stage.returnStage ? { returnStage: stage.returnStage } : {}) },
    // A stage that judges the work refuses silence: an outcome the agent did not give is not a pass.
    { ...input, outcome: input.outcome },
    { returnsSoFar: Number(deps.getCardRow(card.id)?.auto_returns ?? 0), limit: CIRCUIT_BREAKER_LIMIT },
  );
  if (route.kind === 'refuse') return refused('INVALID_OUTCOME', route.reason);

  const draft: HandoffDraft = {
    leaseEpoch: Number(run.lease_epoch),
    handoff,
    outcome,
    ...(outcome === 'changes-needed' && input.findings !== undefined ? { findings: input.findings } : {}),
    recordedAt: deps.now(),
  };
  deps.sql.exec('UPDATE runs SET handoff_draft_json = ? WHERE id = ?', JSON.stringify(draft), run.id);
  return { ok: true, value: { ...deps.mustGetCard(card.id), handoffDraft: draft } };
}

/** The run's draft, when one was recorded under its current lease. */
export function readHandoffDraft(run: Row): HandoffDraft | null {
  const raw = run.handoff_draft_json;
  if (typeof raw !== 'string') return null;
  let draft: unknown;
  try {
    draft = JSON.parse(raw);
  } catch {
    return null;
  }
  return isDraft(draft) && draft.leaseEpoch === Number(run.lease_epoch) ? draft : null;
}

function isDraft(value: unknown): value is HandoffDraft {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v: Record<string, unknown> = { ...value };
  const handoff = v.handoff;
  return typeof v.leaseEpoch === 'number' && typeof v.recordedAt === 'string' &&
    (v.outcome === 'pass' || v.outcome === 'changes-needed') && (v.findings === undefined || typeof v.findings === 'string') &&
    typeof handoff === 'object' && handoff !== null && !Array.isArray(handoff) &&
    Object.values(handoff).every((text) => typeof text === 'string');
}
