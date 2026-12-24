// apps/web/src/lib/components/inbox/access-requests.ts
/**
 * The Inbox's access requests, as words and as answers. A row's headline and meta line are built
 * from the preview's fields (Agent, Access, Resource, For, Card, Reason, Decide by), falling back to
 * the request's own question; the disclosure shows every preview block as the workspace wrote it.
 * An answer takes its option from the request's own `options` (by meaning, as `supi access` does)
 * and binds the subject's id and digest from the same read. A request whose preview was cut is not
 * granted from here; it can still be denied.
 */
import type { PendingAccessRequest, PreviewBlock } from '$lib/api/access-requests';
import { clockHM, whenLabel } from '$lib/when';

export type AccessDecision = 'grant' | 'deny';

export const ACCESS_GROUP_TITLE = 'Access requests';
export const ACCESS_GROUP_WHY = 'Agents asking this workspace for access to a repository. Grant gives exactly what the request lists, for as long as it says.';
export const ACCESS_DETAILS = 'Everything this grants';
export const GRANT = 'Grant';
export const DENY = 'Deny';
export const PREVIEW_CUT = 'Grant is off: not everything this request would grant could be shown. Deny it, or ask the agent for a narrower request.';
export const NO_OPTION: Record<AccessDecision, string> = {
  grant: 'This request offers no way to grant it here.',
  deny: 'This request offers no way to deny it here.',
};
export const OUTCOME: Record<AccessDecision, string> = { grant: 'Granted.', deny: 'Denied.' };
export const UNREACHABLE = 'Could not reach the board. Nothing was decided; try again.';

/** One preview block, ready to draw: its label and its value, verbatim. */
export interface AccessBlock { label: string; value: string; kind: PreviewBlock['type']; href: string | null }

export interface AccessView {
  id: string;
  boardId: string;
  boardName: string;
  /** "coder-kai wants read on acme/api for 1 hour", or the request's question. */
  headline: string;
  /** The agent's handle, for its face; null when the preview does not say. */
  agent: string | null;
  /** The card the request is for: its words and, when it is a link, its address. */
  card: { text: string; href: string | null } | null;
  /** "asked 13:46" / "asked Thu 8 Oct, 19:41". */
  asked: string | null;
  /** "decide by tomorrow, 13:46". */
  decideBy: string | null;
  reason: string | null;
  blocks: AccessBlock[];
  /** Grant is offered only when every block of the preview was shown. */
  grantable: boolean;
}

const httpsUrl = (v: string): string | null => {
  try {
    return new URL(v).protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
};

const blockValue = (b: PreviewBlock): string => (b.type === 'field' ? b.value : b.type === 'link' ? b.url : b.text);

/** A field's value by its label (case and spacing ignored), or null. */
function field(blocks: readonly PreviewBlock[], label: string): string | null {
  const want = label.toLowerCase();
  const b = blocks.find((x) => (x.label ?? '').trim().toLowerCase() === want);
  const v = b ? blockValue(b).trim() : '';
  return v === '' ? null : v;
}

/** "coder-kai (prn_…)" → "coder-kai": the handle, without the principal id the workspace adds. */
export function agentHandle(v: string | null): string | null {
  if (!v) return null;
  const m = /^(.*\S)\s+\((prn_[^)]+)\)$/.exec(v);
  return m ? m[1] : v;
}

/** "24 hours after approval" → "for 24 hours"; anything else, as written. */
export function durationWords(v: string | null): string | null {
  if (!v) return null;
  const m = /^(\d+)\s*(?:h|hours?)(?:\s+after approval)?$/i.exec(v.trim());
  if (!m) return `for ${v}`;
  const n = Number(m[1]);
  return `for ${n} ${n === 1 ? 'hour' : 'hours'}`;
}

/** "today, 13:46", "tomorrow, 13:46", else "Thu 8 Oct, 19:41". */
export function dayWords(iso: string, nowMs: number, tz?: string): string {
  if (Number.isNaN(Date.parse(iso))) return iso;
  if (whenLabel(iso, new Date(nowMs), tz).startsWith('Today')) return `today, ${clockHM(iso, tz)}`;
  if (whenLabel(iso, new Date(nowMs + 86_400_000), tz).startsWith('Today')) return `tomorrow, ${clockHM(iso, tz)}`;
  return whenLabel(iso, new Date(nowMs), tz);
}

