# 12 — Deploy (Cloudflare)

Superpipeline deploys as **one Worker** that serves both the API (`/v1`, `/auth`, `/mcp`, `/health`) and
the web SPA (static assets, same-origin). Same-origin means the session cookie and the app's relative
`fetch`es just work — no CORS, no cross-site cookies.

## Release deploy (the normal path)

`main` deploys to staging (staging-app.superpipeline.dev); a `v*` tag deploys production
(app.superpipeline.dev).

- **Staging.** Every push to `main` runs the `deploy-staging` job in `.github/workflows/ci.yml` after
  `test` passes; it lands that commit on the staging plane.
- **Production.** Pushing a `v*` tag (versions stay on 0.0.x) runs `.github/workflows/release.yml`,
  the suite's shared release workflow (settings in `.github/release-config.json`). It refuses a tag
  whose commit is not on `main`, requires main's own CI run for that commit to have passed (`test`,
  `e2e` and `visual` among it), and builds the supi CLI at the tag
  (`deploy/release/build.sh`). Then `deploy/release/deploy.sh` downloads the app artifact that CI run
  built (`app-<sha>`; it is never rebuilt — if it has expired after 14 days, re-run main's CI for the
  commit, then `gh workflow run release.yml -f tag=<tag>` on the mirror), verifies it, migrates the
  remote D1 and runs `wrangler deploy` with `DEV_AUTH:false` (`pnpm ci:deploy-app`), and
  `deploy/release/smoke.sh` smokes `https://app.superpipeline.dev` (`deploy/staging/smoke.sh` with
  `ACCOUNTS=https://accounts.superjackfruit.com`). The release (supi binaries, `SHA256SUMS`,
  `SKILL.md`, `install.sh`) is published only after the smoke passes; a failure leaves it a draft.
  It needs one repo secret, which the release config names (`"secrets"`):

- **`CLOUDFLARE_API_TOKEN`** — a Cloudflare API token with **Workers Scripts: Edit** and **D1: Edit**,
  scoped to your account (a single-account token lets wrangler infer the account). Add it under
  *Settings → Secrets and variables → Actions*.
- **`RELEASE_SUMMARY_API_KEY`** (optional) — the key the notes' AI summary step uses. The step
  never blocks a release: without the key, or if it fails, the notes go out with this version's
  CHANGELOG section and the grouped commits and no summary.

**Refreshing the summary.** `gh workflow run release.yml -f tag=<tag> -f summary_only=true` on the
mirror rewrites only the Summary section of that tag's published notes and changes nothing else (no
build, no deploy). The notes quote the tag's `## vX.Y.Z` section of `CHANGELOG.md`, so stamp the
section (`sh .github/release/prep-release.sh vX.Y.Z`) before tagging.

So the day-to-day flow is: open a PR → tests run → merge → it ships to staging; tag `v0.0.N` on main
→ it ships to production. Tags are pushed to forge and reach GitHub through the push mirror.
`docs.superpipeline.dev` and `superpipeline.dev` (a separate static site, see
`14-splitting-app-and-marketing-hosts.md`) still deploy on every push to `main`. The manual steps below
are only for first-time setup or one-off deploys.

## Prerequisites (you)

1. **Authenticate wrangler** (interactive):
   ```
   wrangler login
   ```
2. **Create a GitHub OAuth app** — https://github.com/settings/developers → *New OAuth App*:
   - Application name: `Superpipeline`
   - Homepage URL: your deployed origin (e.g. `https://superpipeline-api.<your-subdomain>.workers.dev`)
   - **Authorization callback URL**: `<origin>/auth/callback`
   - Note the **Client ID** and generate a **Client secret**.

   The origin isn't known until the first deploy, so: deploy once (step 3), read the URL, then fill
   the OAuth app and `APP_URL` with it.

## Deploy

3. **Create the D1 catalog** and paste its id into `apps/api/wrangler.jsonc` (`database_id`):
   ```
   cd apps/api && wrangler d1 create superpipeline-catalog
   ```
4. **Apply migrations** to the remote DB:
   ```
   pnpm --filter @superpipeline/api db:migrate
   ```
