/**
 * Access requests: an agent's ask for repository access, waiting on a workspace owner or admin.
 *
 * The workspace hosts each request on a board as a broker approval request (`apr_…`) whose subject
 * is `access-request/v1`. A person reads it on the board's pending-questions read and answers it on
 * the question answer route, binding the exact subject they were shown. `supi` adds no authority:
 * who may grant is the server's decision (owner or admin), and an agent credential cannot answer.
 *
 * Each command's help entry, beside the code that runs it: `commands.ts` assembles the table
 * `supi help` and the reference are rendered from, and `index.ts` dispatches to the `run…` function.
 */
import { renderAccessDecision, renderAccessRequest, renderAccessRequests, type PendingAccessRequest } from "../render.ts";
import { isPlainObject } from "../args.ts";
import { api, fail, out, type Args } from "../runtime.ts";
import { BOARD, type CommandSpec } from "../spec.ts";

/** The subject schema an access request carries. Broker (`stk-capability/v1`) approvals are left out. */
export const ACCESS_REQUEST_SCHEMA = "access-request/v1";

export const ACCESS_COMMANDS: CommandSpec[] = [
  {
    path: ["access"],
    group: "gates",
    args: [
      BOARD,
      { name: "approvalRequestId", optional: true, description: "one request, as `apr_…` (see `supi access <boardId>`). Without it, every pending access request is listed" },
    ],
    flags: [
      { name: "--grant", type: "boolean", default: "off: only show the request", description: "grant the request after printing its full preview, bound to the exact subject shown" },
      { name: "--deny", type: "boolean", default: "off: only show the request", description: "deny the request after printing its full preview, bound to the exact subject shown" },
    ],
    summary: "agents' access requests: list, inspect, grant or deny",
    description:
      "An agent asks for repository access with `stk access request`; the workspace hosts the ask on a board as an approval request " +
      "(`apr_…`) whose subject is `access-request/v1`. With only `<boardId>`, lists the board's pending access requests: who asked, " +
      "for which system, resource and access, for how long, on which card, why, and by when it must be decided. With an " +
      "`<approvalRequestId>`, prints that request's full preview, every field as the workspace wrote it, with its subject id and digest." +
      "\n\n" +
      "`--grant` or `--deny` prints the same preview, then answers, binding the subject id and digest from that one read: what is " +
      "granted is what was shown, never a subject read again afterwards. A request whose preview was cut is not granted from here. " +
      "The server refuses an answer whose subject no longer matches, or that comes after the request expired. Only access requests " +
      "are listed; a broker's `stk-capability/v1` approvals are not.",
    routes: [
      { method: "GET", path: "/v1/boards/:boardId/elicitations/pending" },
      { method: "POST", path: "/v1/boards/:boardId/elicitations/:approvalRequestId/answer" },
    ],
    access: {
      role: "viewer",
      agent: "refused",
      note: "Granting needs a workspace `owner` or `admin`, denying `member` or above; the server decides both. An agent token is shown no approval requests and cannot answer one.",
    },
    output: "the pending access requests, or one request's preview; with `--grant`/`--deny`, the preview and then the decision (state, who decided). `--json` for the server's responses",
    fails: [
      "`<boardId>` is missing",
      "`--grant` or `--deny` without an `<approvalRequestId>`, or both together",
      "the request is not a pending access request on this board",
      "`--grant` on a request whose preview was cut",
    ],
    examples: [
      "supi access brd_8f2c…",
      "supi access brd_8f2c… apr_51d0…",
      "supi access brd_8f2c… apr_51d0… --grant",
      "supi access brd_8f2c… apr_51d0… --deny",
    ],
  },
];

/** The pending access requests on a board, from the one read a person makes. */
async function pendingAccessRequests(boardId: string): Promise<PendingAccessRequest[]> {
  const read = await api(`/v1/boards/${boardId}/elicitations/pending`);
  const items = isPlainObject(read) && Array.isArray(read.elicitations) ? read.elicitations : [];
  return items.filter(isAccessRequest);
}

function isAccessRequest(v: unknown): v is PendingAccessRequest {
  if (!isPlainObject(v) || typeof v.approvalRequestId !== "string" || v.approvalRequestId === "") return false;
  const s = v.approvalSubject;
  return isPlainObject(s) && s.schema === ACCESS_REQUEST_SCHEMA && typeof s.id === "string" && typeof s.digest === "string";
}

export async function runAccess({ rest, pos, json }: Args): Promise<void> {
  const usage = "usage: supi access <boardId> [<approvalRequestId>] [--grant | --deny]";
  const [boardId, requestId] = pos;
  if (!boardId) fail(usage);
  const grant = rest.includes("--grant");
  const deny = rest.includes("--deny");
  if (grant && deny) fail("Choose one of --grant or --deny.", `  ${usage}`);
  if ((grant || deny) && !requestId) fail(`--${grant ? "grant" : "deny"} needs the request to answer.`, `  ${usage}`);

  const pending = await pendingAccessRequests(boardId);
  if (!requestId) {
    out({ accessRequests: pending }, (v) => renderAccessRequests(v, boardId));
    return;
  }
  const shown = pending.find((r) => r.approvalRequestId === requestId);
  if (!shown) {
    fail(
      `${requestId} is not a pending access request on this board.`,
      `  It may have been decided or expired, or it is not an access request.\n  supi access ${boardId}   every pending access request`,
    );
  }
  if (!grant && !deny) {
    out(shown, () => renderAccessRequest(shown, boardId));
    return;
  }

  // The preview goes out before the answer, so the person reads what they are deciding. With
  // `--json` both travel in the one object printed at the end instead.
  if (!json) process.stdout.write(renderAccessRequest(shown, boardId) + "\n\n");
  const subject = shown.approvalSubject;
  if (grant && subject.previewComplete !== true) {
    fail("Not granted: this request's preview was cut, so not everything it would grant was shown.", "  Deny it, or ask for a narrower request.");
  }
  const meaning = grant ? "approve" : "reject";
  const option = (shown.options ?? []).find((o) => o.meaning === meaning);
  if (!option) fail(`This request offers no option to ${grant ? "grant" : "deny"} it.`);
  const answer = await api(`/v1/boards/${boardId}/elicitations/${requestId}/answer`, {
    method: "POST",
    // The binding is the subject printed above, from the same read; never a second fetch.
    body: JSON.stringify({ option: option.id, subject: { id: subject.id, digest: subject.digest } }),
  });
  out(json ? { accessRequest: shown, answer } : answer, renderAccessDecision);
}
