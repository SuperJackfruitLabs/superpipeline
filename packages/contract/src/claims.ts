import { z } from 'zod';

/**
 * Why a claim handed out nothing, or why an agent is not eligible for a card.
 *
 * One vocabulary for both answers, because both come from one filter (`apps/api/src/board/claims.ts`):
 * a claim that returns `{claimed: false}` names the FIRST reason it met, and the eligibility read
 * names every reason that applies to each agent. The codes are stable; a client must tolerate a code
 * it does not know, since a later release may add more.
 *
 * Each code says something about this board, this card or the asking agent only — never about
 * another workspace.
 *
 * - `board_not_initialized` — the board does not exist (claim only).
 * - `board_over_budget` — the board reached its spending ceiling and hands out no new work.
 * - `concurrency_reached` — the agent already holds as many working runs on this board as it may.
 * - `capability_mismatch` — no stage (claim), or not this card's stage (eligibility), is one the
 *   agent can take: its capability, a `requires` set, or an agent-owned stage naming someone else.
 *   Capabilities include those the workspace's implication edges add.
 * - `no_matching_card` — the agent could take some stage, but no card there is ready (claim only).
 * - `grant_denied` — whoever queued the card may not dispatch this agent. On a claim the card is
 *   also parked for a person, as before.
 * - `card_not_ready` — the card is not waiting to be claimed: in progress, finished, waiting on a
 *   person, or archived (eligibility only).
 * - `card_held_back` — the card waits on an unresolved blocker or an open sub-task (eligibility only).
 * - `stage_not_agent_claimable` — the card's stage belongs to a person (eligibility only).
 * - `card_reserved` — the card is held for another agent until its reservation lapses
 *   (`CardReservation`). On a claim it is the reason only when nothing else was claimable: a held
 *   card is skipped, and the claimant gets the next card it may take.
 * - `placement_window` — the card became ready moments ago on a board opted into scheduling, and is
 *   held back from pull until its placement window ends (`PLACEMENT_WINDOW_SECONDS`), so the
 *   placement service can choose who takes it (claim only). Like `card_reserved`, it is the reason
 *   only when nothing else was claimable. The eligibility read does not count it against anyone: it
 *   reports the window's end as `placementWindowUntil` instead.
 * - `access_denied` — the workspace does not let the claimant propose on a repository the card
 *   writes to (a bench stage, with workspace access on). On a claim the card is also parked for a
 *   person, with words naming the agent and each refused repository.
 * - `access_unavailable` — the board could not get that answer: the workspace did not answer, or
 *   this deployment's workspace access is misconfigured. The card is left ready; a later claim asks
 *   again.
 */
export const ClaimReason = z.enum([
  'board_not_initialized',
  'board_over_budget',
  'concurrency_reached',
  'capability_mismatch',
  'no_matching_card',
  'grant_denied',
  'card_not_ready',
  'card_held_back',
  'stage_not_agent_claimable',
  'card_reserved',
  'placement_window',
  'access_denied',
  'access_unavailable',
]);
export type ClaimReason = z.infer<typeof ClaimReason>;

/**
 * A card held for one agent for a short while: a placement service chose that agent, and until
 * `reservedUntil` every other claimant passes the card over. It outranks priority for the agent it
 * is held for, expires on its own (an expired hold is no hold, and is never shown), applies only
 * at the stage it was made for, and is cleared when the card is claimed.
 *
 * - `agentId` — the agent the card is held for (`agt_…`).
 * - `reservedUntil` — when the hold lapses (ISO 8601).
 * - `decisionId` — the placement decision that asked for it, so a hold can be traced to its reason.
 * - `reservedBy` — the service principal that made it.
 */
export const CardReservation = z.object({
  agentId: z.string(),
  reservedUntil: z.string(),
  decisionId: z.string(),
  reservedBy: z.string(),
});
export type CardReservation = z.infer<typeof CardReservation>;

/** How long a hold may last, in seconds: short, because another idle agent waits it out. */
export const RESERVATION_TTL_SECONDS = { min: 10, max: 300, default: 60 } as const;

/**
 * A board's placement window, in seconds: how long a card that just became ready is held back from
 * pull, so a placement service can reserve it first. 0 is off, today's behaviour, and the default;
 * a placement service sets it when it opts the board in. Short, because when no reservation comes the
 * window simply ends and pull proceeds.
 */
export const PLACEMENT_WINDOW_SECONDS = { min: 0, max: 30 } as const;
