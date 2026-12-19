---
title: "Approval gates"
description: "supi gates, approve, delivery, reject, request-changes and access."
sidebar:
  label: "Gates"
  order: 6
---

<!-- Generated from packages/cli/src/commands.ts by `pnpm -F @superpipeline/cli reference`. Do not edit by hand: CI fails when this file differs from what the generator writes. -->

What is waiting on a human, and deciding it. Deciding a gate is the human half of the control pair: an agent credential is refused on every decision verb, whatever scopes it carries. `access` lists and decides agents' requests for repository access, which only a workspace owner or admin may grant.

Every command here also takes `--json` and `--help` — see [the overview](/reference/cli/).

## `supi gates`

Every gate on the board that is open and waiting for a decision, with the card it holds. A gate on an archived card is never listed: archiving cancels it.

```sh
supi gates <boardId>
```

| argument | meaning |
|---|---|
| `<boardId>` | the board, as `brd_…` (see `supi boards`) |

**Who may run it**

- **A person:** `viewer` or above in the workspace.
- **An agent token:** any; no scope is checked.

**Calls** `GET /v1/boards/:boardId/gates/pending`

**Prints** one gate per line; `--json` for the server's response.

**Exit status** `0` on success. `1` when:

- `<boardId>` is missing
- there is no usable credential, or the server refuses it (401) or the act (403), or answers any other error

**Example**

```sh
supi gates brd_8f2c…
```

## `supi approve`

Approves a generic gate. For an immutable publishing approval, `--delivery manual|automatic` reads the gate and binds that exact frozen subject and digest to the chosen delivery mode.

```sh
supi approve <boardId> <gateId> [--comment "why"] [--delivery manual|automatic]
```

| argument | meaning |
|---|---|
| `<boardId>` | the board, as `brd_…` (see `supi boards`) |
| `<gateId>` | the gate (see `supi gates <boardId>`) |

| flag | type | default | meaning |
|---|---|---|---|
| `--comment "why"` | string | no comment | recorded with the decision and shown to whoever reads the card |
| `--delivery manual\|automatic` | one of `manual`, `automatic` | plain approval for a generic gate | for an immutable publishing approval, bind the frozen digest to manual or automatic delivery |

**Who may run it**

- **A person:** `member` or above in the workspace.
- **An agent token:** refused, whatever scopes it carries.

**Calls** `GET /v1/boards/:boardId/gates/:gateId`, then `POST /v1/boards/:boardId/gates/:gateId/resolve`

**Prints** JSON: the resolved gate.

**Exit status** `0` on success. `1` when:

- `<boardId>` or `<gateId>` is missing
- `--delivery` is not manual or automatic
- the gate has no immutable approval subject
- there is no usable credential, or the server refuses it (401) or the act (403), or answers any other error

**Example**

```sh
supi approve brd_8f2c… gat_19c0… --comment "checked the diff"
supi approve brd_8f2c… gat_19c0… --delivery manual --comment "I will post it"
```

## `supi delivery`

Changes only delivery mechanics for an already approved immutable subject. Give exactly one of `--mode`, `--live-url`, or `--remind-at`; switching modes does not require a fresh approval because the digest stays unchanged.

```sh
supi delivery <boardId> <gateId> [--mode manual|automatic] [--live-url https://…] [--remind-at ISO timestamp]
```

| argument | meaning |
|---|---|
| `<boardId>` | the board, as `brd_…` (see `supi boards`) |
| `<gateId>` | the gate (see `supi gates <boardId>`) |

| flag | type | default | meaning |
|---|---|---|---|
| `--mode manual\|automatic` | one of `manual`, `automatic` | — | switch delivery mode without changing the approved digest |
| `--live-url https://…` | string | — | record the URL of a manually published post |
| `--remind-at ISO timestamp` | string | — | if no live URL exists then, remind the person and offer automatic delivery |

**Who may run it**

- **A person:** `member` or above in the workspace.
- **An agent token:** refused, whatever scopes it carries.

**Calls** `POST /v1/boards/:boardId/gates/:gateId/delivery`

**Prints** JSON: the card and its updated delivery state.

**Exit status** `0` on success. `1` when:

- `<boardId>` or `<gateId>` is missing
- not exactly one delivery update is given
- `--remind-at` is not a timestamp
- there is no usable credential, or the server refuses it (401) or the act (403), or answers any other error

**Example**

```sh
supi delivery brd_8f2c… gat_19c0… --remind-at 2029-01-02T03:04:05Z
supi delivery brd_8f2c… gat_19c0… --mode automatic
```

## `supi reject`

Rejects the gate. The card stops in the `rejected` state where it stands — refused, not returned for rework. Use `request-changes` to send it back.

