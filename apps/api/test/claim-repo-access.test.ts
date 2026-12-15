/**
 * Workspace access at the claim: with `REPO_ACCESS` on, a bench claim asks the workspace whether the
 * claiming agent may propose on every repository the claim would hand out, and the board acts on
 * the answer (plan 6, Review Focus 1, 2, 3 and 5). The workspace is faked (helpers/repo-access.ts).
 */
import { initPrivateCheckpointBoard } from './helpers/checkpoint-policy';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { BoardDO, type StageDef } from '../src/board/board-do';
import type { BoardContext } from '../src/board/context';
import { parseCheckpointPolicy } from '../src/board/checkpoint-proposal';
import { parseCardCheckpointPolicy } from '../src/board/checkpoint-selection';
import { allowExcept, hangs, withAccounts, type Answer } from './helpers/repo-access';
import vectors from './fixtures/checkpoint-settlement/selection.json';

const V1 = 'superpipeline.checkpoint-claim.v1';
const V2 = 'superpipeline.checkpoint-claim.v2';
const AGENT = 'agt_example';
const PRINCIPAL = 'prn_0123456789abcdef0a01';
const OTHER = 'prn_0123456789abcdef0b02';
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const chooses = parseCardCheckpointPolicy(encode(vectors.stages.chooses));
const fixed = parseCheckpointPolicy(encode(vectors.stages.fixed));
const claimant = { agentId: AGENT, capabilities: ['code'], checkpointProtocol: V1, checkpointProtocols: [V1, V2], principalId: PRINCIPAL };

const choosing: StageDef = { key: 'build', name: 'Build', order: 0, ownerKind: 'capability', owner: 'code', cardCheckpointPolicy: chooses };
const fixedStage: StageDef = { key: 'build', name: 'Build', order: 0, ownerKind: 'capability', owner: 'code', checkpointPolicy: fixed };
const ops: StageDef = { key: 'ops', name: 'Ops', order: 1, ownerKind: 'capability', owner: 'ops' };
const ship: StageDef = { key: 'ship', name: 'Ship', order: 2, ownerKind: 'human' };

type Choice = { repositories: string[]; primaryRepository?: string };
interface Kind { name: string; stage: StageDef; card: Choice | undefined; asked: Array<{ system: string; path: string }>; refuse: string }
const TWO: Choice = { repositories: ['api', 'docs'], primaryRepository: 'docs' };
/** Each kind of bench stage, the card it holds and the repositories a claim of it hands out. */
const KINDS: Kind[] = [
  { name: 'a stage whose cards choose', stage: choosing, card: TWO,
    asked: [{ system: 'forge', path: 'example/api' }, { system: 'github', path: 'example/docs' }], refuse: 'github:example/docs' },
  { name: 'a stage with a fixed policy', stage: fixedStage, card: undefined,
    asked: [{ system: 'forge', path: 'example/api' }, { system: 'forge', path: 'example/app' }], refuse: 'forge:example/app' },
];

let serial = 0;
interface Fixture { board: BoardDO; state: DurableObjectState; context: BoardContext; cardId: string }
async function fixture(stages: StageDef[], repositories: Choice | undefined, check: (f: Fixture) => Promise<void>) {
  const id = `brd_repoaccess${serial++}`;
  await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(id)), async (board, state) => {
    if (!(board instanceof BoardDO)) throw new Error('expected BoardDO');
    await initPrivateCheckpointBoard(board, { id, tenantId: 'tnt_repoaccess', name: 'Access', stages });
    const context: BoardContext = Reflect.get(board, 'board');
    const made = await board.createCard({ title: 'Write it', ownerUserId: 'usr_a', stageKey: 'build', ...(repositories ? { repositories } : {}) });
    if (!made.ok) throw new Error(made.message);
    try { await check({ board, state, context, cardId: made.value.id }); } finally { await state.storage.deleteAlarm(); }
  });
}
const runs = (state: DurableObjectState) => state.storage.sql.exec('SELECT * FROM runs').toArray();
const blocked = (state: DurableObjectState) =>
  state.storage.sql.exec(`SELECT payload_json FROM events WHERE type = 'card.blocked'`).toArray().map((r): unknown => (typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : null));
const stateOf = (state: DurableObjectState, cardId: string) => state.storage.sql.exec('SELECT state FROM cards WHERE id = ?', cardId).one().state;

describe.each(KINDS)('enforce on $name', ({ stage, card, asked, refuse }) => {
  it('allowed: claimed, asking about exactly the repositories handed out', () => withAccounts('enforce', (fake) =>
    fixture([stage, ship], card, async ({ board }) => {
      expect(await board.claim(claimant)).toMatchObject({
        claimed: true, ...(card ? { checkpointClaim: { selection: { repositories: ['api', 'docs'] } } } : {}),
      });
      expect(fake.questions).toEqual([{ subject: PRINCIPAL, verb: 'propose', resources: asked }]);
    })));

  it('refused: access_denied, parked for a person with the words, one card.blocked', () => withAccounts('enforce', (fake) =>
    fixture([stage, ship], card, async ({ board, state, cardId }) => {
      fake.answer = allowExcept([refuse]);
      const words = `${AGENT} may not propose on ${refuse} in this workspace (no-grant)`;
      expect(await board.claim(claimant)).toEqual({ claimed: false, reason: 'access_denied' });
      expect(await board.getCardView(cardId)).toMatchObject({ ok: true, value: { state: 'input-required', needsHuman: { reason: 'not-authorised', detail: words } } });
      expect(blocked(state)).toEqual([{ cardId, reason: words }]);
      expect(runs(state)).toEqual([]);
    })));

  it('the workspace never answers: access_unavailable, the card untouched, and a later claim succeeds', () => withAccounts('enforce', (fake) =>
    fixture([stage, ship], card, async ({ board, state, cardId }) => {
      fake.answer = hangs;
      const before = state.storage.sql.exec('SELECT * FROM cards WHERE id = ?', cardId).one();
      expect(await board.claim(claimant)).toEqual({ claimed: false, reason: 'access_unavailable' });
      expect(state.storage.sql.exec('SELECT * FROM cards WHERE id = ?', cardId).one()).toEqual(before);
      expect(stateOf(state, cardId)).toBe('submitted');
      expect(runs(state)).toEqual([]);
      expect(blocked(state)).toEqual([]);
      fake.answer = allowExcept();
      expect(await board.claim(claimant)).toMatchObject({ claimed: true });
    })), 20_000);

  it('shadow, refused: claimed', () => withAccounts('shadow', (fake) =>
    fixture([stage, ship], card, async ({ board }) => {
      fake.answer = allowExcept([refuse]);
      expect(await board.claim(claimant)).toMatchObject({ claimed: true });
      expect(fake.questions).toHaveLength(1);
    })));
});

