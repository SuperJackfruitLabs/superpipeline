import { runInDurableObject } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import type { BoardDO, BoardInit } from '../src/board/board-do';
import type { JsonValue } from '../src/json';
import { freshBoard } from './helpers/board';

/**
 * A card a person moves into a stage carries the upstream handoff, not the stage's own old one.
 *
 * The production case: `integrate` settled with a commit and a branch, `pull-request` could not
 * open the pull request and completed with `pr: "not opened"`, and the card went on to
 * `signed-off`. A person moved it back to `pull-request` to retry, and the retry was handed
 * `pr: "not opened"` as its input, because a move never touched the card's handoff.
 */
const STAGES: BoardInit['stages'] = [
  { key: 'build', name: 'Build', order: 0, ownerKind: 'capability', owner: 'build' },
  { key: 'integrate', name: 'Integrate', order: 1, ownerKind: 'capability', owner: 'integrate' },
  { key: 'pull-request', name: 'Pull request', order: 2, ownerKind: 'capability', owner: 'pr' },
  { key: 'signed-off', name: 'Signed off', order: 3, ownerKind: 'human', gate: 'approval' },
];

const BUILT = { summary: 'built', commit: 'aaa111' };
const INTEGRATED = { summary: 'integrated', commit: 'ec89837', branch: 'card/x', verdict: 'safe' };
const NOT_OPENED = { summary: 'could not open the pull request', pr: 'not opened', verdict: 'safe' };

async function run(board: BoardDO, capability: string, handoff: JsonValue): Promise<unknown> {
  const claim = await board.claim({ agentId: `agt_${capability}`, capabilities: [capability] });
  if (!claim.claimed) throw new Error(`expected a ${capability} claim`);
  await board.complete({ runId: claim.runId, leaseEpoch: claim.leaseEpoch, handoff });
  return claim.handoff;
}

async function claimHandoff(board: BoardDO, capability: string): Promise<unknown> {
  const claim = await board.claim({ agentId: `agt_${capability}`, capabilities: [capability] });
  if (!claim.claimed) throw new Error(`expected a ${capability} claim`);
  return claim.handoff;
}

async function throughPullRequest(board: BoardDO, id: string): Promise<string> {
  await board.init({ id, tenantId: 'tnt_a', name: 'H', stages: STAGES });
  const c = await board.createCard({ title: 'Ship it', ownerUserId: 'usr_a' });
  if (!c.ok) throw new Error('card');
  await run(board, 'build', BUILT);
  await run(board, 'integrate', INTEGRATED);
  await run(board, 'pr', NOT_OPENED);
  const view = await board.getCardView(c.value.id);
  if (!view.ok || view.value.currentStageKey !== 'signed-off') throw new Error('expected the card in signed-off');
  return c.value.id;
}

describe('a card moved into a stage carries the most recent settled handoff upstream of it', () => {
  it('moved back into the stage that produced its handoff, it carries the stage before', async () => {
    await runInDurableObject(freshBoard(), async (board: BoardDO) => {
      const cardId = await throughPullRequest(board, 'brd_h1');
      const moved = await board.moveCard(cardId, 'pull-request', 'usr_a');
      if (!moved.ok) throw new Error(moved.message);

      expect(await claimHandoff(board, 'pr')).toEqual(INTEGRATED);
    });
  });

  it('the run context reads the same upstream handoff', async () => {
    await runInDurableObject(freshBoard(), async (board: BoardDO) => {
      const cardId = await throughPullRequest(board, 'brd_h2');
      await board.moveCard(cardId, 'pull-request', 'usr_a');
      const claim = await board.claim({ agentId: 'agt_pr', capabilities: ['pr'] });
      if (!claim.claimed) throw new Error('claim');
      const ctx = await board.getRunContext({ runId: claim.runId, agentId: 'agt_pr' });
      if (!ctx.ok) throw new Error(ctx.message);
      expect(ctx.value.handoff).toEqual(INTEGRATED);
    });
  });

  it('moved further back, it carries the handoff of the stage before that one', async () => {
    await runInDurableObject(freshBoard(), async (board: BoardDO) => {
      const cardId = await throughPullRequest(board, 'brd_h3');
      await board.moveCard(cardId, 'integrate', 'usr_a');
      expect(await claimHandoff(board, 'integrate')).toEqual(BUILT);
    });
  });

  it('moved to the first stage, it carries no handoff, as a new card does', async () => {
    await runInDurableObject(freshBoard(), async (board: BoardDO) => {
      const cardId = await throughPullRequest(board, 'brd_h4');
      await board.moveCard(cardId, 'build', 'usr_a');
      expect(await claimHandoff(board, 'build')).toBeNull();
    });
  });

  it('round the loop again, the most recent upstream work wins over an older nearer stage', async () => {
    await runInDurableObject(freshBoard(), async (board: BoardDO) => {
      const cardId = await throughPullRequest(board, 'brd_h5');
      await board.moveCard(cardId, 'build', 'usr_a');
      const rebuilt = { summary: 'rebuilt', commit: 'bbb222' };
      await run(board, 'build', rebuilt);
      // Integrate has not run again: skipping it carries the rebuild, not integrate's first answer.
      await board.moveCard(cardId, 'pull-request', 'usr_a');
      expect(await claimHandoff(board, 'pr')).toEqual(rebuilt);
    });
  });

  it("a judge's changes-needed is not a settled handoff, and its return still carries the findings", async () => {
    const judged: BoardInit['stages'] = [
      { key: 'build', name: 'Build', order: 0, ownerKind: 'capability', owner: 'build' },
      { key: 'judge', name: 'Judge', order: 1, ownerKind: 'capability', owner: 'judge', returnStage: 'build' },
      { key: 'ship', name: 'Ship', order: 2, ownerKind: 'capability', owner: 'ship' },
    ];
    await runInDurableObject(freshBoard(), async (board: BoardDO) => {
      await board.init({ id: 'brd_h6', tenantId: 'tnt_a', name: 'H', stages: judged });
      const c = await board.createCard({ title: 'Judge it', ownerUserId: 'usr_a' });
      if (!c.ok) throw new Error('card');
      await run(board, 'build', BUILT);
      const judge = await board.claim({ agentId: 'agt_judge', capabilities: ['judge'] });
      if (!judge.claimed) throw new Error('judge claim');
      await board.complete({ runId: judge.runId, leaseEpoch: judge.leaseEpoch, outcome: 'changes-needed', findings: 'Add a test.', handoff: { summary: 'not yet' } });

      // The return is untouched: the fixer gets the judge's findings.
      const back = await board.getCardView(c.value.id);
      if (!back.ok) throw new Error('read');
      expect(back.value.currentStageKey).toBe('build');
      const fixer = await board.claim({ agentId: 'agt_build', capabilities: ['build'] });
      if (!fixer.claimed) throw new Error('fixer claim');
      expect(fixer.handoff).toMatchObject({ findings: 'Add a test.', returnedFrom: 'judge' });
      await board.release({ runId: fixer.runId, leaseEpoch: fixer.leaseEpoch, reason: 'person takes over' });

      // A person moving it past the judge carries the build's settled work, not the judge's verdict.
      await board.moveCard(c.value.id, 'ship', 'usr_a');
      expect(await claimHandoff(board, 'ship')).toEqual(BUILT);
    });
  });
});
