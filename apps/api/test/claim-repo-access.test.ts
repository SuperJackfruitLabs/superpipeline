/**
 * Workspace access at the claim: with `REPO_ACCESS` on, a bench claim asks the workspace whether the
 * claiming agent may propose on every repository the claim would hand out, and the board acts on
 * the answer (plan 6, Review Focus 1, 2, 3 and 5). The workspace is faked (helpers/repo-access.ts).
 */
import { initPrivateCheckpointBoard } from './helpers/checkpoint-policy';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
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
    fixture([stage, ship], card, async ({ board, state, cardId, context }) => {
      fake.answer = hangs;
      const before = state.storage.sql.exec('SELECT * FROM cards WHERE id = ?', cardId).one();
      expect(await board.claim(claimant)).toEqual({ claimed: false, reason: 'access_unavailable' });
      expect(state.storage.sql.exec('SELECT * FROM cards WHERE id = ?', cardId).one()).toEqual(before);
      expect(stateOf(state, cardId)).toBe('submitted');
      expect(runs(state)).toEqual([]);
      expect(blocked(state)).toEqual([]);
      // After an outage the workspace is not asked again for 5 s: inside it, refused at once.
      fake.answer = allowExcept();
      const t = Date.now();
      const clock = vi.spyOn(context, 'nowMs').mockReturnValue(t + 1_000);
      try {
        expect(await board.claim(claimant)).toEqual({ claimed: false, reason: 'access_unavailable' });
        expect(fake.questions).toHaveLength(1);
        clock.mockReturnValue(t + 6_000);
        expect(await board.claim(claimant)).toMatchObject({ claimed: true });
        expect(fake.questions).toHaveLength(2);
      } finally { clock.mockRestore(); }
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

/** Claim card one with the workspace allowing (cached), then card two 14 minutes later as `later` answers. */
async function fourteenMinutesLater(later: Answer): Promise<{ second: unknown; questions: number }> {
  let out = { second: undefined as unknown, questions: 0 };
  await withAccounts('enforce', (fake) => fixture([choosing, ship], TWO, async ({ board, context }) => {
    const made = await board.createCard({ title: 'Second', ownerUserId: 'usr_a', stageKey: 'build', repositories: TWO });
    if (!made.ok) throw new Error(made.message);
    const busy = { ...claimant, maxConcurrency: 2 };
    const t = Date.now();
    const clock = vi.spyOn(context, 'nowMs').mockReturnValue(t);
    try {
      const first = await board.claim(busy);
      if (!first.claimed) throw new Error('the first claim should succeed');
      fake.answer = later;
      clock.mockReturnValue(t + 14 * 60_000);
      out = { second: await board.claim(busy), questions: fake.questions.length };
    } finally { clock.mockRestore(); }
  }));
  return out;
}

describe('an older answer under enforce', () => {
  it('the workspace down 14 minutes after an allow: claimed on the older answer', async () => {
    expect(await fourteenMinutesLater(() => new Response(null, { status: 503 }))).toMatchObject({ second: { claimed: true }, questions: 2 });
  });
  it('the workspace refusing this board (423) 14 minutes after an allow: access_unavailable', async () => {
    expect(await fourteenMinutesLater(() => new Response(null, { status: 423 })))
      .toEqual({ second: { claimed: false, reason: 'access_unavailable' }, questions: 2 });
  });
});

describe('the refused repository, verbatim', () => {
  // Review Focus 4: a repository stored in lower case against a grant in another case is sent as
  // stored and refused visibly with its exact name, never re-cased and silently allowed.
  const lower = parseCheckpointPolicy(encode({
    ...vectors.stages.fixed,
    repositories: [{ name: 'api', provider: 'forge', repository: 'superjackfruitlabs/agentpod' }, ...vectors.stages.fixed.repositories.slice(1)],
  }));
  it('names forge:superjackfruitlabs/agentpod in the words', () => withAccounts('enforce', (fake) =>
    fixture([{ ...fixedStage, checkpointPolicy: lower }, ship], undefined, async ({ board, cardId }) => {
      fake.answer = allowExcept(['forge:superjackfruitlabs/agentpod']);
      expect(await board.claim(claimant)).toEqual({ claimed: false, reason: 'access_denied' });
      expect(fake.questions[0]?.resources[0]).toEqual({ system: 'forge', path: 'superjackfruitlabs/agentpod' });
      const view = await board.getCardView(cardId);
      expect(view).toMatchObject({ ok: true, value: { needsHuman: {
        detail: `${AGENT} may not propose on forge:superjackfruitlabs/agentpod in this workspace (no-grant)`,
      } } });
    })));
});

describe('eligibility, asking only whom it must', () => {
  it('the workspace down: one question for three linked candidates; a capability refusal is not asked about', () => withAccounts('enforce', (fake) =>
    fixture([choosing, ship], TWO, async ({ board, cardId }) => {
      fake.answer = () => new Response(null, { status: 503 });
      const read = await board.cardEligibility({ cardId, agents: [
        { ...candidate('agt_wrong', 'prn_0123456789abcdef0d04'), capabilities: ['ops'] },
        candidate(AGENT, PRINCIPAL), candidate('agt_other', OTHER), candidate('agt_third', 'prn_0123456789abcdef0c03'),
      ] });
      if (!read.ok) throw new Error(read.message);
      expect(read.value.agents.map((a) => [a.agentId, a.reasons])).toEqual([
        ['agt_wrong', ['capability_mismatch']],
        [AGENT, ['access_unavailable']], ['agt_other', ['access_unavailable']], ['agt_third', ['access_unavailable']],
      ]);
      expect(fake.questions).toHaveLength(1);
      expect(fake.questions[0]?.subject).toBe(PRINCIPAL);
    })));

  it('off: nothing asked, no access reason', () => withAccounts('off', (fake) =>
    fixture([choosing, ship], TWO, async ({ board, cardId }) => {
      const read = await board.cardEligibility({ cardId, agents: [candidate(AGENT, PRINCIPAL)] });
      if (!read.ok) throw new Error(read.message);
      expect(read.value.agents[0]?.reasons).toEqual([]);
      expect(fake.urls).toEqual([]);
    })));
});
