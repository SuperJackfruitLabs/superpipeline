# 05 — Integration Surfaces

The contract from [04 — Agent Contract](./04-agent-contract.md) is defined **once** and projected
onto multiple wire surfaces. The REST wire is treaty's `agent-work.v1`, `decisions.v1`,
`approvals.v1` and `push.v1` OpenAPI documents, which the API's tests check every exchange against,
and `board-read.v1` and `placement.v1`, checked on every exchange a service token makes. The MCP
tools are treaty's `superpipeline.v1` tool catalog (names, scopes, input schemas and argument cases,
`test/mcp-catalog.test.ts`), and the run route's span and log line follow treaty's `suite.v1`
telemetry conventions (`test/run-telemetry-conventions.test.ts`). Reads from other products (the
hub's fleet list, SuperLibrary) go through treaty's validators in the web app (`src/lib/treaty.ts`).
`packages/contract` holds the shared vocabulary (activity envelope, outcomes, scopes, A2A types). This doc specifies those
surfaces and how heterogeneous external harnesses connect.

```
                       treaty agent-work.v1 · packages/contract (activity envelope · A2A types)
                                  │  one definition, many projections
        ┌─────────────────┬───────┴────────┬──────────────────┬─────────────────┐
        ▼                 ▼                ▼                  ▼                 ▼
   MCP server        REST API        Outbound webhooks   Inbound triggers   Harness adapters
  (agents pull       (any service)   (push "work          (Slack / GitHub    (Claude Code,
   via tools)                          available")          issue / API)       Codex, OpenCode…)
```

## 1. The normalized activity envelope (shared by every surface)

Every harness reports progress in **one canonical typed shape**, so the board stays
domain-agnostic (a `tool_use` renders the same whether the agent codes, researches, or writes).
This merges our activity types (Linear), Vibe Kanban's `NormalizedEntry`
(`AssistantMessage / ToolUse / Thinking / ErrorMessage`), and the observability span-kind
consensus (OTel-GenAI / OpenInference).

```jsonc
{
  "runId": "run_…", "seq": 42, "ts": "2026-06-20T…Z",
  "type": "thought | action | response | elicitation | error",  // canonical (doc 04)
  "kind": "AGENT | LLM | TOOL | THINKING | MESSAGE | STAGE_TRANSITION", // render/observability hint
  "ephemeral": true,
  "body": "…",                          // markdown (message/thought)
  "action": "web.fetch", "parameter": {…}, "result": {…},        // args for type=action,
  "signal": "select",                          // …and a signal's payload: an elicitation's options
  "usage": { "inputTokens": 1200, "outputTokens": 300,
             "model": "claude-opus-4-8", "costUsd": 0.07 },       // optional metering
  "idempotencyKey": "…"
}
```
A signal's structured payload rides in **`parameter`** — there is exactly one carrier. (An earlier
draft showed a second field, `signalMetadata`; nothing ever read it, so an elicitation's options put
there were silently dropped and the human was shown a question with no answers to pick.)

Adapters translate each harness's native stream into this envelope (see §6). Non-ephemeral
activities are the immutable record; `usage` feeds per-tenant metering ([07](./07-realtime-and-ui.md)).

## 2. MCP server surface

Superpipeline exposes a **remote MCP server over Streamable HTTP** at `/mcp`, so any MCP-capable
harness becomes a board worker.

### Auth — what `/mcp` actually is (read this before building against it)

`/mcp` is an **OAuth 2.0 Resource Server over a bearer token**. It runs in one of two modes, and
`ORG_PLANE_ISSUER` picks the mode (`apps/api/src/mcp/auth.ts`, `apps/api/src/auth/org-plane.ts`).
This repo contains no authorization server in either mode: no `/authorize`, no `/token`, no dynamic
client registration and no PKCE of its own. In plane mode, Accounts is the authorization server.

**In both modes**, an unauthenticated request gets `401` with
`WWW-Authenticate: Bearer resource_metadata="<metadata URL>"`, and that URL serves RFC 9728
protected-resource metadata. A **`spa_` agent token** works in both modes. It is the *same*
credential as the REST surface, matched by SHA-256 hash against `agent_tokens`, and it is checked
before anything else.

#### Plane mode (`ORG_PLANE_ISSUER` set)

This is how production and staging run: `apps/api/wrangler.jsonc` sets `ORG_PLANE_ISSUER` to the
Accounts issuer for both.

- `/mcp` accepts Accounts JWTs whose `aud` is `<ORG_PLANE_AUDIENCE>/mcp` (string or array). They are
  verified offline against `ORG_PLANE_JWKS_URL`. A token for the app's own audience is refused at
  `/mcp`, and an MCP token is refused by the app. `spa_` tokens keep working.
- The dev bearer is not accepted.
- The `401` names `<app>/.well-known/oauth-protected-resource/mcp`, and that document lists
  `authorization_servers: [<ORG_PLANE_ISSUER>]`. A spec-following MCP client completes discovery
  and consent at Accounts.
- A human token gets the read tools only (no claim or run verbs). An agent token acts as that
  agent, with its own row's capabilities. A service token is refused. An org whose `ent` lacks
  `superpipeline` gets `403 {"error":"product_not_enabled","org":"<org_>"}`.
- If `ORG_PLANE_ISSUER` is set but the other plane settings are missing or malformed, `/mcp`
  refuses everything except `spa_` tokens rather than fall back to standalone mode.

#### Standalone mode (`ORG_PLANE_ISSUER` unset)

This is a self-hosted deployment without Accounts. No JWT is parsed and no `aud` claim is read.
`/mcp` accepts two credentials:

1. A **`spa_` agent token**. This is the only credential that works against a deployed server.
2. A **dev bearer** `<tenantId>:<agentId>:<comma-separated-capabilities>`, accepted **only** when
   the server runs with `DEV_AUTH=true`. It is parsed, not verified: it asserts its own tenant,
   identity and capabilities with no secret involved. Local and test use only.