/** "asked 13:46" on the viewer's day, else "asked Thu 8 Oct, 19:41". */
function askedWords(iso: string | undefined, nowMs: number, tz?: string): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  const when = whenLabel(iso, new Date(nowMs), tz);
  return `asked ${when.startsWith('Today') ? clockHM(iso, tz) : when}`;
}

export function accessView(r: PendingAccessRequest, board: { id: string; name: string }, nowMs: number, tz?: string): AccessView {
  const blocks = r.approvalSubject.preview ?? [];
  const agent = agentHandle(field(blocks, 'Agent'));
  const access = field(blocks, 'Access');
  const resource = field(blocks, 'Resource');
  const system = field(blocks, 'System');
  const duration = durationWords(field(blocks, 'For'));
  const headline = agent && access && resource
    ? [`${agent} wants ${access} on ${resource}`, system ? `(${system})` : null, duration].filter(Boolean).join(' ')
    : (r.question?.trim() || 'An agent asks for access');
  const cardBlock = blocks.find((b) => (b.label ?? '').trim().toLowerCase() === 'card');
  const cardText = cardBlock ? blockValue(cardBlock).trim() : '';
  const card = cardText ? { text: cardText, href: cardBlock?.type === 'link' ? httpsUrl(cardText) : null } : null;
  const decide = r.approvalSubject.expiresAt ?? field(blocks, 'Decide by');
  return {
    id: r.approvalRequestId,
    boardId: board.id,
    boardName: board.name,
    headline,
    agent,
    card,
    asked: askedWords(r.ts, nowMs, tz),
    decideBy: decide ? `decide by ${dayWords(decide, nowMs, tz)}` : null,
    reason: field(blocks, 'Reason'),
    blocks: blocks.map((b) => ({ label: b.label ?? '', value: blockValue(b), kind: b.type, href: b.type === 'link' ? httpsUrl(b.url) : null })),
    grantable: r.approvalSubject.previewComplete === true,
  };
}

/**
 * What an answer sends: the request's own option for that decision, and the subject id and digest
 * from the read the person decided on. Never a grant of a request whose preview was cut.
 */
export function answerFor(r: PendingAccessRequest, decision: AccessDecision): { ok: true; body: { option: string; subject: { id: string; digest: string } } } | { ok: false; reason: string } {
  const s = r.approvalSubject;
  if (decision === 'grant' && s.previewComplete !== true) return { ok: false, reason: PREVIEW_CUT };
  const meaning = decision === 'grant' ? 'approve' : 'reject';
  const option = (r.options ?? []).find((o) => o.meaning === meaning);
  if (!option) return { ok: false, reason: NO_OPTION[decision] };
  return { ok: true, body: { option: option.id, subject: { id: s.id, digest: s.digest } } };
}

/** The board's refusal of an answer, in plain words; its own sentence when the code is not one of these. */
export function refusalWords(status: number, body: unknown): string {
  const error: unknown = typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : null;
  const said: unknown = typeof error === 'object' && error !== null && 'message' in error ? error.message : error;
  const message = typeof said === 'string' ? said : null;
  switch (code) {
    case 'WORKSPACE_ADMIN_REQUIRED': return 'Only a workspace owner or admin can grant access. You can still deny it.';
    case 'ELICITATION_NOT_PENDING': return 'Someone already decided this request.';
    case 'ELICITATION_NOT_FOUND': return 'This request is no longer on its board.';
    case 'APPROVAL_SUBJECT_MISMATCH': return 'This request changed after it was shown here. Nothing was decided; read it again before deciding.';
    case 'DECISION_EXPIRED': return 'This request expired before it was decided.';
    case 'SEPARATION_OF_DUTIES': return 'Whoever asked cannot decide their own request.';
    default: return message ?? `The board refused that answer (${status}).`;
  }
}