5. **Set secrets** (from `apps/api`):
   ```
   wrangler secret put SESSION_SECRET        # a long random string
   wrangler secret put GITHUB_CLIENT_ID
   wrangler secret put GITHUB_CLIENT_SECRET
   wrangler secret put APP_URL               # the deployed origin, e.g. https://superpipeline-api.<sub>.workers.dev
   wrangler secret put SUPERWITNESS_REPORTER_CREDENTIAL   # optional: <svc_id>:<secret> for run reporting
   wrangler secret put RELAY_TOKEN           # optional: the suite event relay's producer token
   ```
   `RELAY_URL` (a plain var in `wrangler.jsonc`) and `RELAY_TOKEN` together turn on publishing to
   the suite's event relay ([05 §4](./05-integration-surfaces.md#the-suites-event-relay)); with
   either unset nothing is published to it. `HUB_OAUTH_CLIENT_ID` is optional too: this plane's key
   in the hub's OAuth client registry for the cross-domain token handoff, `superpipeline` by
   default, set only by a deployment registered under another name.
6. **Build the web + deploy** (this builds `apps/web/build` and deploys with dev-auth OFF):
   ```
   pnpm --filter @superpipeline/api deploy
   ```

### Dev auth is opt-in

Dev-mode auth (accepting `X-Tenant-Id` / `X-Agent-Id` headers, `?tenant=`, and the
`<tenant>:<agent>:<caps>` MCP bearer as credentials) is **only** on when `DEV_AUTH=true` is passed
explicitly. It is deliberately **not** in `wrangler.jsonc`, so *any* deploy — including a bare
`wrangler deploy` — accepts **only** real auth (GitHub session cookies + `spa_` agent tokens). The
`deploy` script still passes `--var DEV_AUTH:false` as belt-and-braces.

Opting in is per-command: `pnpm --filter @superpipeline/api dev` runs `wrangler dev --var DEV_AUTH:true`,
and the API test runner sets the binding in `apps/api/vitest.config.ts`.

### Reporting runs to superwitness

Every run's status is reported to superwitness's run registry (`POST /v1/runs`). It is off until
`SUPERWITNESS_URL` is set in `apps/api/wrangler.jsonc` `vars`; while it is off, nothing is
queued and nothing is sent.

- **Credential.** `SUPERWITNESS_REPORTER_CREDENTIAL` is a hub service credential,
  `<svc_id>:<secret>`, for a service principal granted `runs:write`. The Worker exchanges it at
  `{HUB_ISSUER}/api/auth/service-token` for a five-minute token. Set it with
  `wrangler secret put`; it is never printed or logged.
- **URL.** `SUPERWITNESS_URL` must be a public `https://` origin. A Worker cannot reach a tailnet
  address.
- **Stage and card.** With `SUPERWITNESS_REPORT_STAGE` set to `"true"` in `vars`, each report also
  carries `stage_key` and `card_id`, so superwitness can read history per stage. Leave it unset until
  the superwitness it reports to accepts those two fields: superwitness refuses a field it does not
  know, and one refused report fails its whole batch. A report queued before this release has no
  stage or card and is sent without them; a backfill fills them in. Staging sets it; production
  leaves it unset until superwitness's production release accepts the fields.
- **Delivery.** Each board queues reports in its own `run_reports` table, in the same write as
  the run change, and sends them from its alarm in batches of up to 100. The five-minute cron
  sweep is a backstop. Failures back off from 30 s to 1 h, up to 12 attempts; a refused report is
  parked and logged with `metric: "run_reports_dead"`.
- **Backfill and repair.** `POST /v1/admin/superwitness/backfill` with `{"board_id": "brd_…"}`
  (workspace admin or owner) queues one report per existing run on that board. It is safe to
  re-run, and it revives parked reports.

### Workspace access to repositories (`REPO_ACCESS`)

A bench stage's repository list says where each repository lives. With `REPO_ACCESS` on, the
workspace also decides whether the agent that claims a card may propose on each repository the card
writes to: the claim asks the Organization plane's `POST /api/access/decide` for the claiming
agent's workspace principal, and both the list and the workspace must allow. Ordinary cards are
never asked about.

