/**
 * Agents' access requests: an agent asked the workspace for access to a repository, and the
 * workspace hosts the ask on a board as an approval request (`apr_…`) whose subject is
 * `access-request/v1`. A person reads it on the board's pending-questions read and answers it on the
 * question answer route, binding the exact subject they were shown. The same reads and the same
 * binding as `supi access` (packages/cli/src/commands/access.ts): who may grant is the server's
 * decision (a workspace owner or admin), never this client's.
 *
 * Its own module, not re-exported from `$lib/api`: only the Inbox reads it.
 */
import { ApiError } from '../loading';
import { fetch, headers, noteAuth } from './client';
import { withAuthority } from '../hub-token';

/** The subject schema an access request carries. Broker (`stk-capability/v1`) approvals are left out. */
export const ACCESS_REQUEST_SCHEMA = 'access-request/v1';

/** One preview block, as the board carries a subject's preview. */
export type PreviewBlock = { type: 'text'; label?: string; text: string } | { type: 'field'; label: string; value: string } | { type: 'link'; label: string; url: string };

/** A pending access request, as the board's pending-questions read carries it. */
export interface PendingAccessRequest {
  approvalRequestId: string;
  /** Who asked (a principal id). */
  agentId?: string;
  question?: string;
  /** When it was asked (ISO). */
  ts?: string;
  options?: { id: string; label?: string; meaning?: string; requires?: string }[];
  approvalSubject: {
    id: string;
    digest: string;
    schema: string;
    revision?: number;
    expiresAt?: string | null;
    preview?: PreviewBlock[];
    previewComplete?: boolean;
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An approval request whose subject is an access request, with the id and digest an answer binds. */
export function isAccessRequest(v: unknown): v is PendingAccessRequest {
  if (!isObject(v) || typeof v.approvalRequestId !== 'string' || v.approvalRequestId === '') return false;
  const s = v.approvalSubject;
  return isObject(s) && s.schema === ACCESS_REQUEST_SCHEMA && typeof s.id === 'string' && typeof s.digest === 'string';
}

/** The board's pending access requests: its pending-questions read, keeping only access requests. */
export async function getPendingAccessRequests(boardId: string): Promise<PendingAccessRequest[]> {
  const res = noteAuth(await fetch(`/v1/boards/${boardId}/elicitations/pending`, { headers }));
  if (!res.ok) throw new ApiError('getPendingAccessRequests', res.status);
  const read: unknown = await res.json();
  const items = isObject(read) && Array.isArray(read.elicitations) ? read.elicitations : [];
  return items.filter(isAccessRequest);
}

/**
 * Answer one access request with one of its own options, bound to the subject the person was shown.
 * Carries the app's token (`withAuthority`): on the Organization plane the cookie holds no Accounts
 * role, and granting needs a workspace owner or admin.
 */
export async function answerAccessRequest(boardId: string, approvalRequestId: string, body: { option: string; subject: { id: string; digest: string } }): Promise<Response> {
  return fetch(`/v1/boards/${boardId}/elicitations/${approvalRequestId}/answer`, { method: 'POST', headers: await withAuthority(headers), body: JSON.stringify(body) }).then(noteAuth);
}
