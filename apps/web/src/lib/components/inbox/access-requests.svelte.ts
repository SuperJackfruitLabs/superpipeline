// apps/web/src/lib/components/inbox/access-requests.svelte.ts
/**
 * The access requests waiting on every board in the Inbox's scope. Each board's list is set from
 * that board's read (InboxStore reads it with the board, on the same first read, live re-reads and
 * after-action reads); a board whose read failed keeps what it showed, and never touches another
 * board's list. A decision answers exactly the request the person saw (`answerFor`); its outcome
 * shows on the row for a moment, then the board is read again and the row leaves. A refusal stays
 * on the row in plain words.
 */
import { answerAccessRequest, type PendingAccessRequest } from '$lib/api/access-requests';
import { answerFor, OUTCOME, refusalWords, UNREACHABLE, type AccessDecision } from './access-requests';

/** How long a decided row shows its outcome before it leaves. */
export const OUTCOME_MS = 2_500;

/** One request on the page: the request as read, and the board it waits on. */
export interface AccessRow { boardId: string; request: PendingAccessRequest }

export class AccessRequests {
  #byBoard = $state<Record<string, PendingAccessRequest[]>>({});
  /** Requests being answered now, by approval request id. */
  busy = $state<Record<string, AccessDecision>>({});
  /** The board's refusal, or why nothing was sent, by approval request id. */
  errors = $state<Record<string, string>>({});
  /** Decided rows still showing their outcome, by approval request id (kept even once a read drops them). */
  #decided = $state<Record<string, { row: AccessRow; outcome: string }>>({});
  #reread: (boardId: string) => Promise<void>;
  #wait: (ms: number) => Promise<void>;

  /** `reread` reads one board's requests again (and applies them); `wait` is the outcome's pause. */
  constructor(reread: (boardId: string) => Promise<void>, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {
    this.#reread = reread;
    this.#wait = wait;
  }

  /** Set one board's list from its read. A failed read keeps what the board showed. */
  apply(boardId: string, read: PromiseSettledResult<PendingAccessRequest[]>): void {
    if (read.status === 'fulfilled') this.#byBoard[boardId] = read.value;
  }

  /** Every request waiting on the boards in scope, with the ones just decided, oldest asked first. */
  rows(boardIds: readonly string[]): AccessRow[] {
    const live = boardIds.flatMap((boardId) => (this.#byBoard[boardId] ?? []).map((request) => ({ boardId, request })));
    const ids = new Set(live.map((r) => r.request.approvalRequestId));
    const scope = new Set(boardIds);
    const lingering = Object.values(this.#decided).map((d) => d.row).filter((r) => scope.has(r.boardId) && !ids.has(r.request.approvalRequestId));
    return [...live, ...lingering].toSorted((a, b) => (a.request.ts ?? '').localeCompare(b.request.ts ?? ''));
  }

  /** How many requests still wait on the boards in scope (a decided one showing its outcome does not). */
  waiting(boardIds: readonly string[]): number {
    return this.rows(boardIds).filter((r) => !this.#decided[r.request.approvalRequestId]).length;
  }

  outcome(id: string): string | null {
    return this.#decided[id]?.outcome ?? null;
  }

  /** Grant or deny one request, bound to the subject it was read with. Resolves once the row has left (or was refused). */
  async decide(row: AccessRow, decision: AccessDecision): Promise<boolean> {
    const id = row.request.approvalRequestId;
    if (this.busy[id] || this.#decided[id]) return false;
    const answer = answerFor(row.request, decision);
    if (!answer.ok) {
      this.errors[id] = answer.reason;
      return false;
    }
    this.busy[id] = decision;
    delete this.errors[id];
    let res: Response;
    try {
      res = await answerAccessRequest(row.boardId, id, answer.body);
    } catch {
      this.errors[id] = UNREACHABLE;
      delete this.busy[id];
      return false;
    }
    if (!res.ok) {
      this.errors[id] = refusalWords(res.status, await res.json().catch(() => null));
      delete this.busy[id];
      return false;
    }
    this.#decided[id] = { row, outcome: OUTCOME[decision] };
    delete this.busy[id];
    await this.#wait(OUTCOME_MS);
    await this.#reread(row.boardId).catch(() => undefined);
    // Decided is decided: it leaves even when that read failed and the list still holds it.
    const list = this.#byBoard[row.boardId];
    if (list) this.#byBoard[row.boardId] = list.filter((r) => r.approvalRequestId !== id);
    delete this.#decided[id];
    return true;
  }
}