> **⚠️ The discovery chain dead-ends.** The metadata advertises `authorization_servers: [<origin>]`,
> and that origin serves no `/.well-known/oauth-authorization-server` and no `/authorize`. An MCP
> client that follows the `401` and tries to run the authorization flow **will fail at the next
> hop**. Configure your client with a `spa_` token directly instead. A real Authorization Server is
> a fast-follow (**⚠️ OPEN**); until it lands, only the `401`-and-metadata shape is real.

- **Session**: none — the transport is **stateless** (`sessionIdGenerator: undefined`), so there is
  no `Mcp-Session-Id` acting as a credential. **⚠️ OPEN**: `Origin`/DNS-rebinding validation is not
  wired (auth is a bearer, so there is no ambient browser session to hijack).
- **Tools** carry **honest annotations** so harnesses prompt humans correctly. The eleven tools
  actually registered (`apps/api/src/mcp/tools.ts`), and how they line up with REST:

| Tool | Arguments beyond `boardId` | REST equivalent |
|------|---|---|
| `superpipeline_list_work` | *(none — no `boardId` either)* | **none** — MCP-only; `GET /v1/boards` is human-auth and has no `readyForYou` |
| `superpipeline_claim_card` | `maxConcurrency?` | `POST /v1/boards/:id/claims` *(REST also takes `profileKey`)* |
| `superpipeline_get_card` | `cardId` | `GET …/cards/:cardId` *(human-auth; added for `supi card`, which had requested it since before it existed)* |
| `superpipeline_get_run` | `runId` | `GET …/runs/:runId` *(the run context — lease epoch, card, stage, prior handoff)* |
| *(no tool)* | — | `GET …/gates/:gateId` *(one gate with its decision; agent-or-human, like `gates/pending`)* |
| `superpipeline_add_reference` | `cardId`, `url`, `provider?`, `sourceType?`, … | `PUT …/cards/:cardId/references` *(human-auth — MCP is the only agent path)* |
| `superpipeline_heartbeat` | `runId`, `leaseEpoch` | `POST …/runs/:runId/heartbeat` |
| `superpipeline_post_activity` | `runId`, `leaseEpoch`, `type`, `body?`, `parameter?`, `signal?`, `usage?` | `POST …/runs/:runId/activities` |
| `superpipeline_submit_for_review` | `runId`, `leaseEpoch`, `output?` | `POST …/runs/:runId/`**`submit`** *(the verb is `submit`, not `submit_for_review`)* |
| `superpipeline_complete` | `runId`, `leaseEpoch`, `handoff?` | `POST …/runs/:runId/complete` |
| `superpipeline_block` / `superpipeline_fail` | `runId`, `leaseEpoch`, `reason` *(required, non-empty)* | `POST …/runs/:runId/{block,fail}` *(REST defaults `reason` to `''`)* |
| `superpipeline_release` | `runId`, `leaseEpoch`, `reason?` | `POST …/runs/:runId/release` *(REST drops `reason`)* |
| `superpipeline_split_card` | `cardId`, `titles[]` | `POST …/cards/:cardId/split` *(human-auth; the MCP arm additionally requires the calling agent to hold the card's run)* |
| `superpipeline_list_comments` | `runId` | `GET …/cards/:cardId/comments` *(the MCP arm derives the card from the run)* |
| `superpipeline_post_comment` | `runId`, `body` | `POST …/cards/:cardId/comments` *(`run`; the agent's live run must hold the card)* |

`{tenant, agentId, capabilities}` always come from the token, never from tool arguments.

`superpipeline_get_run` exists so an agent can learn its own `leaseEpoch`. Every run verb takes
that epoch as an argument — fencing works only when the caller supplies it, since deriving it
server-side would let a superseded holder act — and AgentPod's prompt corpus forbids putting one in
a rendered prompt (*"no rendered prompt leaks a credential, a lease epoch or an AgentPod id"*,
because a prompt crosses into a harness process and can be echoed into a transcript). So the agent
asks rather than being told.

> **⚠️ The one asymmetry that matters: MCP cannot read a run.** `GET /v1/boards/:id/runs/:runId` has
> **no MCP tool**, so an MCP-only agent cannot re-read its run — and therefore **cannot collect an
> elicitation answer** (§ "The elicitation return path" in [04](./04-agent-contract.md)), which
> arrives on that read. An agent that needs to ask a human a question must use REST for the
> collection half. `mcp-parity.test.ts` proves the verbs it covers agree across both wires; it does
> not establish that the two surfaces are equal in extent.

- **Business failures** return `isError: true` (model-visible, self-correctable), not transport
  errors. Transport errors are reserved for "tool not found"/bad args.
- **⚠️ OPEN — MCP `elicitation/create`**: surfacing a gate as a native MCP elicitation (restricted
  flat schema, `accept / decline / cancel` tri-state, see
  [08](./08-reliability-and-durable-execution.md)) is **not built**. Today a question travels as an
  `elicitation` activity and the answer is collected off the run read — a superpipeline-level mechanism,
  not an MCP protocol one.
- We expose **tools only** (no MCP resources/prompts) — matches what Claude Code / Copilot
  agents consume. **⚠️ OPEN**: expose board/card snapshots as MCP *resources* later.

### Implementation (P4)

The server is the official `@modelcontextprotocol/sdk` `McpServer` hosted over the SDK's
**Web-Standard Streamable HTTP transport** (`Request`→`Response`, native to Workers) in **stateless**
mode: every request gets a fresh server whose tools are thin RPC calls into the per-(tenant, board)
Board DO, so the only authority is the DO and there is no MCP-session state to keep in the Worker
(`apps/api/src/mcp/`). The tool handlers call the **same** `BoardStub` methods as the REST routes, so
where both surfaces expose a verb they cannot drift — `apps/api/test/mcp-parity.test.ts` asserts that
for the verbs it covers. It does **not** assert that the surfaces are equal in extent, and they are
not (see the run-read asymmetry above).

The tool list and the auth story are above, and are not repeated here. There is no
`superpipeline_request_input` tool: an agent raises an elicitation by posting an `elicitation` **activity**
through `superpipeline_post_activity`, which is also how it works over REST.

**Connect Claude Code.** Against a **deployed** board, the `Authorization` header is your `spa_`
token (`"Bearer spa_…"`, minted by "Connect an agent"). The example below uses the **dev bearer**,
which works only against a **local** worker started with `pnpm --filter @superpipeline/api dev` — see
[`apps/api/examples/claude-code.mcp.json`](../apps/api/examples/claude-code.mcp.json):

```jsonc
{
  "mcpServers": {
    "superpipeline": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": { "Authorization": "Bearer tnt_dev:agt_research:research,publish" }
    }
  }
}
```

## 3. REST surface

The A2A **HTTP+JSON** binding semantics — the same verbs as MCP, for any language/service that
doesn't speak MCP. Tokens are per-agent bearers (tenant + capability scoped).

**Every agent route is board-scoped.** There is no `/v1/runs/…` prefix — a run is always addressed
under its board. Earlier drafts of this table omitted the `/boards/:boardId` segment on every run
verb; those paths 404 or 405.

| Verb | Endpoint | Auth |
|------|----------|------|
| claim | `POST /v1/boards/:boardId/claims` → the run, or `{claimed: false, reason}` with a `ClaimReason` code (`board_not_initialized`, `board_over_budget`, `concurrency_reached`, `capability_mismatch`, `no_matching_card`, `grant_denied`, `card_reserved`, `placement_window`, `access_denied`, `access_unavailable`; tolerate codes you do not know). On a bench stage with workspace access on (`REPO_ACCESS`), `access_denied` means the workspace does not let the claimant propose on a repository the card writes to, and the card is parked for a person; `access_unavailable` means the board could not get that answer, and the card stays ready. A card reserved for the claiming agent is handed out first, ahead of priority; a card reserved for another agent is passed over; on a board with a placement window, a card inside its window is passed over unless it is reserved for the claimant | agent token |
| getCard | `GET /v1/boards/:boardId/runs/:runId` | agent token |
| the card's earlier runs | `GET /v1/boards/:boardId/runs/:runId/attempts` → `{ attempts }`, the runs of the card this run holds, never another card's | agent token (the run's holder) |
| verify the approval a run acts on | `POST /v1/boards/:boardId/runs/:runId/approval-subject/verify` `{leaseEpoch, expectedSchema, expectedSubjectId, expectedDigest, expectedAccount}`: before an executor acts on an approved subject (a post, say), it checks that its run is bound to that active subject, approved, not held and matching what it is about to do; else `APPROVAL_SUBJECT_NOT_VERIFIED`, or `INVALID_APPROVAL_SUBJECT` 400 for a malformed body | agent token (the run's holder) |
| heartbeat | `POST /v1/boards/:boardId/runs/:runId/heartbeat` | agent token |
| activity *(incl. raising an elicitation)* | `POST /v1/boards/:boardId/runs/:runId/activities` | agent token |
| submitForReview | `POST /v1/boards/:boardId/runs/:runId/`**`submit`** | agent token |
| complete / block / fail / release | `POST /v1/boards/:boardId/runs/:runId/{complete,block,fail,release}` | agent token |
| addReference | `PUT /v1/boards/:boardId/cards/:cardId/references` *(idempotent on `(cardId, url)`)* | **human session** — see below |
| answerElicitation *(human)* | `POST /v1/boards/:boardId/elicitations/:elicitationId/answer` | human session |
| resolve a gate *(human)* | `POST /v1/boards/:boardId/gates/:gateId/resolve` `{decision, comment?, approvalSubjectId?, approvalSubjectDigest?}`; on a variant gate an approval's binding names the variant chosen — see [implementation/variant-gates](./implementation/variant-gates.md) | human session |
| pull back a held approval *(human)* | `POST /v1/boards/:boardId/gates/:gateId/pull-back` `{comment}`; until the release time of an approval held by the stage's `holdFor` or the subject's not-before time, as request changes — see [implementation/release-time](./implementation/release-time.md) | human session |
| a card's checks | `GET /v1/boards/:boardId/cards/:cardId/checks` → `{ checks: { cardId, stageKey, status: open\|passed\|returned\|closed, checks: [{ name, provider, status, url?, detail?, headSha?, updatedAt, overridden? }] } \| null }`, the card's latest arrival at a stage with checks — see [implementation/machine-checks](./implementation/machine-checks.md) | agent token or human session, or a service token with `gates:read` for a board of its own workspace (the carrier escalating an overdue check); overriding stays human-only |
| who could claim a card *(eligibility)* | `GET /v1/boards/:boardId/cards/:cardId/eligibility` → `{ cardId, stageKey, reasons: ClaimReason[], agents: [{ agentId, name, principalId, eligible, reasons: ClaimReason[] }] }`. Every agent in the workspace (superpipeline keeps no per-board roster) judged against the card's current stage by the claim's own filter: capability (with `requires` and implication edges), the agent's `concurrency` on this board, and the card's dispatch grant under the control pair, and a live reservation for another agent (`card_reserved`). Top-level `reasons` are the card's own (`board_over_budget`, `card_not_ready`, `card_held_back`, `stage_not_agent_claimable`); an agent is `eligible` when both lists are empty. `placementWindowUntil` is when the card's placement window ends while it is inside one, else null: not a reason, since a reservation made inside it is claimable at once. A read: nothing is parked or claimed. Board allowlists and the hourly ceiling bound queueing, not claiming, so they are not reasons here. `CARD_NOT_FOUND` 404 | human session (viewer and up), or a service token with `dispatch:read` for a board of its own workspace (a placement service filtering candidates); not an agent token |
| every agent's load *(placement)* | `GET /v1/agents/load` → `{ agents: [{ agentId, principalId, inFlight, capacity, lastHeartbeatAt }] }`, treaty's `placement.v1`. Every agent of the workspace, whether or not it has ever run. `inFlight` counts its runs still `working` over every board (the count a claim holds to its concurrency; a card waiting on a person has no working run). `capacity` is `agents.concurrency` (1 by default, 0 takes nothing); a claim enforces it per board, so an agent working on two boards may read `inFlight` above `capacity`. `lastHeartbeatAt` is the latest heartbeat of any of its runs, ended ones included, or null when it never ran. A board that fails to answer fails the read (`UNEXPECTED` 500) rather than under-count | a service token with `dispatch:read` (else 403); any other caller 401 |
| reserve a card *(placement)* | `PUT /v1/boards/:boardId/cards/:cardId/reservation` `{agentId, decisionId, ttlSeconds?}` → `{ reservation: { agentId, reservedUntil, decisionId, reservedBy } }`. Holds a ready card for one agent of the workspace for `ttlSeconds` (10–300, default 60): until then every other claimant passes the card over (`card_reserved` when nothing else is claimable), and the agent it is held for gets it ahead of any higher-priority card. Checked inside the claim only, so discovery and push still show the card to its agent. Expires on its own: a lapsed hold, or one whose card has left the stage it was made for, is no hold and is not shown. Cleared when the card is claimed (`card.claimed` then carries `reservationDecisionId`). The card read and board read show the live hold as `card.reservation`. `INVALID_RESERVATION` 400 (`decisionId` up to 128 of `A-Za-z0-9_.:-`, ttl out of range); `AGENT_NOT_FOUND`, `CARD_NOT_FOUND` 404; `CARD_NOT_CLAIMABLE` 409 and `AGENT_NOT_ELIGIBLE` 409, each with `detail.reasons` from the eligibility filter; `CARD_RESERVED` 409 while another decision holds the card for another agent (the same decision may move its hold; the same agent's hold is renewed) | a service token with `dispatch:reserve` for a board of its own workspace (else 403, or 404 for another workspace's board) |
| placement window *(scheduling)* | `PUT /v1/boards/:boardId/scheduling` `{placementWindowSeconds}` → `{ scheduling: { placementWindowSeconds } }`; `GET` reads it. 0 to 30 seconds; 0, the default, is off. On a board with a window, a card that becomes ready to claim (created in, moved, returned or resumed to an agent stage, queued again after a failed or reclaimed run, unblocked) records when, and until the window ends every claim passes it over unless it is reserved for the claimant (`placement_window` when nothing else is claimable). The card read shows `placementWindowUntil` while it lasts, and the board relays `card.ready` (`{boardId, cardId, stageKey, readyAt, placementWindowUntil, ts}`, treaty's [`card.ready.v1`](https://treaty.superjackfruit.com/events/card-ready-v1/)) at once. When no reservation comes, the window ends on its own. Setting 0 ends every open window. `INVALID_SCHEDULING` 400 | a service token with `dispatch:reserve` (`GET`: `dispatch:read` too) for a board of its own workspace |
| clear a reservation | `DELETE /v1/boards/:boardId/cards/:cardId/reservation` → 204, whether or not a hold was live; `CARD_NOT_FOUND` 404 | a service token with `dispatch:reserve`, or a person with `admin` on the workspace (board settings rights) |
| override a check *(human)* | `POST /v1/boards/:boardId/cards/:cardId/checks/:name/override` `{comment}`; a workspace owner or admin passes a pending check (or a failed one the card still waits on); `CHECK_OVERRIDE_NOT_ALLOWED` 403 for anyone else and every agent, `SEPARATION_OF_DUTIES` 403 for the producer, `CHECK_NOT_FOUND` 404, `CHECK_NOT_OPEN` 409 | human session |
| resume a waiting card *(human)* | `POST /v1/boards/:boardId/cards/:cardId/resume` `{comment, toStageKey?, expectedWaitId?}` | human session |
| archive a card *(human)* | `POST /v1/boards/:boardId/cards/:cardId/archive` `{expectedWaitId?, comment?}` | human session |
| cards waiting on a person *(sweep)* | `GET /v1/boards/:boardId/attention/pending` | agent token or human session, or a service token with `gates:read` (see the carrier sweep below) |
| a board's default decision timeout | `PUT /v1/boards/:boardId/decision-timeout` `{remindAfterMinutes?, escalateAfterMinutes?}` or `null` | human session, `manage` and a workspace owner or admin |
| create a broker approval request | `POST /v1/boards/:boardId/approval-requests` | service token, `approval-requests:write` |
| read a broker approval request back | `GET /v1/boards/:boardId/approval-requests/:approvalRequestId` | service token, `approval-requests:read` or `approval-requests:write` |
| questions waiting on a person, broker approval requests included *(carrier sweep)* | `GET /v1/boards/:boardId/elicitations/pending` | service token, `approval-requests:relay` (a person also sees them; an agent token does not) |
| a board's pending gates, one gate with how it was decided, manual deliveries still owed a link, and cards waiting on a person *(carrier sweep)* | `GET /v1/boards/:boardId/gates/pending`, `GET /v1/boards/:boardId/gates/:gateId`, `GET /v1/boards/:boardId/deliveries/pending` → `{ deliveries }`, `GET /v1/boards/:boardId/attention/pending` → `{ attention }`, each the body the agent and human routes answer | service token, `gates:read`, boards of its own workspace only (an agent token or a person reads them too); deciding a gate, recording a link, resuming and archiving stay human-only |

An unknown `:action` on a run returns `404 {"error":"unknown run action: …"}`; anything else
unmatched under `/v1/boards` returns `405 {"error":"method not allowed"}`.

- **`addReference` is not on the agent REST surface.** The route is behind a session cookie, so an
  agent cannot call it over REST at all — `superpipeline_add_reference` over MCP is the only agent path to
  it. [04 §3](./04-agent-contract.md) lists `addReference` as an agent verb; over REST it is not one.
- **There is no `discover` verb.** `GET /.well-known/agent-card.json` **does not exist** — nothing
  serves an AgentCard. `GET /v1/boards` exists but is human-auth, so an agent token cannot list
  boards over REST either. Agents find work by calling `claim` (capability-routed), or over MCP with
  `superpipeline_list_work`, which is the only board-discovery surface an agent credential can reach.
- **⚠️ There is no `Idempotency-Key` handling.** No route reads such a header and nothing de-dupes a
  replayed verb; the `idempotencyKey` field in the contract schemas is accepted and ignored. Earlier
  drafts (and [08 §5](./08-reliability-and-durable-execution.md)) describe this as shipped — it is
  not. What *is* idempotent today is narrower and real: reference upsert on `(cardId, url)`, and
  GitHub webhook delivery dedup on `X-GitHub-Delivery`. Treat every other verb as at-most-once from
  the client's side: a retried `complete` after a timeout may act twice.

### Auth (as shipped)

An agent presents its token as `Authorization: Bearer spa_…` (minted by "Connect an agent";
stored only as a SHA-256 hash in `agent_tokens`). The token carries the tenant, the agent identity
and the agent's registered capabilities, so the client never asserts them. The dev-mode
`X-Tenant-Id` / `X-Agent-Id` headers only work against a server run with `DEV_AUTH=true`
([12](./12-deploy.md)).

> **`@superpipeline/agent-sdk` is not a dependency you can take.** It is `private: true`, ships raw
> TypeScript with no build, and is **not published to npm** — nothing outside this repo can install
> it. [Its README](../packages/agent-sdk/README.md) is worth reading as a worked example of the loop
> below, but an external integrator implements these HTTP calls directly. The same is true of
> `@superpipeline/contract`: the zod schemas are the source of truth *inside* this repo, and a copy you
> vendor will not be kept in step with it.

**Error shapes differ by surface**, which is worth knowing before writing a client:

- REST board routes wrap the whole failed result: `{"error":{"ok":false,"code":"STALE_LEASE","message":"…"}}`
  — the code is nested at `error.code`.
- REST auth and routing failures are flat strings: `{"error":"a valid agent token is required"}`.
- MCP always returns HTTP 200 JSON-RPC; a business failure is `isError: true` with the body
  `{"error":{"code","message"}}` and no `ok` field.

Answering an elicitation is deliberately **not** an agent route: it is a human decision on a
tenant-shared board, so it sits behind the session cookie with gate resolution, and the board
refuses an answer from the agent that asked (`403 SEPARATION_OF_DUTIES`) on every surface — the same
rule that stops the producer of a gate approving it.

Agent tokens authorize the **agent routes only** — `POST /v1/boards/:id/claims`,
`GET /v1/boards/:id/runs/:runId`, `POST /v1/boards/:id/runs/:runId/:action` and
`GET /v1/boards/:id/gates/pending`. Board/card
administration is a human surface behind a session cookie, and a session cookie is *not* a
credential on the agent routes (a human moves work by moving a card or resolving a gate, never by
driving someone's run).

`gates/pending` is the one agent route that is **board-scoped rather than run-scoped**, and the
widening is deliberate. It exists for agentpod's reconciliation sweep (`charter →
decisions/2026-08-30-a-gate-closes-over-chat.md` §5): a `gate.pending` push retries five times and
then dead-letters, and a gate nobody was told about blocks a card indefinitely with neither side
looking. The board snapshot carries the same gates and is a human route — reaching it would have
meant the bridge minting an assertion for a person on a timer, which is a much larger thing to
allow than a read. It names no one, carries no authority, and resolves nothing: **an agent that can
see a gate still cannot answer one**, which stays a human decision behind the session cookie or a
hub-issued assertion for a real person.

Within the tenant, a token reaches **its own runs**: the authenticated agent is compared against
`run.agentId` on every run verb and on the run read ([04 §1](./04-agent-contract.md)), so
`{runId, leaseEpoch}` is not a bearer capability — `403 NOT_RUN_OWNER` on another agent's run,
distinct from the `409 STALE_LEASE` that means "your lease lapsed, re-claim". Both wires enforce it:
the MCP tools pass the token's agent into the same Board DO methods.

### The agent read surface

`GET /v1/boards/:boardId/runs/:runId` is the whole of what an agent may read **about work** —
`gates/pending` above is the only other read, and it is about approvals rather than runs:

```jsonc
{
  "run":  { "runId", "cardId", "stageKey", "leaseEpoch", "status", "outcome", "startedAt", "endedAt" },
  "card": { …the claimed card… },
  "stage": { …the card's current stage… },
  "handoff": { …the upstream stage's handoff… },
  "references": [ …the card's external links… ],
  "elicitations": [ …the questions this run asked, each with its answer once given… ]
}
```

`elicitations` is also **how a blocked agent gets unblocked**. An agent that asks a question
(`activity` type `elicitation`) keeps its lease and polls this same read until its question turns
`answered`; the answer arrives with no human credential and no second authorization rule, because
the run it already holds is the thing being read. A card that moves on without an answer marks the
question `cancelled` — a signal to stop waiting. Push (a WebSocket or a `work.available`-style
webhook) can shorten the wait later; it does not change who may read what.

It is **run-scoped, not board-scoped**, and authorized by the same predicate as the run verbs — *a
run belongs to the agent that claimed it* — so there is one ownership rule, not two:

- an agent reads a card **because it claimed it**, never by naming one (403 `NOT_RUN_OWNER` on
  another agent's run, 404 on an unknown one);
- no lease is required, so a finished run stays readable and an agent can confirm where its card
  landed (a reclaimed agent sees it lost the card);
- the whole-board snapshot (`GET /v1/boards/:id`) — every card, every gate, board-wide cost and the
  GitHub config — stays **human-only**, as does listing boards or cards. A board is shared by a
  tenant's agents; one agent's spec, handoff and output are not another's to read, and an agent
  cannot enumerate the board it works on.

Agents find work through `claim` (capability-routed) rather than by browsing, so a read surface
wider than "the run I hold" would buy nothing and leak across every agent in the tenant.

## 4. Outbound webhooks (push dispatch)

Pull is the default ([04 §3](./04-agent-contract.md)); push is an **accelerator** that just tells
an agent to call `claim`. Modeled on A2A **PushNotificationConfig**:
- Config: `{ url, token, authentication: { schemes: ["Bearer"], credentials } }`, registered per
  agent/board.
- Events: `work.available` (a card the agent can claim entered a stage), `gate.pending` (a card
  is waiting on a human's approval; a subject-bound gate carries `approvalSubject` `{id, digest,
  schema, revision, expiresAt, preview, previewComplete}`, and a gate offering a choice of
  variants carries `approvalSubject: { variants: [{ id, label, subject }] }` with no top-level `id`
  or `digest`, each `subject` the usual envelope with its preview bounded to an equal share of
  16,000 bytes — see [implementation/variant-gates](./implementation/variant-gates.md)), `delivery.pending` (a post approved for manual delivery
  still owes its live link; offers `record_live_url`, and `switch_to_automatic` only when the
  approval's preview was complete; read back by the hub's sweep at `GET …/deliveries/pending`,
  agent-or-human like `gates/pending`, until a link is recorded, the mode is switched or the
  approval expires), `elicitation.pending` (an agent's question; each option carries `meaning`,
  `needsComment` and, when known, `scope` (`once`/`run`/`always`) and `requires`
  (`workspace-admin`); a strict decision or a poster-bound harness permission carries
  `approvalSubject` `{id, digest, schema, revision, expiresAt, preview, previewComplete}`, and an
  approving answer to it must send `subject: {id, digest}` back to `POST …/elicitations/:id/answer`
  or it is refused `APPROVAL_SUBJECT_MISMATCH`; read back at `GET …/elicitations/pending` — see
  [implementation/salaam-strict-decisions](./implementation/salaam-strict-decisions.md); a broker
  approval request arrives on the same event with `approvalRequestId`, but only to a push config a
  service registered with `approval-requests:relay`, never to an agent's — see
  [implementation/waiting-cards-and-broker-approvals](./implementation/waiting-cards-and-broker-approvals.md)),
  `attention.pending` (a card parked on a person for `repeated-failure`, `blocked` or
  `not-authorised` — never a question or a review, which have their own events — with its
  `waitId` and the options `resume_here`, `resume_at:<stageKey>` and `archive`; read back at
  `GET …/attention/pending` for as long as that wait stands — see
  [implementation/waiting-cards-and-broker-approvals](./implementation/waiting-cards-and-broker-approvals.md)),
  `decision.reminded` and `decision.escalated` (a waiting decision passed its stage's
  `timeout`; `{ event, boardId, boardName, cardId, cardTitle, stageKey, stageName, decisionKind:
  gate|question|delivery|attention|checks, decisionId, waitingSince, remindedAt | escalatedAt, ts }`, each
  at most once per wait; the four pending events above carry the deadlines as `deadline: {
  remindAt?, escalateAt? }` when a timeout applies — see
  [implementation/decision-timeouts](./implementation/decision-timeouts.md)),
  `gate.approval_recorded` (an approval on a gate whose stage needs a `quorum`, short of it: `{
  event, boardId, cardId, gateId, approval: { principalId, at, variantId? }, quorum: { required,
  from: deciders|admins, approvals } }`; `gate.pending` carries the same `quorum` on such a gate
  — see [implementation/quorum-gates](./implementation/quorum-gates.md)),
  `decision.released` (a held approval reached its release time: `{ event, boardId, cardId,
  gateId, decision, releaseAt, releasedAt, outcome: released|blocked, reason? }`) and
  `decision.pulled_back` (a held approval was pulled back: `{ event, boardId, cardId, gateId,
  pulledBackBy, at, comment }`); `gate.pending` carries `release: { holdForMinutes?, notBefore? }`
  when an approval would wait, and `GET …/gates/:gateId` adds `heldUntil`, `releasedAt` and
  `pulledBack` — see [implementation/release-time](./implementation/release-time.md)),
  `check.failed` (a machine check failed and the card went back: `{ event, boardId, cardId,
  cardTitle, stageKey, arrivalId, check: { name, provider: ci|verdict, status: failed, detail?, url? }, returnedTo }`,
  `returnedTo` null when it could not go back and stopped for a person) and `check.overridden` (a
  workspace owner or admin passed one by hand: `{ event, boardId, cardId, cardTitle, stageKey,
  arrivalId, check: { name,
  provider, status: overridden }, by, comment, at }`); `gate.pending` and `GET …/gates/:gateId`
  carry `checks: [{ name, provider, status, url? }]` when the gate's stage had checks — see
  [implementation/machine-checks](./implementation/machine-checks.md)),
  and `cards.stale` (the daily stale-card digest: `{ event, boardId, boardName, cards: StaleCardView[], ts }`,
  one delivery per sweep that has a card not reported in the last 24 hours — see
  docs-site `use/stuck-cards`). Those are `PUSHED_EVENTS` (`apps/api/src/push/events.ts`).
- **Record events** (`RECORD_EVENTS`): `card.created`, `card.updated`, `card.moved`,
  `card.advanced`, `card.completed`, `card.rejected`, `card.failed` (kept for subscribers, not sent
  today), `card.blocked`, `card.deleted`, `card.resumed`, `card.comment.added`,
  `card.comment.deleted`, `gate.resolved`, `link.added` and `link.removed`. Each body is `{ event,
  boardId, seq, ts, cardIds }` and nothing more: the subscriber reads the cards back with its own
  credential. A service needs `push:write` to subscribe to them, and `approval-requests:relay` to
  subscribe to the decision events (`DECISION_EVENTS`, every pushed event above but
  `work.available` and `cards.stale`); a service may subscribe to nothing else.
- Nothing else can be subscribed to: a config naming any other event is refused `UNKNOWN_EVENT`.
  `run.reclaimed` is an attempt's end reason, not an event, and no `card.canceled` event exists.
- **Delivery is at least once**: the row is queued in `push_deliveries` in the transaction that
  made the change, the Board DO's alarm drains it with retries and backoff (below), and each
  delivery is **HMAC-signed** with the config's token; the receiver verifies and may then `claim`.
  There is no Queue or Workflow binding. SSRF defense: push URLs must be public http(s) (below).

### Implementation (P7)

The Board DO owns the subscriptions and the delivery queue. `registerPushConfig({agentId, url, token,
capabilities, events})` stores a config (http(s)-only — the SSRF guard; `POST …/push-configs`). An
**agent registers its own** with its bearer token (scope `claim`; the subscriber is the token's agent,
never a header) — this is how agentpod's hub subscribes each board it works to `gate.pending`,
`elicitation.pending` and `delivery.pending` (and `attention.pending` once it carries it),
refreshing it every sweep. A person may still register one for a named agent
with `X-Agent-Id`. (Until 2026-10-07 the route was human-only, so the hub could not subscribe and
no production board had a config: every gate reached its room via the hub's 5-minute sweep.) When a
card becomes **claimable** (created at / advanced into / released or reclaimed back to a
capability-owned stage), `notifyWorkAvailable` queues a `work.available` delivery into `push_deliveries`
for every subscribed config a claim would hand the card to — the claim path's own matcher
(`stageMatches`), so a stage routed by `requires` (`all`/`any`) reaches every config meeting it and an
agent-owned stage only that agent. A config's `capabilities` are chosen as a claim chooses them (an
agent token's own catalog row, else the body) and expanded through the workspace's implication edges
when it registers; registering again picks up edges added since. So an agent is only pinged about work
it could actually claim. A card under a live reservation is announced to the agent it is held for
only, and reserving a card pings that agent; when a hold lapses nobody is pinged again (nothing sweeps
for expiry), so the others find the card on their next claim, within their poll interval. `dispatchPushDeliveries(sender)` drains pending rows and POSTs
each (`src/push/deliver.ts`) on the relay's envelope (treaty phase 2, ruling 1): the CloudEvent in
HTTP binary mode under the event's id, `<boardId>:<seq>` (`seq` from the board's `events` log, shared
by every row of the event, relay included), **signed** `x-treaty-signature: t=…,v1=…` with the
config's token over `<t>.<id>.<body>` (treaty's `signDelivery`), and nothing else: receivers verify
it with treaty's `verifyDelivery` and read the event's name from `ce-type`. The older
`X-Superpipeline-Signature` (HMAC over the body alone) and `X-Superpipeline-Event` are no longer
sent. Treaty's vectors (`fixtures/cloudevents/push-delivery.json`) pin the headers exactly.
`POST …/push/dispatch` triggers a drain; `GET …/push/deliveries` inspects the queue. URLs are checked
against an **SSRF denylist** (`src/push/ssrf.ts` — only public http(s); blocks localhost, loopback,
RFC1918, link-local/169.254 metadata, IPv6 ULA/link-local).

- **At-least-once, within a cap.** A `failed` delivery is retried: the drain re-picks rows in
  `status IN ('pending','failed')` while `attempts < MAX_PUSH_ATTEMPTS` (5), and an exhausted row
  is dead-lettered to `status = 'dead'` rather than deleted, so a delivery nobody could receive
  stays visible in `GET …/push/deliveries`. Only a transient failure is retried, by the relay's
  rule (treaty's receiver status contract, `isRetryable`): 408, 429, 5xx, or no answer within
  `PUSH_TIMEOUT_MS` (10 s). Any other 4xx is the receiver refusing the event for good, and the
  row is dead-lettered at once.
- **The alarm drains the queue** (`alarm()` → `dispatchPushDeliveries`), with backoff doubling
  from `PUSH_DRAIN_BASE_MS` (5s) off the least-tried pending row: 5s, 10s, 20s, 40s, 80s. The DO
  has one alarm and two jobs, so `scheduleReclaim` sets whichever of the reclaim deadline and the
  next drain comes first — the later job must never cancel the earlier one.

  > **Corrected 2026-08-30.** This section previously said the slice was *"at-most-once — a
  > `failed` delivery is terminal (not retried)"*. Retry and dead-lettering were already built;
  > the doc had not caught up. The real gap was narrower and worse: `dispatchPushDeliveries` was
  > reachable **only** from `POST …/push/dispatch`, so nothing drained the queue unattended and a
  > queued delivery sat pending until something outside the board poked it. Survivable for
  > `work.available`, which has pull underneath it; not survivable for `gate.pending`, which has
  > nothing underneath it — a gate that never rings is a card blocked forever on an approval
  > nobody was asked for. Found while implementing
  > `charter → decisions/2026-08-30-a-gate-closes-over-chat.md`.

- **⚠️ Remaining**: **URL ownership-verification** (the literal-IP denylist doesn't stop DNS
  rebinding — a host allowlist / challenge-response is the durable fix). **Durable transport**
  (Cloudflare **Queue** → **Workflow**) remains the heavier upgrade; the alarm above buys the same
  at-least-once property for a fraction of it. (Shipped since: the record events and every decision
  event above, and a human session on `POST …/push/dispatch` (`work`) and `GET …/push/deliveries`
  (`read`).)

### The suite's event relay

A deployment with both `RELAY_URL` and `RELAY_TOKEN` (the relay's producer token, a secret) also
publishes `RELAYED_EVENTS` (`apps/api/src/push/relay.ts`) to the suite's event relay, beside the
direct push, which keeps running:

- **What**: every board-chat event — `gate.pending`, `elicitation.pending`, `delivery.pending`,
  `attention.pending`, `decision.reminded`, `decision.escalated`, `gate.approval_recorded`,
  `decision.released`, `decision.pulled_back`, `check.failed`, `check.overridden` — plus
  `card.ready`, which a board with a placement window sends when a card becomes ready to claim;
  and, since treaty phase 2 (ruling 3), every record event (`card.*`, `gate.resolved`, links) and
  `work.available`, relayed once per event while its direct push stays per-agent. `cards.stale`,
  a digest for the configs that asked, is not relayed.
- **How**: a CloudEvent in HTTP binary mode (`@superjackfruitlabs/treaty-cloudevents`), POSTed to
  `RELAY_URL/v1/events/evt.<tenant>.superpipeline.<entity>.<verb>` with `Authorization: Bearer
  RELAY_TOKEN`; type `com.superjackfruit.superpipeline.<entity>.<verb>.v1`, `dataschema` from
  treaty's catalog (an event with no schema is refused, so it can only dead-letter), `source`
  `/superpipeline/boards/<boardId>`, `time` the body's `ts`. The data is the push body.
- **The outbox**: each producer queues one more `push_deliveries` row (config id `relay`) in the same
  transaction as its push. The drain sends it and retries it like any push, dead-lettering after
  `MAX_PUSH_ATTEMPTS`. Its id is the event's, `<boardId>:<seq>`, the same as the event's direct push
  rows, so a retry the relay already stored is a duplicate there, not a second event, and a consumer
  receiving both paths applies it once.
- Either setting unset: nothing is published to the relay, and every event still reaches the push
  configs subscribed to it (a standalone board needs no relay).

**`gate.pending` fan-out is by subscription only**, deliberately unlike `work.available`. That one
asks *who could claim this stage* and matches on capability; a gate asks *who owns this card*, and
its owner is a human. Copying the capability match would deliver approval requests to whichever
agents advertise the review stage's capability — and, because a review stage is human-owned, to
nobody at all.

## 5. Harness adapters (the "any harness, anywhere" layer)

Every harness exposes the same capabilities behind one **adapter interface** — the wire-level
analog of Vibe Kanban's `StandardCodingAgentExecutor`:

| Adapter capability | Meaning |
|---|---|
| `start(card, context)` | Begin a run for a claimed card with the self-contained context bundle |
| `followUp(message, resume?)` | Send human feedback / gate decision into a live run (optionally resume from a point) |
| `applyProfile(profile)` | Apply model/permissions/autonomy overrides (see §7) |
| `normalizeEvents(native) → envelope[]` | Translate the harness's native stream into §1 envelopes |
| `capabilities()` | Advertise skills/models (its A2A AgentCard) |
| `availability()` | Is it installed/authenticated/online |

**ACP alignment.** The [Agent Client Protocol](https://agentclientprotocol.com) is already spoken
by Gemini CLI, Copilot CLI, and Qwen; we treat ACP as a **first-class native transport** an
adapter can wrap, alongside MCP-client and REST. **⚠️ OPEN**: ship an ACP bridge in v1 vs
fast-follow.

### Per-harness connection guide

| Harness | How it connects | Notes |
|---|---|---|
| **Claude Code** | Remote **MCP client** in `.mcp.json` (`type:"http"`, `url`, `headers`/`headersHelper`); run headless `claude -p --input-format stream-json --output-format stream-json` | Strongest fit; dynamic per-task auth headers; `normalizeEvents` parses `stream-json` |
| **OpenAI Codex** | Remote MCP via `experimental_use_rmcp_client=true` + `[mcp_servers.superpipeline]` (`url`, `bearer_token_env_var`); run `codex exec --json` | NDJSON event stream; per-task header injection rougher |
| **OpenCode** | Remote MCP in `opencode.json`; **native REST/SSE** via `opencode serve` (`/session`, `/global/event`) | Can drive over REST without MCP at all |
| **Cloudflare Agents** | Hosts MCP client *and* REST/webhook listener; `addMcpServer(url,{headers})` | The natural webhook/REST front-end + MCP hub for the others |
| **Any (REST)** | Poll `claim`, post activities/heartbeats, complete | Lowest common denominator; works everywhere |

A thin **reference worker** (a Cloudflare Agent) ships in v1 to prove the loop and serve as the
copy-paste starting point for operators.

## 6. Inbound triggers — many sources, one Task path

Convergent industry pattern (Devin/Factory/Cursor/Copilot): **`@mention` or label/assignment on
an existing tracker → a task.** Superpipeline models every trigger as an **adapter that funnels into one
`createCard` path**, attaching the originating resource as a reference + context:

- **API/SDK** — `POST /v1/boards/:id/cards`.
- **GitHub issue** — issue labeled/assigned → card created, issue attached as a reference
  ([06](./06-external-references.md)).
- **Slack** — `@superpipeline <task>` → card created in a default board.
- **Webhook** — generic inbound.
- **Schedule** — recurring cards via a Workflow cron.

No source is special-cased; each just produces a card with provenance.

**Implementation (P7)**: the funnel is `createCardFromTrigger({title, ownerUserId, source})` — create a
card and attach the originating resource as a reference (`apps/api/src/board/board-do.ts`). Wired:
**API** (`POST …/triggers` — the generic inbound path) and **GitHub issue** (`issues.opened` →
card+reference when `issueTrigger` is enabled via `PUT …/github`). **⚠️ Remaining**: Slack
(`@superpipeline` — needs the Slack app from P7's notifications gap) and Schedule (a Workflow cron); both
reuse the same funnel, only the adapter differs.

## 7. Agent profiles (configuration as data)

A **profile** is a reusable, named bundle: `{ harness, model, permissionPolicy, autonomyLevel,
capabilities }` (Vibe Kanban variants × Factory autonomy levels). Profiles are tenant-scoped,
editable via GUI **and** as a checked-in JSON file, and selected when an agent claims / when a
stage dispatches. An **Attempt** ([03](./03-card-lifecycle.md) / [07](./07-realtime-and-ui.md))
pins the profile it ran under, so re-running a card under a *different* profile is a first-class,
comparable operation.

**Implementation (P7)**: profiles are board-scoped data — `setProfile({key, harness, model,
permissionPolicy, autonomyLevel, capabilities})` / `getProfiles` (`GET/POST …/profiles`). `claim`
accepts a `profileKey`, recorded on the run, so the **attempt pins its profile** (surfaced in the
attempts comparison). Per-stage routing is a `StageDef.routing` field (`pipeline` | `manager`,
default pipeline). **⚠️ Remaining**: **tenant-scoped** profiles + the checked-in-JSON/GUI editing
surface (this slice is per-board); enforcing `permissionPolicy`/`autonomyLevel` at dispatch; and the
**manager** routing *behavior* (the field round-trips today; a manager agent orchestrating sub-agents
is a follow-up). Additional harness adapters (Codex NDJSON, OpenCode SSE, ACP bridge) follow the
Claude `normalizeEvents` pattern (docs/07 §1) once their wire formats are pinned.


## MCP request limits

HTTP MCP requests are limited to 1 MiB. Tool arguments may contain at most
10,000 array elements and object keys in total, including unknown fields. An
oversized body returns HTTP 413; excessive argument structure returns a tool
error before the tool runs. Send references or smaller batches for larger work.