```sh
supi reject <boardId> <gateId> [--comment "why"]
```

| argument | meaning |
|---|---|
| `<boardId>` | the board, as `brd_…` (see `supi boards`) |
| `<gateId>` | the gate (see `supi gates <boardId>`) |

| flag | type | default | meaning |
|---|---|---|---|
| `--comment "why"` | string | no comment | recorded with the decision and shown to whoever reads the card |

**Who may run it**

- **A person:** `member` or above in the workspace.
- **An agent token:** refused, whatever scopes it carries.

**Calls** `POST /v1/boards/:boardId/gates/:gateId/resolve`

**Prints** JSON: the resolved gate.

**Exit status** `0` on success. `1` when:

- `<boardId>` or `<gateId>` is missing
- there is no usable credential, or the server refuses it (401) or the act (403), or answers any other error

**Example**

```sh
supi reject brd_8f2c… gat_19c0… --comment "out of scope"
```

## `supi request-changes`

Returns the card to the stage the gate names for rework, where it is claimable again. The comment is required: it is merged into the handoff the next run reads, so a request with nothing said would re-queue the work with no instruction.

```sh
supi request-changes <boardId> <gateId> --comment "what to change"
```

| argument | meaning |
|---|---|
| `<boardId>` | the board, as `brd_…` (see `supi boards`) |
| `<gateId>` | the gate (see `supi gates <boardId>`) |

| flag | type | default | meaning |
|---|---|---|---|
| `--comment "what to change"` | string | **required** | what to change. It becomes the rework instruction the next run reads |

**Who may run it**

- **A person:** `member` or above in the workspace.
- **An agent token:** refused, whatever scopes it carries.

**Calls** `POST /v1/boards/:boardId/gates/:gateId/resolve`

**Prints** JSON: the resolved gate.

**Exit status** `0` on success. `1` when:

- `<boardId>` or `<gateId>` is missing
- `--comment` is missing (`request-changes needs a reason.`)
- there is no usable credential, or the server refuses it (401) or the act (403), or answers any other error

**Example**

```sh
supi request-changes brd_8f2c… gat_19c0… --comment "add a test for the expired-token path"
```

## `supi access`

An agent asks for repository access with `stk access request`; the workspace hosts the ask on a board as an approval request (`apr_…`) whose subject is `access-request/v1`. With only `<boardId>`, lists the board's pending access requests: who asked, for which system, resource and access, for how long, on which card, why, and by when it must be decided. With an `<approvalRequestId>`, prints that request's full preview, every field as the workspace wrote it, with its subject id and digest.

`--grant` or `--deny` prints the same preview, then answers, binding the subject id and digest from that one read: what is granted is what was shown, never a subject read again afterwards. A request whose preview was cut is not granted from here. The server refuses an answer whose subject no longer matches, or that comes after the request expired. Only access requests are listed; a broker's `stk-capability/v1` approvals are not.

```sh
supi access <boardId> [<approvalRequestId>] [--grant] [--deny]
```

| argument | meaning |
|---|---|
| `<boardId>` | the board, as `brd_…` (see `supi boards`) |
| `<approvalRequestId>` | one request, as `apr_…` (see `supi access <boardId>`). Without it, every pending access request is listed (optional) |

| flag | type | default | meaning |
|---|---|---|---|
| `--grant` | boolean | off: only show the request | grant the request after printing its full preview, bound to the exact subject shown |
| `--deny` | boolean | off: only show the request | deny the request after printing its full preview, bound to the exact subject shown |

**Who may run it**

- **A person:** `viewer` or above in the workspace.
- **An agent token:** refused, whatever scopes it carries.

Granting needs a workspace `owner` or `admin`, denying `member` or above; the server decides both. An agent token is shown no approval requests and cannot answer one.

**Calls** `GET /v1/boards/:boardId/elicitations/pending`, then `POST /v1/boards/:boardId/elicitations/:approvalRequestId/answer`

**Prints** the pending access requests, or one request's preview; with `--grant`/`--deny`, the preview and then the decision (state, who decided). `--json` for the server's responses.

**Exit status** `0` on success. `1` when:

- `<boardId>` is missing
- `--grant` or `--deny` without an `<approvalRequestId>`, or both together
- the request is not a pending access request on this board
- `--grant` on a request whose preview was cut
- there is no usable credential, or the server refuses it (401) or the act (403), or answers any other error

**Example**

```sh
supi access brd_8f2c…
supi access brd_8f2c… apr_51d0…
supi access brd_8f2c… apr_51d0… --grant
supi access brd_8f2c… apr_51d0… --deny
```