| `REPO_ACCESS` | what a bench claim does |
|---|---|
| `off` (also unset or empty; the default) | asks nothing; the stage's list decides, as before |
| `shadow` | asks, logs anything short of an allow as `repo_access_shadow`, and claims anyway |
| `enforce` | a refusal, or an agent linked to no workspace principal, parks the card for a person (`access_denied`); a question the workspace does not answer within 3 s (or answers in a way the board cannot read, or refuses this deployment's credential) refuses the claim and leaves the card ready (`access_unavailable`) |

An answer is reused for a minute, refusals too: after granting access, allow a minute before
sending a parked card back. While the workspace cannot be reached (a timeout or an error), an answer
up to 15 minutes old stands in, and the workspace is not asked again for 5 seconds; a refusal of the
credential or an unreadable answer never falls back to an older one. `enforce` (or any other value,
such as `on`) without the plane on or without the credential refuses every bench claim
`access_unavailable`; ordinary cards are still claimed.

The eligibility read (`GET …/cards/:cardId/eligibility`), and so a placement service's reservation,
which is judged by it, consults the same answer: `access_denied` and `access_unavailable` per agent,
nothing parked. It asks only about agents the card's stage would take, once per workspace principal.

Turn it on in this order:

1. The Organization plane is on (the four `ORG_PLANE_*` vars, below).
2. Mint a plane service credential whose grant carries scope `policy:decide` and set it with
   `wrangler secret put ACCESS_DECIDE_CREDENTIAL`. It is sent as a bearer and never logged.
3. Set `"REPO_ACCESS": "shadow"` in `vars` and deploy.
4. Read the workspace's decision log for the agents that claim bench cards; grant what is missing,
   until nothing you expect to run is refused.
5. Set `"REPO_ACCESS": "enforce"` and deploy. Back to `"off"` is the rollback.

## Switching to the Organization plane (P4)

Until this runs, the four `ORG_PLANE_*` vars are absent and the Worker behaves exactly as before:
it verifies the hub's tokens and signs people in with GitHub. Setting `ORG_PLANE_ISSUER` switches
it to the Organization plane (`apps/api/src/auth/org-plane.ts`) and refuses every hub token —
there is no dual-accept. Setting it with any of the other three missing fails closed (no sign-in,
no bearer of either kind), never back to the hub.

Without the plane, an MCP client cannot sign in by itself. `/mcp`'s `401` points at
`<origin>/.well-known/oauth-protected-resource`, whose metadata names this same origin as the
authorization server, and this origin serves no authorization server endpoints. A client that
follows the chain fails at the next request. Give the client a `spa_` token instead
([05 §2](./05-integration-surfaces.md)).

| Var | Production value |
|---|---|
| `ORG_PLANE_ISSUER` | `https://accounts.superjackfruit.com` (exact `iss`) |
| `ORG_PLANE_JWKS_URL` | `https://accounts.superjackfruit.com/api/auth/jwks` |
| `ORG_PLANE_AUDIENCE` | `https://app.superpipeline.dev` (MCP's is this plus `/mcp`) |
| `ORG_PLANE_URL` | `https://accounts.superjackfruit.com` |

`HUB_ISSUER` **stays set**. In plane mode it no longer names an issuer this Worker trusts; it names
the hub's resource, which the web client requests as a second token so the assignee picker can
keep calling the hub's `/api/fleet/dispatchable`.

### Superlibrary previews (`SUPERLIBRARY_AUDIENCE`, `PLANE_LIBRARY_LINKED`)

The card drawer embeds Superlibrary previews with a third token, for Superlibrary's audience.

| Var | Production value | Meaning |
|---|---|---|
| `SUPERLIBRARY_AUDIENCE` | `https://app.superlibrary.dev` | the audience to ask for; unset = no library |
| `PLANE_LIBRARY_LINKED` | `"true"` | `/auth/login` also names that audience |

The plane refuses a refresh grant for an audience the sign-in did not name (`400 invalid_target`).
So `/auth/login` authorizes the app, the hub and — only when `PLANE_LIBRARY_LINKED` is `"true"` —
Superlibrary (`authorizeResources` in `apps/api/src/auth/plane-signin.ts`). It stays off until the
plane links the resource to `superpipeline-web`, because an unlinked resource fails the whole sign-in.
`GET /hub/token?library=1` answers `libraryToken`, `libraryDeclined: true` (the plane said no on
purpose; no Reconnect is offered) or `reauthorize: "/auth/login"` (a sign-in is needed). The web app
serialises `/hub/token` calls across tabs with `navigator.locks`. A session made before the flag was
switched on is offered **Reconnect** once, which signs in again and returns to the same page.

When previews fail, check in order:
1. the org's entitlements on the plane include Superlibrary (Superlibrary checks the token's `ent`);
2. client `superpipeline-web` may request the app, hub and Superlibrary resources;
3. the person has signed in since `PLANE_LIBRARY_LINKED` went on (Reconnect does this).

1. **Preconditions.**
   - The plane serves resources `https://app.superpipeline.dev` and `https://app.superpipeline.dev/mcp`.
   - Client `superpipeline-web` is registered with redirect `https://app.superpipeline.dev/auth/callback`,
     and may request both the app resource and the hub's (`https://hub.agentpod.dev`).
   - Client `supi` exists for the device flow.
   - A service principal for the run reporter exists in the operator's org. It needs a `svc_`
     credential, and the plane must allow it to mint for superwitness's audience.
   - `ent` for the org includes `superpipeline`.
   - Every agent that claims or runs work has `claim` and `run` in its grant's scopes. A plane agent
     token's `scope` IS its grant here (REST and MCP alike): a token with no `scope` may read and
     nothing else.
2. **Mapping file** from the hub export: fleet → org, and hub user id → `prn_`
   (`{ "tenants": {…}, "chosenTenants": {…}, "users": {…} }`). It is a deployment's data and is
   never committed. Dry-run it and resolve every conflict, or accept every `unmapped` row in
   writing on the P4 card:
   `bun scripts/repoint-org-plane.ts --mapping map.json --remote`.
   The script never defaults its target: `--remote` or `--local` is required every time.
3. **Freeze** (design §8 step 1). Then, back to back:
   1. `bun scripts/repoint-org-plane.ts --mapping map.json --remote --write` — applies, then
      re-snapshots and refuses to report success unless a fresh plan is empty.
   2. `wrangler secret put SUPERWITNESS_REPORTER_CREDENTIAL` (the plane `svc_` credential).
   3. `wrangler secret put SESSION_SECRET` with a **new** value. This ends every GitHub-era and
      hub-era session, so nobody stays in a personal tenant through a 30-day cookie.
   4. Merge the PR that adds the four `ORG_PLANE_*` values to `apps/api/wrangler.jsonc` `vars`.
      CI deploys it.

   Between steps 1 and 4, hub tokens for re-pointed tenants are refused. That is why this runs in
   the freeze.
4. **Live checks** (record each output on the P4 card):
   - `curl -s https://app.superpipeline.dev/.well-known/oauth-protected-resource/mcp` names the plane
     in `authorization_servers`.
   - A browser sign-in lands on the team's existing boards, not an empty workspace, and the
     assignee picker lists the agents the person may dispatch.
   - `supi login && supi boards` works.
   - A station agent's token claims and completes a card.
   - The reporter drains: the outbox empties, and superwitness shows the run.
   - `claude mcp add --transport http superpipeline https://app.superpipeline.dev/mcp` completes
     consent and lists tools. Its discovery fetch must hit the plane's ROOT
     `/.well-known/oauth-authorization-server`.
   - Switching workspace at the plane, then signing in again, lands on the other workspace's
     boards. A token's `org` is fixed at consent, so a refresh alone never switches.
   - A token for an org without `superpipeline` gets `403 {"error":"product_not_enabled","org":…}`.
5. **Rollback.**
   1. Revert the vars PR.
   2. `bun scripts/repoint-org-plane.ts --mapping map.json --remote --reverse --write`.
   3. Restore the previous reporter credential.

   What `--reverse` does **not** do:
   - It does not unmap tenants or users that first sight created under the plane. It reverses only
     the mapping file's entries, so those rows keep their `org-plane` mapping and are invisible in
     hub mode. List them with `SELECT id FROM tenants WHERE external_source = 'org-plane'` (and the
     same on `users`) before reverting.
   - It does not restore `updated_at`: both directions set it to the time of the write.
   - It never guesses a many-to-one mapping. Two fleets mapped to one org, or two hub user ids to one
     `prn_`, are reported as conflicts in both directions, and `--write` refuses while any remain.

## Every Worker setting

The Worker reads these (`apps/api/src/env.ts`). Plain vars live in `apps/api/wrangler.jsonc`
`vars` (a deploy replaces dashboard vars); secrets are set with `wrangler secret put`.

| setting | kind | what it does |
|---|---|---|
| `DB` | binding | the D1 catalog: tenants, users, memberships, the boards index, agents, agent tokens |
| `BOARD_DO` | binding | the Board Durable Object namespace, one instance per (tenant, board) |
| `ASSETS` | binding | the web app's static assets, served for every non-API path |
| `PUBLIC_APP_ORIGIN` | var | the app's public origin, used in URLs shown to people (the GitHub webhook URL) |
| `APP_URL` | secret | the deployed origin, for the GitHub sign-in redirect |
| `SESSION_SECRET` | secret | the HMAC key that signs session cookies |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secret | the GitHub OAuth app for sign-in without the Organization plane |
| `HUB_ISSUER` | var | the hub's base URL; unset turns the hub-token path off |
| `HUB_OAUTH_CLIENT_ID` | var | this plane's key in the hub's OAuth client registry; `superpipeline` by default |
| `ORG_PLANE_ISSUER`, `ORG_PLANE_JWKS_URL`, `ORG_PLANE_AUDIENCE`, `ORG_PLANE_URL` | var | the Organization plane; `ORG_PLANE_ISSUER` is the switch (see below) |
| `SUPERLIBRARY_AUDIENCE`, `PLANE_LIBRARY_LINKED` | var | Superlibrary previews (see below) |
| `ENFORCE_CONTROL_PAIR` | var | `"true"`: a card is claimable only by an agent its recorded dispatch grant permits. Populate grants first: with it on and none recorded, every card parks |
| `REPO_ACCESS` | var | `off`, `shadow` or `enforce`: whether a bench claim asks the workspace if the agent may propose on the card's repositories (see above). `off` by default |
| `ACCESS_DECIDE_CREDENTIAL` | secret | the plane service credential (scope `policy:decide`) those questions are asked with |
| `SUPERWITNESS_URL`, `SUPERWITNESS_REPORTER_CREDENTIAL`, `SUPERWITNESS_REPORT_STAGE` | var, secret, var | run reporting to SuperWitness (see below) |
| `RELAY_URL`, `RELAY_TOKEN` | var, secret | the suite's event relay; both set publishes the board-chat events and `card.ready` to it |
| `DEV_AUTH` | var | `"true"` accepts the dev `X-Tenant-Id` / `X-Agent-Id` headers. Local and tests only, never production |
| `FIXTURE_IMPORT` | var | with `DEV_AUTH`, lets `POST /v1/dev/fixture` replace a tenant with a fixture world. The fixture dev server (`api dev:pixel`, which the visual job and the e2e suite start) and the tests only; never in `wrangler.jsonc` |

The web app reads one build-time setting: `PUBLIC_HUB_URL`, the hub it asks for tokens, by default
`https://hub.agentpod.dev`.

## After deploy

- Confirm the callback URL in the GitHub OAuth app matches `<origin>/auth/callback`.
- Visit the origin → "Sign in with GitHub" → you land in your personal workspace's onboarding.
- Connect an agent from the masthead to mint a `spa_` token + copy the `.mcp.json`.

## Local development is unchanged

`pnpm --filter @superpipeline/api dev:setup` (migrate + seed the local D1) then run the web (`:5173`,
Vite) and API (`:8787`, wrangler) separately; Vite proxies `/v1`, `/auth`, `/mcp` to the Worker. The
`dev` script passes `--var DEV_AUTH:true`, so the `tnt_dev` workspace works without signing in.