describe('enforce, the edges', () => {
  it('a claimant linked to no workspace principal: access_denied, parked, nothing asked', () => withAccounts('enforce', (fake) =>
    fixture([choosing, ship], { repositories: ['api'] }, async ({ board, state, cardId }) => {
      // No principalId supplied and no catalog row: the lookup finds no external_id.
      const { principalId: _unused, ...unlinked } = claimant;
      expect(await board.claim(unlinked)).toEqual({ claimed: false, reason: 'access_denied' });
      expect(await board.getCardView(cardId)).toMatchObject({ ok: true, value: {
        state: 'input-required',
        needsHuman: { reason: 'not-authorised', detail: `${AGENT} is not linked to a workspace principal, so the workspace cannot say whether it may propose on forge:example/api` },
      } });
      expect(fake.urls).toEqual([]);
      expect(runs(state)).toEqual([]);
    })));

  it('the card\'s repositories edited while the workspace answers: no_matching_card, no run', () => withAccounts('enforce', (fake) =>
    fixture([choosing, ship], TWO, async ({ board, state, cardId }) => {
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const answer: Answer = async (q, signal) => { await gate; return allowExcept()(q, signal); };
      fake.answer = answer;
      const pending = board.claim(claimant);
      while (fake.questions.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      expect(await board.updateCard(cardId, { repositories: { repositories: ['api'] } })).toMatchObject({ ok: true });
      release?.();
      expect(await pending).toEqual({ claimed: false, reason: 'no_matching_card' });
      expect(runs(state)).toEqual([]);
      expect(fake.questions[0]?.resources).toEqual([{ system: 'forge', path: 'example/api' }, { system: 'github', path: 'example/docs' }]);
    })));

  it('an unknown mode (`on`): every bench claim access_unavailable, an ordinary card still claimable', () => withAccounts('on', (fake) =>
    fixture([choosing, ops, ship], { repositories: ['api'] }, async ({ board, state, cardId }) => {
      const ordinary = await board.createCard({ title: 'Ordinary', ownerUserId: 'usr_a', stageKey: 'ops' });
      if (!ordinary.ok) throw new Error(ordinary.message);
      expect(await board.claim(claimant)).toEqual({ claimed: false, reason: 'access_unavailable' });
      expect(stateOf(state, cardId)).toBe('submitted');
      expect(await board.claim({ agentId: 'agt_ops', capabilities: ['ops'] })).toMatchObject({ claimed: true, card: { id: ordinary.value.id } });
      expect(fake.urls).toEqual([]);
    })));

  it('off: a bench claim asks nothing', () => withAccounts('off', (fake) =>
    fixture([choosing, ship], { repositories: ['api'] }, async ({ board }) => {
      expect(await board.claim(claimant)).toMatchObject({ claimed: true });
      expect(fake.urls).toEqual([]);
    })));
});

const candidate = (agentId: string, principalId: string) => ({
  agentId, name: agentId, capabilities: ['code'], checkpointProtocol: V1, checkpointProtocols: [V1, V2], principalId,
});

describe('eligibility under enforce', () => {
  it('one allowed and one refused candidate; nothing parked', () => withAccounts('enforce', (fake) =>
    fixture([choosing, ship], TWO, async ({ board, state, cardId }) => {
      fake.answer = (q, signal) => (q.subject === OTHER ? allowExcept(['github:example/docs']) : allowExcept())(q, signal);
      const read = await board.cardEligibility({ cardId, agents: [candidate(AGENT, PRINCIPAL), candidate('agt_other', OTHER)] });
      if (!read.ok) throw new Error(read.message);
      expect(read.value.agents.map((a) => [a.agentId, a.reasons])).toEqual([[AGENT, []], ['agt_other', ['access_denied']]]);
      expect(stateOf(state, cardId)).toBe('submitted');
      expect(blocked(state)).toEqual([]);
    })));

  it('the workspace down: access_unavailable for each candidate', () => withAccounts('enforce', (fake) =>
    fixture([choosing, ship], { repositories: ['api'] }, async ({ board, cardId }) => {
      fake.answer = () => new Response(null, { status: 503 });
      const read = await board.cardEligibility({ cardId, agents: [candidate(AGENT, PRINCIPAL)] });
      if (!read.ok) throw new Error(read.message);
      expect(read.value.agents[0]?.reasons).toEqual(['access_unavailable']);
    })));
});
