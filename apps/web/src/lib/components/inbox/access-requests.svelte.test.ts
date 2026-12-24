// apps/web/src/lib/components/inbox/access-requests.svelte.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AccessApi from '$lib/api/access-requests';
import { realisticAccessRequests, REALISTIC_BOARD_IDS } from '$lib/fixtures/realistic';

const answerAccessRequest = vi.hoisted(() => vi.fn<(boardId: string, id: string, body: unknown) => Promise<Response>>());
vi.mock('$lib/api/access-requests', async (orig) => ({ ...(await orig<typeof AccessApi>()), answerAccessRequest }));

import { AccessRequests, OUTCOME_MS } from './access-requests.svelte';
import { PREVIEW_CUT, UNREACHABLE } from './access-requests';

const P = REALISTIC_BOARD_IDS.planning;
const D = REALISTIC_BOARD_IDS.devex;
const M = REALISTIC_BOARD_IDS.marketing;
const fixture = realisticAccessRequests();
const [KAI] = fixture[P];
const [CUT] = fixture[D];
const ok = <T>(value: T): PromiseSettledResult<T> => ({ status: 'fulfilled', value });
const failed: PromiseSettledResult<never> = { status: 'rejected', reason: new Error('getPendingAccessRequests failed (500)') };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => answerAccessRequest.mockReset());

describe('AccessRequests', () => {
  it('one board’s failed read never touches another board, and keeps what that board showed', () => {
    const access = new AccessRequests(async () => {});
    access.apply(P, ok([KAI]));
    access.apply(D, ok([CUT]));
    access.apply(M, failed);
    expect(access.rows([P, D, M]).map((r) => r.request.approvalRequestId)).toEqual(['apr_rl_access_1', 'apr_rl_access_2']);
    access.apply(D, failed);
    expect(access.rows([P, D, M]).map((r) => [r.boardId, r.request.approvalRequestId])).toEqual([[P, 'apr_rl_access_1'], [D, 'apr_rl_access_2']]);
    // Only the boards in scope.
    expect(access.rows([D]).map((r) => r.boardId)).toEqual([D]);
  });

  it('a grant answers that board’s request, bound to the subject it was read with, shows the outcome, then leaves', async () => {
    answerAccessRequest.mockResolvedValue(json(200, { approvalRequest: { state: 'approved' } }));
    let release!: () => void;
    const wait = vi.fn<(ms: number) => Promise<void>>((ms) => { expect(ms).toBe(OUTCOME_MS); return new Promise<void>((r) => { release = r; }); });
    const reread = vi.fn<(boardId: string) => Promise<void>>(async (boardId) => { access.apply(boardId, ok([])); });
    const access: AccessRequests = new AccessRequests(reread, wait);
    access.apply(P, ok([KAI]));
    const [row] = access.rows([P]);
    const done = access.decide(row, 'grant');
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    expect(answerAccessRequest).toHaveBeenCalledExactlyOnceWith(P, 'apr_rl_access_1', { option: 'allow_once', subject: { id: KAI.approvalSubject.id, digest: KAI.approvalSubject.digest } });
    expect(access.outcome('apr_rl_access_1')).toBe('Granted.');
    // A live read that drops it meanwhile does not take the outcome away.
    access.apply(P, ok([]));
    expect(access.rows([P]).map((r) => r.request.approvalRequestId)).toEqual(['apr_rl_access_1']);
    release();
    await expect(done).resolves.toBe(true);
    expect(reread).toHaveBeenCalledWith(P);
    expect(access.rows([P])).toEqual([]);
  });

  it('a decided row leaves even when the read after it fails', async () => {
    answerAccessRequest.mockResolvedValue(json(200, {}));
    const access = new AccessRequests(async () => { throw new Error('offline'); }, async () => {});
    access.apply(D, ok([CUT]));
    await access.decide(access.rows([D])[0], 'deny');
    expect(answerAccessRequest).toHaveBeenCalledWith(D, 'apr_rl_access_2', { option: 'deny', subject: { id: CUT.approvalSubject.id, digest: CUT.approvalSubject.digest } });
    expect(access.rows([D])).toEqual([]);
  });

  it('never sends a grant of a cut preview, and says why on the row', async () => {
    const access = new AccessRequests(async () => {}, async () => {});
    access.apply(D, ok([CUT]));
    await expect(access.decide(access.rows([D])[0], 'grant')).resolves.toBe(false);
    expect(answerAccessRequest).not.toHaveBeenCalled();
    expect(access.errors['apr_rl_access_2']).toBe(PREVIEW_CUT);
  });

  it('shows a refusal in plain words and keeps the row; an unreachable board says so', async () => {
    const access = new AccessRequests(async () => {}, async () => {});
    access.apply(P, ok([KAI]));
    answerAccessRequest.mockResolvedValueOnce(json(403, { error: { code: 'WORKSPACE_ADMIN_REQUIRED', message: 'Only a workspace owner or admin can approve this request.' } }));
    await expect(access.decide(access.rows([P])[0], 'grant')).resolves.toBe(false);
    expect(access.errors['apr_rl_access_1']).toBe('Only a workspace owner or admin can grant access. You can still deny it.');
    expect(access.rows([P])).toHaveLength(1);
    expect(access.busy['apr_rl_access_1']).toBeUndefined();
    answerAccessRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await access.decide(access.rows([P])[0], 'deny');
    expect(access.errors['apr_rl_access_1']).toBe(UNREACHABLE);
    expect(access.outcome('apr_rl_access_1')).toBeNull();
  });
});
