// apps/web/src/lib/components/inbox/inbox-access.svelte.test.ts
// @vitest-environment jsdom
/**
 * Access requests in the Inbox, on the realistic workspace: the group heads Needs you across every
 * board in scope, a board whose read fails leaves the rest of the Inbox as it was, Grant and Deny
 * answer exactly the request shown, a cut preview cannot be granted, and the board's refusal shows on
 * the row in plain words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import type * as Api from '$lib/api';
import type * as AccessApi from '$lib/api/access-requests';
import type { BoardSnapshot, StaleCard } from '$lib/api';
import { realisticAccessRequests, realisticWorkspace, REALISTIC_BOARD_IDS, REALISTIC_NOW_MS } from '$lib/fixtures/realistic';

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string): MediaQueryList => ({ matches: false, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
});

type ApiFn = (...args: never[]) => Promise<unknown>;
const api = vi.hoisted(() => ({
  getBoard: vi.fn<ApiFn>(), getNotifications: vi.fn<ApiFn>(), getUsage: vi.fn<ApiFn>(),
  openBoardSocket: vi.fn<(boardId: string, onEvent: (e: unknown) => void) => unknown>(),
}));
const access = vi.hoisted(() => ({
  getPendingAccessRequests: vi.fn<(boardId: string) => Promise<unknown[]>>(),
  answerAccessRequest: vi.fn<(boardId: string, id: string, body: unknown) => Promise<Response>>(),
}));
api.openBoardSocket.mockImplementation(() => Object.assign(new EventTarget(), { close() {} }));
vi.mock('$lib/api', async (orig) => ({ ...(await orig<typeof Api>()), ...api }));
vi.mock('$lib/api/access-requests', async (orig) => ({ ...(await orig<typeof AccessApi>()), ...access }));
vi.mock('$app/navigation', () => ({ goto: vi.fn<() => Promise<void>>() }));

import { app } from '$lib/stores/app.svelte';
import { liveUpdates } from '$lib/live/live-updates.svelte';
import { rawMachineText, repeatedParagraphs } from '$lib/composition/guards';
import { renderInVibes, type VibeRoots } from '$lib/composition/render-vibes';
import { VIBES } from '@superjackfruitlabs/vibekit-ui';
import { FIGURE_HEADLINE_VIBES } from '$lib/vibe-sets';
import { InboxStore } from './inbox-model.svelte';
import { inboxScope } from './inbox-scope.svelte';
import InboxPage from './InboxPage.svelte';

const world = realisticWorkspace();
const requests = realisticAccessRequests();
const P = REALISTIC_BOARD_IDS.planning;
const D = REALISTIC_BOARD_IDS.devex;
const M = REALISTIC_BOARD_IDS.marketing;
const [KAI] = requests[P];
const [CUT] = requests[D];
const broker = { ...KAI, approvalRequestId: 'apr_rl_broker', approvalSubject: { ...KAI.approvalSubject, id: 'stk_req_1', schema: 'stk-capability/v1' } };
const stale = (boardId: string, i: number): StaleCard => ({
  boardId, boardName: '', cardId: `card_${boardId}_${i}`, title: '', ownerUserId: '', stageKey: '', stageName: '', state: 'submitted',
  why: { kind: 'no-owner' }, summary: null, since: '', ageHours: 0, next: '',
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let stop: (() => void) | null = null;
let roots: VibeRoots | null = null;

const settle = async () => { for (let i = 0; i < 5; i++) { await tick(); await Promise.resolve(); } flushSync(); };
async function page() {
  let store!: InboxStore;
  stop = $effect.root(() => { store = new InboxStore(); });
  await waitFor(() => expect(store.loading).toBe(false), { timeout: 2_000 });
  await settle();
  const { container } = render(InboxPage, { store, filters: store.filters, live: liveUpdates });
  await settle();
  return { store, container };
}
const one = (root: Element, sel: string): HTMLElement => {
  const el = root.querySelector<HTMLElement>(sel);
  if (!el) throw new Error(`nothing matches ${sel}`);
  return el;
};
const accessRow = (root: Element, id: string): HTMLElement => {
  const el = root.querySelector<HTMLElement>(`[data-access-row="${id}"]`);
  if (!el) throw new Error(`no access row ${id}`);
  return el;
};
const groupTitles = (root: Element) => [...root.querySelectorAll('.ib-group .vk-sectionheader__title')].map((h) => h.textContent);
const CARD_GROUPS = ['Review', 'Answer', 'Resume a stopped agent', 'Over budget', 'Nobody works these stages'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(REALISTIC_NOW_MS);
  const boards: Record<string, BoardSnapshot> = Object.fromEntries(world.boards.map((b) => [b.boardId ?? '', b]));
  api.getBoard.mockImplementation(async (id: string) => boards[id]);
  api.getNotifications.mockImplementation(async (id: string) => world.notifications[id] ?? []);
  api.getUsage.mockImplementation(async (id: string) => world.usage[id]);
  // Planning answers its request (and a broker approval the module's filter already dropped is never
  // returned by the real read; the mock answers access requests only, as the read does). Developer
  // Experience answers its cut request; Marketing's read fails.
  access.getPendingAccessRequests.mockImplementation(async (id: string) => {
    if (id === M) throw new Error('getPendingAccessRequests failed (500)');
    return requests[id] ?? [];
  });
  app.boards = world.boards.map((b) => ({ id: b.boardId ?? '', name: b.name ?? '', cardCount: b.cards.length, needsYouCount: 0, lastActivityAt: null }));
  const counts = { [P]: 13, [D]: 3, [M]: 2 };
  app.attention = Object.entries(counts).flatMap(([boardId, n]) => Array.from({ length: n }, (_, i) => stale(boardId, i)));
  app.agents = world.agents;
  app.boardId = '';
  app.board = null;
  app.boardsLoaded = true;
  app.boardsFailed = false;
  app.attentionSettled = true;
  liveUpdates.resume();
});
afterEach(() => {
  vi.useRealTimers();
  roots?.unmount();
  roots = null;
  cleanup();
  stop?.();
  stop = null;
  inboxScope.choose(null);
  app.boards = [];
  app.attention = [];
  vi.clearAllMocks();
});

/** A store that has counted every board, for the four-vibe render. */
async function counted(): Promise<InboxStore> {
  let store!: InboxStore;
  stop = $effect.root(() => { store = new InboxStore(); });
  await waitFor(() => expect(store.loading).toBe(false), { timeout: 2_000 });
  await settle();
  return store;
}
const headText = (root: Element) => (root.querySelector('.ib-head')?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('the Inbox headline with access requests waiting', () => {
  it('when only access requests wait, every vibe says how many, never "nothing"', async () => {
    // Every board with nothing on it that needs a person: no cards, gates or questions.
    api.getBoard.mockImplementation(async (id: string) => ({ ...world.boards.find((b) => b.boardId === id), cards: [], gates: [], elicitations: [] }));
    access.getPendingAccessRequests.mockImplementation(async (id: string) => requests[id] ?? []);
    app.attention = [];
    const store = await counted();
    roots = await renderInVibes(InboxPage, { store, filters: store.filters, live: liveUpdates });
    const r = roots;
    const said = Object.fromEntries(VIBES.map((v) => {
      const head = headText(r[v]);
      return [v, {
        nothing: /nothing (needs|is waiting on) you/i.test(head) || (r[v].querySelector('.ib-needs')?.textContent ?? '').includes('Nothing is waiting on you.'),
        lede: head.includes('Two access requests. Nothing is running.'),
        // Studio and Console set the count as their figure, in words beside it; the others say it as the h1.
        count: FIGURE_HEADLINE_VIBES.has(v) ? head.includes('Two access requests need you.') && /(^|\D)2(\D|$)/.test(head) : (r[v].querySelector('.ib-head h1')?.textContent ?? '').endsWith('2 access requests need you.'),
      }];
    }));
    expect(said).toEqual(Object.fromEntries(VIBES.map((v) => [v, { nothing: false, lede: true, count: true }])));
  });

  it('when cards and access requests both wait, the headline counts the cards and its lede names the requests', async () => {
    const store = await counted();
    roots = await renderInVibes(InboxPage, { store, filters: store.filters, live: liveUpdates });
    const r = roots;
    const said = Object.fromEntries(VIBES.map((v) => {
      const head = headText(r[v]);
      return [v, { cards: /18 cards want you\.|Eighteen cards want you\./.test(head), lede: head.includes('Two access requests, one review, one question') }];
    }));
    expect(said).toEqual(Object.fromEntries(VIBES.map((v) => [v, { cards: true, lede: true }])));
  });
});

describe('Access requests in the Inbox', () => {
  it('head Needs you across every board in scope; a board whose read failed leaves the rest as it was', async () => {
    const { container } = await page();
    expect(access.getPendingAccessRequests.mock.calls.map(([id]) => id).toSorted()).toEqual([D, M, P].toSorted());
    expect(groupTitles(container)).toEqual(['Access requests', ...CARD_GROUPS]);
    const group = one(container, '#ib-g-access');
    expect(group.textContent).toContain('2 requests');
    expect([...group.querySelectorAll('[data-access-row]')].map((r) => r.getAttribute('data-access-row'))).toEqual(['apr_rl_access_1', 'apr_rl_access_2']);
    const kai = accessRow(container, 'apr_rl_access_1');
    expect(kai.querySelector('h4')?.textContent).toBe('coder-kai wants read on acme/estate (github) for 1 hour');
    expect(kai.textContent).toContain('Planning & Roadmap');
    expect(kai.textContent).toContain('Card “plan 7 proof 4”');
    expect(kai.textContent).toMatch(/decide by tomorrow, \d\d:\d\d/);
    // Every preview block, verbatim, behind the disclosure.
    const details = one(kai, 'details');
    expect(details.querySelector('summary')?.textContent).toBe('Everything this grants');
    expect([...details.querySelectorAll('dt')].map((d) => d.textContent)).toEqual((KAI.approvalSubject.preview ?? []).map((b) => b.label));
    expect(details.textContent).toContain(KAI.approvalSubject.id);
    // The 18 cards still count, plus the two requests; nothing is said twice, no raw id outside a disclosure.
    expect(container.querySelector('[role="tab"]')?.textContent?.replace(/\s+/g, ' ')).toContain('Needs you20');
    expect(repeatedParagraphs(group)).toEqual([]);
    expect(rawMachineText(group)).toEqual([]);
  });

  it('do not render when nothing is asked, and never show a broker approval', async () => {
    access.getPendingAccessRequests.mockImplementation(async () => []);
    const { container } = await page();
    expect(container.querySelector('#ib-g-access')).toBeNull();
    expect(groupTitles(container)).toEqual(CARD_GROUPS);
    cleanup();
    stop?.();
    stop = null;
    // The real read's filter: a broker approval on the pending read is not an access request.
    const real = await vi.importActual<typeof AccessApi>('$lib/api/access-requests');
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, { elicitations: [KAI, broker, { elicitationId: 'eli_1', cardId: 'crd_1' }] }));
    await expect(real.getPendingAccessRequests(P)).resolves.toEqual([KAI]);
    expect(fetched).toHaveBeenCalledWith(`/v1/boards/${P}/elicitations/pending`, expect.anything());
    fetched.mockRestore();
  });

  it('Grant answers exactly the request shown and the row shows the outcome', async () => {
    access.answerAccessRequest.mockResolvedValue(json(200, { approvalRequest: { approvalRequestId: KAI.approvalRequestId, state: 'approved' } }));
    const { container } = await page();
    const kai = accessRow(container, 'apr_rl_access_1');
    const grant = within(kai).getByRole('button', { name: /^Grant: coder-kai wants read on acme\/estate/ });
    expect(grant.getAttribute('aria-disabled')).toBe('false');
    await fireEvent.click(grant);
    await settle();
    expect(access.answerAccessRequest).toHaveBeenCalledExactlyOnceWith(P, 'apr_rl_access_1', { option: 'allow_once', subject: { id: KAI.approvalSubject.id, digest: KAI.approvalSubject.digest } });
    await waitFor(() => expect(within(kai).getByRole('status').textContent).toBe('Granted.'));
    expect(within(kai).queryByRole('button')).toBeNull();
  });

  it('a cut preview cannot be granted (the row says why); Deny still answers it, bound to its subject', async () => {
    access.answerAccessRequest.mockResolvedValue(json(200, {}));
    const { container } = await page();
    const cut = accessRow(container, 'apr_rl_access_2');
    const grant = within(cut).getByRole('button', { name: /^Grant:/ });
    expect(grant.getAttribute('aria-disabled')).toBe('true');
    const why = container.querySelector(`#${grant.getAttribute('aria-describedby')}`);
    expect(why?.textContent).toMatch(/^Grant is off: not everything this request would grant could be shown/);
    await fireEvent.click(grant);
    await settle();
    expect(access.answerAccessRequest).not.toHaveBeenCalled();
    // The button itself is off: the click never reaches the store (which would refuse it too, with an alert).
    expect(within(cut).queryByRole('alert')).toBeNull();
    await fireEvent.click(within(cut).getByRole('button', { name: /^Deny:/ }));
    await settle();
    expect(access.answerAccessRequest).toHaveBeenCalledExactlyOnceWith(D, 'apr_rl_access_2', { option: 'deny', subject: { id: CUT.approvalSubject.id, digest: CUT.approvalSubject.digest } });
  });

  it('the board’s refusal shows on the row in plain words, and the row stays', async () => {
    access.answerAccessRequest.mockResolvedValue(json(403, { error: { code: 'WORKSPACE_ADMIN_REQUIRED', message: 'Only a workspace owner or admin can approve this request.' } }));
    const { container } = await page();
    const kai = accessRow(container, 'apr_rl_access_1');
    await fireEvent.click(within(kai).getByRole('button', { name: /^Grant:/ }));
    await waitFor(() => expect(within(kai).getByRole('alert').textContent).toBe('Only a workspace owner or admin can grant access. You can still deny it.'));
    expect(within(kai).getByRole('button', { name: /^Grant:/ }).getAttribute('aria-disabled')).toBe('false');
    expect(container.querySelector('[data-access-row="apr_rl_access_1"]')).not.toBeNull();
  });
});
