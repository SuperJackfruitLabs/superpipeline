/** Worker bindings + config (docs/02-architecture.md). */
export interface Env {
  /** Proposed policy administration only. Unset by default; no repository deployment opts in. */
  PROPOSED_CHECKPOINT_POLICY?: string;
  /** Proposed settlement/read API. Unset until the accepted decision’s enablement gates are verified. */
  PROPOSED_CHECKPOINT_SETTLEMENT?: string;
  /** Proposed source-admission/read protocol only. Unset means no endpoint.
   * Keep unset until issuer provisioning and the accepted decision’s enablement gates are verified. */
  PROPOSED_CHECKPOINT_SOURCE?: string;
  /** The app's public origin, used to build URLs shown to people (the GitHub webhook URL). Plain var in wrangler.jsonc. */
  PUBLIC_APP_ORIGIN?: string;
  /** D1 catalog — tenants, users, memberships, boards index, agents, agent_tokens (P0). */
  DB: D1Database;
  /** One Board Durable Object instance per (tenant, board) — the live authority (P1). */
  BOARD_DO: DurableObjectNamespace;

  // ----- auth (real human login + agent tokens) -----
  /** HMAC key for signing session cookies (secret). */
  SESSION_SECRET?: string;
  /** GitHub OAuth app credentials (secret) for human sign-in. */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Public origin of the app (OAuth redirect + post-login redirect), e.g. https://superpipeline.example.com. */
  APP_URL?: string;
  /**
   * Base URL of the suite's token issuer, e.g. https://hub.agentpod.dev
   * (charter decisions/2026-08-15-one-issuer-and-offline-verification.md).
   *
   * Optional, and absent means the hub-token path is simply off: a standalone
   * board must keep working with no issuer anywhere, which is the same posture
   * the tenant external mapping takes.
   */
  HUB_ISSUER?: string;
  /**
   * The suite's event relay (treaty plan step 7). Both set: every event in `RELAYED_EVENTS`
   * (push/relay.ts: the board-chat events and `card.ready`) is also published to the relay as a
   * CloudEvent, beside the direct push. Either unset: nothing is published to it.
   */
  RELAY_URL?: string;
  /** The relay's producer token for this deployment (secret). */
  RELAY_TOKEN?: string;
  /** Superlibrary's audience (spec §9 Embedding). Set: the card drawer may ask for a token for it. Unset: no library. */
  SUPERLIBRARY_AUDIENCE?: string;
  /**
   * 'true' once the organization plane links Superlibrary's audience to this deployment's web client.
   * Then /auth/login authorizes it too, so the drawer's library grant can succeed. Unset: it is not
   * asked for at authorize (an unlinked resource would fail the whole sign-in) and the library grant
   * is declined (invalid_target), which the drawer says plainly.
   */
  PLANE_LIBRARY_LINKED?: string;
  /**
   * The Organization plane (accounts `2026-10-06-issuer-contract.md` §1). **`ORG_PLANE_ISSUER` is the
   * switch**: unset means this deployment verifies the hub's tokens exactly as before. Set means it
   * verifies the plane's tokens and refuses the hub's — there is no dual-accept. Set with any of
   * the other three missing or malformed fails closed (`orgPlaneMode` → `invalid`).
   */
  ORG_PLANE_ISSUER?: string;
  ORG_PLANE_JWKS_URL?: string;
  /** This deployment's resource, e.g. https://app.superpipeline.dev. MCP's is this plus `/mcp`. */
  ORG_PLANE_AUDIENCE?: string;
  /** Base for the plane's OAuth and token endpoints. */
  ORG_PLANE_URL?: string;
  /**
   * This plane's key in the hub's OAuth client registry (`HUB_OAUTH_CLIENTS` on the hub), used by
   * the cross-domain token handoff in `auth/hub-oauth.ts`.
   *
   * Optional, defaulting to `superpipeline`, because it is not a credential and confers nothing: the
   * hub decides whether it knows this client, and one it does not know gets a rendered 400 rather
   * than a code. Only a deployment registered under another name needs to set it.
   */
  HUB_OAUTH_CLIENT_ID?: string;
  /**
   * When "true", the control pair is enforced: a card is only claimable if its
   * recorded `queued_grant` permits the claiming agent
   * (charter decisions/2026-08-13-ecosystem-identity.md, Decision 4).
   *
   * An explicit switch rather than "is any grant recorded", because those differ
   * in the dangerous case — a deployment that MEANT to enforce, whose grants
   * never arrived, would silently enforce nothing. Populate grants first, then
   * switch this on: with it on and nothing recorded, every card parks in
   * input-required, which is correct and is also an outage.
   */
  ENFORCE_CONTROL_PAIR?: string;
  /**
   * Whether a claim on a bench stage asks the workspace (the Organization plane's `decideAccess`)
   * if the claiming agent may propose on each repository the card writes to
   * (`access/repo-access.ts`). `off` (also unset or empty) asks nothing: the stage's repository
   * list decides, as before, and a standalone board needs nothing more. `shadow` asks and logs a
   * refusal but never refuses. `enforce` refuses: a denial parks the card for a person
   * (`access_denied`), an unanswered question refuses the claim and leaves the card ready
   * (`access_unavailable`).
   *
   * An explicit switch for the same reason as `ENFORCE_CONTROL_PAIR`: `enforce` (or an unknown
   * value) on a deployment without the plane or `ACCESS_DECIDE_CREDENTIAL` refuses every bench
   * claim rather than silently allowing them. Turn the plane on, set the credential, run `shadow`
   * and read the workspace's decision log, then switch to `enforce`.
   */
  REPO_ACCESS?: string;
  /**
   * The Organization plane service credential (secret) this deployment asks `decideAccess` with,
   * sent as a bearer; its grant needs scope `policy:decide`. Read only when `REPO_ACCESS` is
   * `shadow` or `enforce`.
   */
  ACCESS_DECIDE_CREDENTIAL?: string;
  /**
   * superwitness's public origin, e.g. https://app.superwitness.dev (superwitness app spec §3.5).
   *
   * Unset means run reporting is OFF: no outbox row is ever written and nothing is sent. Set in
   * wrangler.jsonc `vars`, not the dashboard — a deploy replaces dashboard vars.
   */
  SUPERWITNESS_URL?: string;
  /**
   * The run reporter's service credential, `<svc_id>:<secret>` (secret). Before the Organization
   * plane cutover it is the HUB's `svc_`, exchanged at `{HUB_ISSUER}/api/auth/service-token` for a
   * five-minute token carrying `runs:write`. After it (ORG_PLANE_ISSUER set) it is the PLANE's
   * `svc_`, exchanged at `{ORG_PLANE_URL}/api/token/service` for superwitness's audience.
   */
  SUPERWITNESS_REPORTER_CREDENTIAL?: string;
  /**
   * When "true", each run report also carries `stage_key` and `card_id`, so superwitness can read
   * history per stage. Off until the superwitness this deployment reports to accepts the two fields:
   * its ingest refuses a field it does not know, and one refused report fails its whole batch.
   */
  SUPERWITNESS_REPORT_STAGE?: string;
  /** When "true", accept dev-mode X-Tenant-Id / X-Agent-Id headers (local + tests). Never in prod. */
  DEV_AUTH?: string;
  /**
   * When "true" (and DEV_AUTH is "true"), `POST /v1/dev/fixture` replaces a tenant with a fixture
   * world. Only `pnpm --filter @superpipeline/api dev:pixel` and the test suite set it. Never in
   * wrangler.jsonc (test/dev-fixture.test.ts fails if it appears there).
   */
  FIXTURE_IMPORT?: string;
  /** Static web assets (the SPA), served for non-API routes when deployed same-origin. */
  ASSETS?: Fetcher;
}
