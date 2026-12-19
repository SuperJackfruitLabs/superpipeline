import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderAccessDecision, renderAccessRequest, renderAccessRequests, type PreviewBlock } from "./render.ts";

/**
 * `supi access`: an agent's access requests, listed, read in full, and granted or denied.
 *
 * A fake `fetch` answering in order, and a mocked `process.argv`, so what is held here is
 * the request each form sends and what it prints. Who may grant is the server's decision.
 */
let stdout: string[];
let stderr: string[];
let requests: Array<{ method: string; url: string; body: unknown }>;
/** What the fake API answers, in order: one response per request. */
let answers: Array<{ status: number; body: unknown }>;

class ExitSignal extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

const jwt = (exp: number) => `e30.${Buffer.from(JSON.stringify({ sub: "human", principalKind: "human", exp })).toString("base64url")}.sig`;
const chunkText = (chunk: string | Uint8Array): string => (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
const urlOf = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

beforeEach(() => {
  stdout = [];
  stderr = [];
  requests = [];
  answers = [];
  vi.stubEnv("SUPERPIPELINE_TOKEN", jwt(Math.floor(Date.now() / 1000) + 300));
  vi.stubEnv("AGENTPOD_TOKEN", "");
  vi.stubEnv("SUPERPIPELINE_AGENT_TOKEN", "");
  vi.stubEnv("SUPERPIPELINE_AGENT_TOKEN_FILE", "");
  vi.stubEnv("SUPERPIPELINE_URL", "https://work.example");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", url: urlOf(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      const a = answers.shift() ?? { status: 500, body: { error: "no answer queued" } };
      return new Response(JSON.stringify(a.body), { status: a.status });
    }),
  );
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout.push(chunkText(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(chunkText(chunk));
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
    throw new ExitSignal(typeof code === "number" ? code : undefined);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function run(argv: string[]): Promise<number | undefined> {
  vi.resetModules();
  vi.spyOn(process, "argv", "get").mockReturnValue(["bun", "supi", ...argv]);
  try {
    await import("./index");
  } catch (e) {
    if (e instanceof ExitSignal) return e.code;
    throw e;
  }
  return 0;
}

/** Queue the fake API's next answers. */
function answer(...bodies: Array<unknown>): void {
  for (const b of bodies) answers.push({ status: 200, body: b });
}

const PENDING = "https://work.example/v1/boards/brd_1/elicitations/pending";
const ANSWER = "https://work.example/v1/boards/brd_1/elicitations/apr_1/answer";
const DIGEST = `sha256:${"a".repeat(64)}`;

const PREVIEW: PreviewBlock[] = [
  { type: "field", label: "Agent", value: "coder (prn_coder)" },
  { type: "field", label: "System", value: "github" },
  { type: "field", label: "Resource", value: "acme/api" },
  { type: "field", label: "Access", value: "read, write" },
  { type: "field", label: "For", value: "24 hours after approval" },
  { type: "link", label: "Card", url: "https://work.example/c/crd_9" },
  { type: "field", label: "Decide by", value: "2029-01-02T03:04:05.000Z" },
  { type: "field", label: "Request id", value: "acr_0123456789abcdef" },
  { type: "text", label: "Reason", text: "Fix the flaky login test.\nNeeds a branch push." },
];

const ACCESS = {
  event: "elicitation.pending",
  boardId: "brd_1",
  cardId: "",
  cardTitle: "Approval request",
  elicitationId: "apr_1",
  approvalRequestId: "apr_1",
  agentId: "prn_coder",
  question: "Grant coder write access to acme/api?",
  options: [
    { id: "allow_once", label: "Grant access", meaning: "approve", needsComment: false, scope: "once", requires: "workspace-admin" },
    { id: "deny", label: "Deny", meaning: "reject", needsComment: false, scope: "once" },
  ],
  approvalSubject: {
    id: "acr_0123456789abcdef",
    digest: DIGEST,
    schema: "access-request/v1",
    revision: 1,
    expiresAt: "2029-01-02T03:04:05.000Z",
    preview: PREVIEW,
    previewComplete: true,
  },
  ts: "2028-12-31T10:00:00.000Z",
};
const BROKER = {
  ...ACCESS,
  elicitationId: "apr_2",
  approvalRequestId: "apr_2",
  approvalSubject: { ...ACCESS.approvalSubject, id: "stk_req_1", schema: "stk-capability/v1" },
};
const CARD_QUESTION = { ...ACCESS, elicitationId: "eli_1", approvalRequestId: undefined, approvalSubject: undefined, cardId: "crd_1" };
const DECIDED = {
  approvalRequest: {
    approvalRequestId: "apr_1",
    requestId: "acr_0123456789abcdef",
    state: "approved",
    option: "allow_once",
    decidedBy: { principalId: "prn_asha", label: "Asha" },
    decidedAt: "2028-12-31T11:00:00.000Z",
    subject: { id: "acr_0123456789abcdef", digest: DIGEST },
    expiresAt: "2029-01-02T03:04:05.000Z",
  },
};

describe("supi access <boardId>", () => {
  it("lists only access requests from the pending read, leaving broker approvals and card questions out", async () => {
    answer({ elicitations: [CARD_QUESTION, BROKER, ACCESS] });
    expect(await run(["access", "brd_1"])).toBe(0);
    expect(requests).toEqual([{ method: "GET", url: PENDING, body: null }]);
    const text = stdout.join("");
    expect(text).toContain("acr_0123456789abcdef  apr_1");
    for (const v of ["coder (prn_coder)", "github", "acme/api", "read, write", "24 hours after approval", "https://work.example/c/crd_9", "Fix the flaky login test."]) {
      expect(text).toContain(v);
    }
    expect(text).not.toContain("apr_2");
    expect(text).not.toContain("eli_1");
  });

  it("answers --json with the access requests as the server sent them", async () => {
    answer({ elicitations: [BROKER, ACCESS] });
    expect(await run(["access", "brd_1", "--json"])).toBe(0);
    expect(JSON.parse(stdout.join(""))).toEqual({ accessRequests: [ACCESS] });
  });

  it("says so when none is waiting", async () => {
    answer({ elicitations: [BROKER] });
    expect(await run(["access", "brd_1"])).toBe(0);
    expect(stdout.join("")).toContain("No access requests waiting.");
  });

  it("refuses a missing board before sending anything", async () => {
    expect(await run(["access"])).toBe(1);
    expect(requests).toEqual([]);
  });
});

describe("supi access <boardId> <apr_id>", () => {
  it("prints every preview field verbatim, with the subject it would bind, and answers nothing", async () => {
    answer({ elicitations: [ACCESS] });
    expect(await run(["access", "brd_1", "apr_1"])).toBe(0);
    expect(requests).toHaveLength(1);
    const text = stdout.join("");
    for (const b of ACCESS.approvalSubject.preview) expect(text).toContain(b.label ?? "");
    expect(text).toContain("Fix the flaky login test.");
    expect(text).toContain("Needs a branch push.");
    expect(text).toContain(DIGEST);
    expect(text).toContain("access-request/v1 acr_0123456789abcdef revision 1");
    expect(text).toContain("prn_coder");
  });

  it("fails when the request is not a pending access request, naming it", async () => {
    answer({ elicitations: [BROKER] });
    expect(await run(["access", "brd_1", "apr_2"])).toBe(1);
    expect(stderr.join("")).toContain("apr_2 is not a pending access request on this board.");
  });
});

describe("supi access <boardId> <apr_id> --grant | --deny", () => {
  it("grants, binding the id and digest from the one read it printed", async () => {
    answer({ elicitations: [ACCESS] }, DECIDED);
    expect(await run(["access", "brd_1", "apr_1", "--grant"])).toBe(0);
    expect(requests).toEqual([
      { method: "GET", url: PENDING, body: null },
      { method: "POST", url: ANSWER, body: { option: "allow_once", subject: { id: "acr_0123456789abcdef", digest: DIGEST } } },
    ]);
    const text = stdout.join("");
    // The preview is printed before the decision.
    expect(text.indexOf("acme/api")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("acme/api")).toBeLessThan(text.indexOf("approved"));
    expect(text).toContain("apr_1  approved");
    expect(text).toContain("decided by Asha (prn_asha)");
  });

  it("denies with the deny option, bound to the same subject", async () => {
    answer({ elicitations: [ACCESS] }, { approvalRequest: { ...DECIDED.approvalRequest, state: "denied", option: "deny" } });
    expect(await run(["access", "brd_1", "apr_1", "--deny"])).toBe(0);
    expect(requests.at(-1)).toEqual({ method: "POST", url: ANSWER, body: { option: "deny", subject: { id: "acr_0123456789abcdef", digest: DIGEST } } });
    expect(stdout.join("")).toContain("apr_1  denied");
  });

  it("prints the request and the answer as one object under --json", async () => {
    answer({ elicitations: [ACCESS] }, DECIDED);
    expect(await run(["access", "brd_1", "apr_1", "--grant", "--json"])).toBe(0);
    expect(JSON.parse(stdout.join(""))).toEqual({ accessRequest: ACCESS, answer: DECIDED });
  });

  it("does not grant a request whose preview was cut", async () => {
    const cut = { ...ACCESS, approvalSubject: { ...ACCESS.approvalSubject, previewComplete: false } };
    answer({ elicitations: [cut] });
    expect(await run(["access", "brd_1", "apr_1", "--grant"])).toBe(1);
    expect(requests).toHaveLength(1);
    expect(stderr.join("")).toContain("Not granted");
  });

  it("answers nothing for a request that is no longer pending", async () => {
    answer({ elicitations: [] });
    expect(await run(["access", "brd_1", "apr_1", "--deny"])).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it("refuses --grant with --deny, and either without a request, before sending anything", async () => {
    expect(await run(["access", "brd_1", "apr_1", "--grant", "--deny"])).toBe(1);
    expect(await run(["access", "brd_1", "--grant"])).toBe(1);
    expect(await run(["access", "brd_1", "--deny"])).toBe(1);
    expect(requests).toEqual([]);
  });

  it("prints the server's refusal when the subject changed", async () => {
    answer({ elicitations: [ACCESS] });
    answers.push({ status: 409, body: { error: { code: "APPROVAL_SUBJECT_MISMATCH", message: "this answer is bound to a different subject than the one waiting" } } });
    expect(await run(["access", "brd_1", "apr_1", "--grant"])).toBe(1);
    expect(stderr.join("")).toContain("APPROVAL_SUBJECT_MISMATCH");
  });
});

describe("the access renderers", () => {
  it("say when nothing waits, flag a cut preview, and name who decided", () => {
    expect(renderAccessRequests({ accessRequests: [] }, "brd_1")).toBe("No access requests waiting.");
    const cut = { ...ACCESS, approvalSubject: { ...ACCESS.approvalSubject, previewComplete: false } };
    expect(renderAccessRequests({ accessRequests: [cut] }, "brd_1")).toContain("preview cut");
    expect(renderAccessRequest(cut, "brd_1")).toContain("cannot be granted from here");
    expect(renderAccessDecision(DECIDED)).toBe("apr_1  approved\n  decided by Asha (prn_asha) at 2028-12-31T11:00:00.000Z");
  });
});
