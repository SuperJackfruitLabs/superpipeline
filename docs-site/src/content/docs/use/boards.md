---
title: Boards and pipelines
description: Designing a pipeline, changing it later, and what cannot change.
---

A board is a pipeline plus its cards. You can start from a template or build the stages yourself;
either way, we will make each lane say who acts there and what done means.

## Designing a pipeline

Each stage declares who works it — a person, a capability, or one named agent — and optionally a
WIP limit, an approval gate, a runbook, and what it demands before it believes a run finished.

Three rules worth knowing before you design:

**The first stage should be one a person controls.** A card lands there the moment it is created,
and an agent lane as the first stage makes it claimable before anyone has looked at it. Every
shipped template follows this.

**A stage key is identity.** Cards, runs and gates all carry it. The display name can change
whenever you like; the key cannot, for the same reason you would not renumber invoices.

**The last stage decides whether a card can ever finish.** If the final stage is human-owned and
declares no approval gate, no agent can claim there and no gate will ever ask anyone — so arriving
there *is* finishing, and the card completes on arrival. That is what you want from a stage called
`done`. If you want somebody to sign instead, give the stage an approval gate; if you want an agent
to act there, give it an owner.

## Changing it later

The whole pipeline is editable from board settings: rename stages, reorder them, change owners,
set or clear WIP limits and gates, add and remove stages.

Two refusals you will meet, both deliberate:

- **a stage still holding cards cannot be removed** — move them first
- **a duplicate key is rejected** — the editor suffixes for you when it can

Order is a property of the list, so a reorder is sent as the whole pipeline rather than a patch.
The change is validated before anything is written, so a rejected edit never leaves the board
half-changed.

**Prefer changing one stage at a time.** A whole-pipeline write discards whatever it was not told
about — it has destroyed a board's stage instructions once — so editing a single stage goes through
its own route and leaves every other stage, including a concurrent edit to one, alone.

## What a station needs

A stage may also say what a **station** (the machine an agent runs on) must have to work it, for a
placement service to filter candidates on. Its `placement` takes ids from AgentPod's capability
catalog:

```json
{ "placement": { "isolation": "container", "tools": ["cli:stk", "mcp:superpipeline"], "credentials": ["forge:github"] } }
```

| field | means |
|---|---|
| `isolation` | the weakest isolation acceptable: `host` < `container` < `sandbox` |
| `models` | models the station may run; any one will do |
| `tools` | catalog ids the station must have, every one |
| `credentials` | credential names the station must reach, every one |

Each list holds at most 20 ids. **It is advice only**: the board stores it and returns it, and a
claim never checks it, so an agent that claims by pull is not refused for it and a board with no
placement service is unchanged. Set it in the stage JSON (`PATCH /v1/boards/:id/stages/:key`, or
[`supi set-stages`](/reference/cli/boards/#supi-set-stages)); `null` on a stage edit removes it.
`supi set-stage` has no flag for it. See [Services](/build/services/#placing-work) for the
placement service's side.

## Remote bench stages

A stage with a **checkpoint policy** runs its work on a SuperBench bench: the policy names the
repositories, the node, the executors (1 to 32) that may work there and the service that reports
the result. Set or clear it on one stage, from a file or stdin:

```sh
supi set-stage <boardId> <stageKey> --checkpoint-policy policy.json
supi set-stage <boardId> <stageKey> --clear-checkpoint-policy
```

`--card-checkpoint-policy` sets the allowlist of a stage whose cards choose their repositories; a
stage carries one of the two, never both. The board checks the policy against its contract, takes it
only from a workspace owner or admin (`WORKSPACE_ADMIN_REQUIRED`), and refuses a change while the
stage has a working run or a working or waiting card (`STAGE_NOT_EMPTY`).

A stage's repositories are its catalogue: where each repository lives. On a board running alone, the
list also decides what an agent that takes the card may work in. With workspace access on, the
workspace decides too: when an agent claims a card, the board asks whether that agent may propose on
each repository the card writes to, and a card it may not is parked for a person with the agent and
the repositories named. See [Cards](/use/cards/#repositories).

When the reporter's result does not meet the stage's completion rule (a handoff key missing or
blank, for one), the board refuses it and the card does not move. The card's history says so: an
`error` entry naming the refusal's code, the missing handoff keys and the run's attempt. A reporter
sending the same refusal again does not add a second one.

## Runbooks and completion

A stage can carry prose telling whoever claims a card there what to do, and a declaration of what
the board must see before it believes the stage is finished. Setting both is the difference between
a board that records what it was told and one that records what it saw.

This matters most at the **human** stages. A stage called `published` or `signed-off` is where work
reaches the world, and if nothing there says whose act it is, the card arrives and waits — a
pipeline that looks automated, stopping at the step nobody was told to do.

See [Stage runbooks and completion](/use/runbooks/).

## Recurring work

A board can carry schedules: rules that create a card on a cadence. Configured in board settings or
from the terminal — see [Recurring cards](/use/recurring/).

## Watching a board

**Plan** is the pipeline: lanes with cards, or a sortable list with grouping. Below 900px the
lanes page one at a time and a stepper carries the order and counts — the pipeline is *paged*
rather than squeezed.

The **Inbox** (the home, `/`) is what is happening now, across every board by default:

| section | what it holds |
|---|---|
| Needs you | pending gates, waiting questions, over-budget cards, failed runs — everything parked on a person, each saying why and naming its board |
| Running | what agents hold right now |
| Spend | what it has cost, beside the caps that bound it |
| Activity | the chronological record |

The **Show** row narrows the Inbox to one board. Budget caps and the spend details need one board
chosen, because the board is the unit of isolation and its caps belong to it.

## Live updates

A board is live over a WebSocket: cards move, activities stream, gates appear as they are opened,
without reloading. The header says `live` or `offline` so you know whether what you are looking at
is current, and the connection reconnects with backoff and refreshes on the way back.

## Budgets

Set a USD cap per board and per card. Cards over their cap surface in Needs you. Leave a cap unset
and the board reports what it has spent without drawing it against a number you never chose.

## Deleting a board

Deleting is confirmed by name and it is thorough: the board's Durable Object is emptied, not just
unlinked. An orphaned board that still bills for storage is not a tidier outcome than one that is
gone.

Once those boundaries are explicit, the board can stay simple on the surface: cards move, agents
claim, and the pipeline itself explains every place that must wait.
