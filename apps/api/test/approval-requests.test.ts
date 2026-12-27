/**
 * A broker approval is hosted on the board (charter: decisions/2026-11-08-waiting-cards-and-
 * broker-approvals-reach-chat.md, decisions 3–5).
 *
 * SuperToolkit creates an approval request with a `stk-capability/v1` subject on a service
 * credential, waits, and reads the decision back with its own. The request reaches chat as a
 * subject-bound question on `elicitation.pending` and is answered through the question answer
 * route; only a workspace owner or admin approves, the binding is required and must match, and
 * nothing is taken after expiry.
 */
import { SELF, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { Validator } from '@cfworker/json-schema';
import questionV2 from '@superjackfruitlabs/treaty-contracts/data/schemas/matrix/dev.superpipeline.question.v2.json';
import { questionV2Content } from '@superjackfruitlabs/treaty-matrix-events';
import { __resetJwksCacheForTests } from '../src/auth/hub-jwt';
import { boardStub } from '../src/board/stub';
import type { BoardInit } from '../src/board/board-do';
import { createAgent, createAgentToken, recordBoard } from '../src/db/catalog';
import { newId } from '../src/ids';
import { PREVIEW_TEXT_MAX } from '../src/approval-subject-kinds/kind';
import { withIssuer } from './helpers/hub-issuer';
import { planeToken, SERVICE, withOrgPlane } from './helpers/org-plane';
import { ensureOrgTenant, provisionOrgHuman } from '../src/auth/org-tenancy';
import { signSession } from '../src/auth/session';

const STAGES: BoardInit['stages'] = [{ key: 'build', name: 'Build', order: 0, ownerKind: 'capability', owner: 'build' }];
const ISSUER = 'https://issuer-apr.test';
const PLANE = 'https://api.test';
const FLEET = 'fleet_0000000000000000ar01';
const TENANT = 'tnt_approval_requests';
const OTHER_TENANT = 'tnt_approval_requests_other';
const OTHER_FLEET = 'fleet_0000000000000000ar02';
const BROKER = 'prn_0123456789abcdef0a01';
const READER = 'prn_0123456789abcdef0a02';
const HOOK = 'https://hub.example/api/bridge/superpipeline/push';
const AGENT_HOOK = 'https://agent.example/hook';

let signingKey: CryptoKey;
let jwksBody: string;
beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  signingKey = pair.privateKey;
  jwksBody = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: 'EdDSA', kid: 'ar-kid' }] });
  for (const [t, f] of [[TENANT, FLEET], [OTHER_TENANT, OTHER_FLEET]] as const) {
    await env.DB.prepare(`INSERT OR IGNORE INTO tenants (id, slug, name) VALUES (?, ?, 'S')`).bind(t, `slug-${t}`).run();
    await env.DB.prepare(`UPDATE tenants SET external_source='agentpod', external_id=? WHERE id=?`).bind(f, t).run();
  }
  for (const [user, role] of [['usr_apr_owner', 'owner'], ['usr_apr_admin', 'admin'], ['usr_apr_member', 'member'], ['usr_apr_viewer', 'viewer']] as const) {
    await env.DB.prepare(`INSERT OR IGNORE INTO users (id, email, name) VALUES (?, ?, ?)`).bind(user, `${user}@example.test`, `Person ${role}`).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO memberships (id, tenant_id, user_id, role) VALUES (?, ?, ?, ?)`).bind(newId('mem'), TENANT, user, role).run();
  }
});
beforeEach(() => __resetJwksCacheForTests());

const service = (over: Record<string, unknown> = {}) =>
  new SignJWT({ sub: BROKER, principalKind: 'service', tenant: FLEET, mayDispatch: [], mayGrantReach: false, scope: 'approval-requests:write', ...over })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'ar-kid' })
    .setIssuedAt().setIssuer(ISSUER).setAudience([ISSUER, PLANE]).setExpirationTime('5m')
    .sign(signingKey);
const reader = () => service({ sub: READER, scope: 'approval-requests:read' });
const RELAY = 'prn_0123456789abcdef0a03';
/** A person holding a hub token: an either-route resolves dev headers as an agent, so a person reads with this. */
const personToken = () => service({ sub: 'usr_hub_person', principalKind: 'human', scope: undefined });
const relay = (scope = 'approval-requests:relay') => service({ sub: RELAY, scope });

const legacy = <T>(fn: () => Promise<T>) => withIssuer(ISSUER, jwksBody, fn);
const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  SELF.fetch(`https://api.test${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const person = (userId: string) => ({ 'X-Tenant-Id': TENANT, 'X-User-Id': userId });

function subject(over: Record<string, unknown> = {}) {
  return {
    schema: 'stk-capability/v1',
    id: `stk_${crypto.randomUUID()}`,
    digest: 'sha256:' + 'c'.repeat(64),
    revision: 1,
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    preview: [
      { type: 'field', label: 'Service', value: 'github' },
      { type: 'field', label: 'Capability', value: 'issues.create' },
      { type: 'text', label: 'Arguments', text: '{"title":"Fix the build"}' },
    ],
    preview_complete: true,
    ...over,
  };
}

function createBody(over: Record<string, unknown> = {}) {
  return { requestId: crypto.randomUUID(), question: 'Let the agent create a GitHub issue?', subject: subject(), ...over };
}

async function seedBoard(tenant = TENANT): Promise<string> {
  const boardId = newId('brd');
  const board = boardStub(env, tenant, boardId);
  await board.init({ id: boardId, tenantId: tenant, name: 'Broker board', stages: STAGES });
  // An agent on the board subscribes to questions; the carrier subscribes as a relay service.
  await board.registerPushConfig({ agentId: 'agt_worker', url: AGENT_HOOK, token: 's', events: ['elicitation.pending'] });
  await recordBoard(env.DB, tenant, { id: boardId, name: 'Broker board', stagesJson: JSON.stringify(STAGES) });
  if (tenant === TENANT) {
    const sub = await call('POST', `/v1/boards/${boardId}/push-configs`, bearer(await relay()), { url: HOOK, token: 's', events: ['elicitation.pending', 'gate.pending', 'delivery.pending', 'attention.pending'] });
    if (sub.status !== 201) throw new Error(`the relay could not subscribe: ${sub.status}`);
  }
  return boardId;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function textOf(v: unknown, key: string): string {
  const at = isRecord(v) ? v[key] : undefined;
  if (typeof at !== 'string') throw new Error(`expected a string at ${key}`);
  return at;
}

async function create(boardId: string, body: unknown = createBody()): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await call('POST', `/v1/boards/${boardId}/approval-requests`, bearer(await service()), body);
  const json: unknown = await res.json();
  return { status: res.status, json: isRecord(json) ? json : {} };
}

async function readBack(boardId: string, id: unknown): Promise<Record<string, unknown>> {
  const res = await call('GET', `/v1/boards/${boardId}/approval-requests/${String(id)}`, bearer(await reader()));
  expect(res.status).toBe(200);
  const json: unknown = await res.json();
  return isRecord(json) ? json : {};
}

async function answer(boardId: string, id: unknown, userId: string, body: unknown): Promise<Response> {
  return call('POST', `/v1/boards/${boardId}/elicitations/${String(id)}/answer`, person(userId), body);
}

describe('creating and reading an approval request', () => {
  it('creates a pending request (201), replays the same requestId to the same record (200), and reads it back', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody();
      const first = await create(boardId, body);
      expect(first.status).toBe(201);
      expect(first.json).toEqual({ approvalRequestId: expect.stringMatching(/^apr_[0-9a-f]{16}$/), state: 'pending' });
      const again = await create(boardId, body);
      expect(again.status).toBe(200);
      expect(again.json).toEqual(first.json);

      expect(await readBack(boardId, first.json.approvalRequestId)).toEqual({
        approvalRequestId: first.json.approvalRequestId,
        requestId: body.requestId,
        state: 'pending',
        option: null,
        decidedBy: null,
        decidedAt: null,
        subject: { id: body.subject.id, digest: body.subject.digest },
        expiresAt: body.subject.expires_at,
      });
    });
  });

  it('refuses the same requestId for a different subject, a malformed body, and an expired subject', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody();
      expect((await create(boardId, body)).status).toBe(201);
      const conflict = await create(boardId, { ...body, subject: { ...body.subject, digest: 'sha256:other' } });
      expect(conflict.status).toBe(409);
      expect(conflict.json).toMatchObject({ error: { code: 'REQUEST_ID_CONFLICT' } });

      for (const bad of [
        createBody({ requestId: '' }),
        createBody({ requestId: 'x'.repeat(129) }),
        createBody({ question: 'q'.repeat(1001) }),
        createBody({ subject: subject({ schema: 'harness-permission/v1' }) }),
        createBody({ subject: subject({ revision: 2 }) }),
        createBody({ subject: subject({ digest: '' }) }),
        createBody({ subject: subject({ extra: true }) }),
        createBody({ subject: subject({ expires_at: new Date(Date.now() - 1000).toISOString() }) }),
        null,
      ]) {
        const refused = await create(boardId, bad);
        expect(refused.status).toBe(400);
        expect(refused.json).toMatchObject({ error: { code: 'INVALID_APPROVAL_REQUEST' } });
      }
    });
  });

  it('answers malformed JSON with 400 INVALID_JSON, not INVALID_APPROVAL_REQUEST', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const res = await SELF.fetch(`https://api.test/v1/boards/${boardId}/approval-requests`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer(await service()) }, body: '{"requestId":',
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'INVALID_JSON', message: expect.any(String) } });
    });
  });

  it('creates only on approval-requests:write, reads on approval-requests:read or write, and never across workspaces', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const created = await create(boardId);
      const path = `/v1/boards/${boardId}/approval-requests`;
      expect((await call('POST', path, bearer(await service({ scope: 'approval-requests:read' })), createBody())).status).toBe(403);
      // A publisher's approvals scopes raise and read nothing here.
      expect((await call('POST', path, bearer(await service({ scope: 'approvals:write' })), createBody())).status).toBe(403);
      expect((await call('GET', `${path}/${String(created.json.approvalRequestId)}`, bearer(await service({ scope: 'approvals:read approvals:write' })))).status).toBe(403);
      expect((await call('POST', path, bearer(await service({ scope: 'cards:read' })), createBody())).status).toBe(403);
      expect((await call('GET', `${path}/${String(created.json.approvalRequestId)}`, bearer(await service({ scope: 'cards:read' })))).status).toBe(403);
      expect((await call('GET', `${path}/${String(created.json.approvalRequestId)}`, bearer(await service()))).status).toBe(200);
      expect((await call('GET', `${path}/apr_0000000000000000`, bearer(await reader()))).status).toBe(404);
      // Another workspace's service sees no such board.
      const foreign = await call('GET', `${path}/${String(created.json.approvalRequestId)}`, bearer(await service({ tenant: OTHER_FLEET, scope: 'approval-requests:read' })));
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).toEqual({ error: { code: 'BOARD_NOT_FOUND', message: 'board not found' } });
      const foreignCreate = await call('POST', path, bearer(await service({ tenant: OTHER_FLEET })), createBody());
      expect(await foreignCreate.json()).toEqual({ error: { code: 'BOARD_NOT_FOUND', message: 'board not found' } });
    });
  });
});

describe('it reaches chat as a subject-bound question', () => {
  it('is pushed on elicitation.pending with the fixed options and the subject, and listed by the pending read until decided', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody();
      const created = await create(boardId, body);
      const id = created.json.approvalRequestId;
      const expected = {
        event: 'elicitation.pending',
        boardId,
        boardName: 'Broker board',
        cardId: '',
        cardTitle: 'Approval request',
        elicitationId: id,
        runId: '',
        stageKey: '',
        agentId: BROKER,
        question: body.question,
        options: [
          { id: 'allow_once', label: 'Allow once', meaning: 'approve', needsComment: false, scope: 'once', requires: 'workspace-admin' },
          { id: 'deny', label: 'Deny', meaning: 'reject', needsComment: false, scope: 'once' },
        ],
        approvalSubject: {
          id: body.subject.id,
          digest: body.subject.digest,
          schema: 'stk-capability/v1',
          revision: 1,
          expiresAt: body.subject.expires_at,
          preview: body.subject.preview,
          previewComplete: true,
        },
        approvalRequestId: id,
        ts: expect.any(String),
      };
      const board = boardStub(env, TENANT, boardId);
      // To the relay's config only: the agent subscribed to questions receives nothing.
      const deliveries = await board.getPushDeliveries();
      expect(deliveries.map((d) => d.url)).toEqual([HOOK]);
      expect(deliveries.map((d) => JSON.parse(d.body))).toEqual([expected]);

      const pending = await call('GET', `/v1/boards/${boardId}/elicitations/pending`, bearer(await personToken()));
      expect(await pending.json()).toEqual({ elicitations: [expected] });
      const byRelay = await call('GET', `/v1/boards/${boardId}/elicitations/pending`, bearer(await relay()));
      expect(await byRelay.json()).toEqual({ elicitations: [expected] });

      // A replay does not push it again.
      await create(boardId, body);
      expect(await board.getPushDeliveries()).toHaveLength(1);

      expect((await answer(boardId, id, 'usr_apr_admin', { option: 'deny' })).status).toBe(200);
      const after = await call('GET', `/v1/boards/${boardId}/elicitations/pending`, bearer(await personToken()));
      expect(await after.json()).toEqual({ elicitations: [] });
    });
  });

  it('is never shown to an agent: not on its pending read, its push, the board snapshot or its run read', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const created = await create(boardId);
      const agent = await createAgent(env.DB, TENANT, { name: 'worker', capabilities: ['build'] });
      const { token } = await createAgentToken(env.DB, TENANT, agent.id, ['claim', 'run', 'read']);
      const asAgent = await call('GET', `/v1/boards/${boardId}/elicitations/pending`, bearer(token));
      expect(asAgent.status).toBe(200);
      expect(await asAgent.json()).toEqual({ elicitations: [] });
      const snapshot = await call('GET', `/v1/boards/${boardId}`, bearer(token));
      expect(JSON.stringify(await snapshot.json())).not.toContain(String(created.json.approvalRequestId));
      expect((await boardStub(env, TENANT, boardId).getPushDeliveries()).filter((d) => d.url === AGENT_HOOK)).toEqual([]);
      // Nor to a service without the relay scope, which cannot subscribe to it either.
      expect((await call('GET', `/v1/boards/${boardId}/elicitations/pending`, bearer(await relay('push:write cards:read')))).status).toBe(403);
      const unscoped = await call('POST', `/v1/boards/${boardId}/push-configs`, bearer(await relay('push:write')), { url: 'https://other.example/hook', token: 's', events: ['elicitation.pending'] });
      expect(unscoped.status).toBe(403);
      // The relay scope does not stand in for push:write on record events.
      const records = await call('POST', `/v1/boards/${boardId}/push-configs`, bearer(await relay()), { url: 'https://other.example/hook', token: 's', events: ['card.created'] });
      expect(records.status).toBe(403);
    });
  });

  it('marks a preview cut to its bounds as incomplete', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      await create(boardId, createBody({ subject: subject({ preview: [{ type: 'text', text: 'a'.repeat(PREVIEW_TEXT_MAX + 1) }] }) }));
      const [body] = await boardStub(env, TENANT, boardId).pendingElicitationDeliveries({ approvalRequests: true });
      expect(body?.approvalSubject?.previewComplete).toBe(false);
    });
  });
});

describe('answering it', () => {
  it('an owner or admin approves with the binding; the broker reads back who decided', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody();
      const id = (await create(boardId, body)).json.approvalRequestId;
      const approved = await answer(boardId, id, 'usr_apr_owner', { option: 'allow_once', subject: { id: body.subject.id, digest: body.subject.digest } });
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({ approvalRequest: { state: 'approved', option: 'allow_once' } });
      expect(await readBack(boardId, id)).toMatchObject({
        state: 'approved',
        option: 'allow_once',
        decidedBy: { principalId: 'usr_apr_owner', label: 'Person owner' },
        decidedAt: expect.any(String),
      });
      // Decided once.
      const twice = await answer(boardId, id, 'usr_apr_admin', { option: 'deny' });
      expect(twice.status).toBe(409);
      expect(await twice.json()).toMatchObject({ error: { code: 'ELICITATION_NOT_PENDING' } });
    });
  });

  it('refuses approval from a member (WORKSPACE_ADMIN_REQUIRED), and lets a member deny', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody();
      const id = (await create(boardId, body)).json.approvalRequestId;
      const binding = { id: body.subject.id, digest: body.subject.digest };
      const byMember = await answer(boardId, id, 'usr_apr_member', { option: 'allow_once', subject: binding });
      expect(byMember.status).toBe(403);
      expect(await byMember.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      // A viewer may not answer at all.
      expect((await answer(boardId, id, 'usr_apr_viewer', { option: 'deny' })).status).toBe(403);
      expect((await readBack(boardId, id)).state).toBe('pending');

      const denied = await answer(boardId, id, 'usr_apr_member', { option: 'deny' });
      expect(denied.status).toBe(200);
      expect(await readBack(boardId, id)).toMatchObject({ state: 'denied', option: 'deny', decidedBy: { principalId: 'usr_apr_member' } });
    });
  });

  it('refuses an approval without the binding, with a different one, and an option never offered', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody();
      const id = (await create(boardId, body)).json.approvalRequestId;
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ option: 'allow_once' }, 'APPROVAL_SUBJECT_MISMATCH'],
        [{ option: 'allow_once', subject: { id: body.subject.id, digest: 'sha256:other' } }, 'APPROVAL_SUBJECT_MISMATCH'],
        [{ option: 'allow_once', subject: { id: 'stk_other', digest: body.subject.digest } }, 'APPROVAL_SUBJECT_MISMATCH'],
        [{ option: 'deny', subject: { id: 'stk_other', digest: body.subject.digest } }, 'APPROVAL_SUBJECT_MISMATCH'],
        [{ option: 'always' }, 'INVALID_ANSWER'],
        [{}, 'INVALID_ANSWER'],
      ];
      for (const [ans, code] of cases) {
        const res = await answer(boardId, id, 'usr_apr_admin', ans);
        expect(await res.json()).toMatchObject({ error: { code } });
      }
      expect((await readBack(boardId, id)).state).toBe('pending');
    });
  });

  it('takes no answer after expiry, and reads back as expired', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = createBody({ subject: subject({ expires_at: new Date(Date.now() + 1500).toISOString() }) });
      const id = (await create(boardId, body)).json.approvalRequestId;
      await new Promise((resolve) => setTimeout(resolve, 1600));
      const refused = await answer(boardId, id, 'usr_apr_owner', { option: 'allow_once', subject: { id: body.subject.id, digest: body.subject.digest } });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: 'DECISION_EXPIRED' } });
      expect(await readBack(boardId, id)).toMatchObject({ state: 'expired', option: null, decidedBy: null });
      expect(await boardStub(env, TENANT, boardId).pendingElicitationDeliveries({ approvalRequests: true })).toEqual([]);
    });
  });

  it('refuses the requesting principal answering its own request', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const id = String((await create(boardId)).json.approvalRequestId);
      const refused = await boardStub(env, TENANT, boardId).answerApprovalRequest({
        approvalRequestId: id,
        decider: { id: BROKER, principalId: BROKER, label: 'Broker' },
        answererRole: 'owner',
        option: 'deny',
      });
      expect(refused).toMatchObject({ ok: false, code: 'SEPARATION_OF_DUTIES' });
    });
  });
});

describe('on the Organization plane, the Accounts workspace role decides', () => {
  const PLANE_ORG = 'org_0000000000000000ab03';
  const human = (sub: string, email: string, orgRole?: string) => planeToken({ sub, email, org: PLANE_ORG, ...(orgRole ? { orgRole } : {}) });

  it('refuses approval from the local owner whom Accounts calls a member, and takes it from an Accounts admin', async () => {
    await withOrgPlane(async () => {
      const tenantId = await ensureOrgTenant(env.DB, PLANE_ORG);
      const boardId = await seedBoard(tenantId);
      const svc = await planeToken({ sub: SERVICE, principalKind: 'service', org: PLANE_ORG, scope: 'approval-requests:write', email: undefined, email_verified: undefined });
      const body = createBody();
      const res = await call('POST', `/v1/boards/${boardId}/approval-requests`, bearer(svc), body);
      expect(res.status).toBe(201);
      const id = textOf(await res.json(), 'approvalRequestId');
      const binding = { id: body.subject.id, digest: body.subject.digest };
      const path = `/v1/boards/${boardId}/elicitations/${id}/answer`;

      // The first person to reach the fresh tenant is its local owner; Accounts says member.
      const first = await call('POST', path, bearer(await human('prn_0000000000000000ab01', 'first@example.com', 'member')), { option: 'allow_once', subject: binding });
      expect(first.status).toBe(403);
      expect(await first.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      expect(await env.DB.prepare(`SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = ? AND u.email = ?`).bind(tenantId, 'first@example.com').first('role')).toBe('owner');
      // A token naming no role is a member too.
      expect((await call('POST', path, bearer(await human('prn_0000000000000000ab02', 'norole@example.com')), { option: 'allow_once', subject: binding })).status).toBe(403);

      const admin = await call('POST', path, bearer(await human('prn_0000000000000000ab04', 'admin@example.com', 'admin')), { option: 'allow_once', subject: binding });
      expect(admin.status).toBe(200);
      expect(await admin.json()).toMatchObject({ approvalRequest: { state: 'approved', option: 'allow_once' } });
    });
  });
});

const accessWriter = (scope = 'access-requests:write') => service({ scope });

function accessSubject(over: Record<string, unknown> = {}) {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  return {
    schema: 'access-request/v1',
    id: `acr_${hex}`,
    digest: `sha256:${'d'.repeat(64)}`,
    revision: 1,
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    preview: [
      { type: 'field', label: 'Agent', value: 'prn_0123456789abcdef0b01' },
      { type: 'field', label: 'System', value: 'forge' },
      { type: 'field', label: 'Resource', value: 'acme/web' },
      { type: 'field', label: 'Verbs', value: 'propose' },
      { type: 'field', label: 'Duration', value: '24 hours' },
    ],
    preview_complete: true,
    ...over,
  };
}
const accessBody = (over: Record<string, unknown> = {}) => ({ requestId: crypto.randomUUID(), question: 'Let this agent propose changes to acme/web?', subject: accessSubject(), ...over });
async function createAs(boardId: string, token: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await call('POST', `/v1/boards/${boardId}/approval-requests`, bearer(token), body);
  const json: unknown = await res.json();
  return { status: res.status, json: isRecord(json) ? json : {} };
}

/**
 * An agent's access request (plan 7), posted by Accounts on `access-requests:write` with an
 * `access-request/v1` subject. It is the same board-level approval request as a broker's, with its own
 * subject schema, its own posting scope and its own approve label.
 */
describe('an access request', () => {
  it('is created on access-requests:write, and offers Grant access (allow_once, workspace-admin) and Deny', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = accessBody();
      const created = await createAs(boardId, await accessWriter(), body);
      expect(created.status).toBe(201);
      expect(created.json).toEqual({ approvalRequestId: expect.stringMatching(/^apr_[0-9a-f]{16}$/), state: 'pending' });
      const [pushed] = (await boardStub(env, TENANT, boardId).getPushDeliveries()).map((d) => JSON.parse(d.body));
      expect(pushed).toMatchObject({
        event: 'elicitation.pending',
        cardId: '',
        approvalRequestId: created.json.approvalRequestId,
        question: body.question,
        options: [
          { id: 'allow_once', label: 'Grant access', meaning: 'approve', needsComment: false, scope: 'once', requires: 'workspace-admin' },
          { id: 'deny', label: 'Deny', meaning: 'reject', needsComment: false, scope: 'once' },
        ],
        approvalSubject: { schema: 'access-request/v1', id: body.subject.id, digest: body.subject.digest, revision: 1, expiresAt: body.subject.expires_at },
      });
      // A replay is the same record.
      const again = await createAs(boardId, await accessWriter(), body);
      expect(again.status).toBe(200);
      expect(again.json).toEqual(created.json);
    });
  });

  it('is pushed as a question treaty\'s question.v2 accepts, and a broker request keeps its own label', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      await createAs(boardId, await accessWriter(), accessBody());
      await create(boardId);
      const bodies = (await boardStub(env, TENANT, boardId).getPushDeliveries()).map((d) => JSON.parse(d.body));
      expect(bodies).toHaveLength(2);
      const schema: object = questionV2;
      const validator = new Validator(schema, '2020-12', false);
      for (const body of bodies) {
        const content = questionV2Content(body);
        const result = validator.validate(content);
        expect(result.errors.map((e) => `${e.instanceLocation}: ${e.error}`)).toEqual([]);
      }
      expect(questionV2Content(bodies[0]).body).toContain('An access request is waiting on a workspace owner or admin.');
      expect(bodies[0].options[0].label).toBe('Grant access');
      expect(bodies[1].options[0].label).toBe('Allow once');
    });
  });

  it('is refused without access-requests:write: a broker credential cannot post one, and an access credential cannot post a broker request', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const asBroker = await createAs(boardId, await service(), accessBody());
      expect(asBroker.status).toBe(403);
      expect(asBroker.json).toMatchObject({ error: { code: 'FORBIDDEN' } });
      const stkAsAccess = await createAs(boardId, await accessWriter(), createBody());
      expect(stkAsAccess.status).toBe(403);
      expect(stkAsAccess.json).toMatchObject({ error: { code: 'FORBIDDEN' } });
      // Reading alone posts neither.
      expect((await createAs(boardId, await service({ scope: 'approval-requests:read' }), accessBody())).status).toBe(403);
      expect((await createAs(boardId, await service({ scope: 'approvals:write cards:read' }), accessBody())).status).toBe(403);
      // Nothing was created.
      expect(await boardStub(env, TENANT, boardId).pendingElicitationDeliveries({ approvalRequests: true })).toEqual([]);
      // A holder of both scopes posts either kind.
      const both = await service({ scope: 'approval-requests:write access-requests:write' });
      expect((await createAs(boardId, both, accessBody())).status).toBe(201);
      expect((await createAs(boardId, both, createBody())).status).toBe(201);
    });
  });

  it('refuses a malformed access subject: a request id or digest of another shape, a revision other than 1, extra fields', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      for (const bad of [
        accessSubject({ id: 'acr_XYZ' }),
        accessSubject({ id: 'stk_0123456789abcdef' }),
        accessSubject({ digest: 'sha256:other' }),
        accessSubject({ revision: 2 }),
        accessSubject({ extra: true }),
        accessSubject({ expires_at: new Date(Date.now() - 1000).toISOString() }),
      ]) {
        const refused = await createAs(boardId, await accessWriter(), accessBody({ subject: bad }));
        expect(refused.status).toBe(400);
        expect(refused.json).toMatchObject({ error: { code: 'INVALID_APPROVAL_REQUEST' } });
      }
    });
  });

  it('is read back on approval-requests:read or access-requests:write, with the option once an admin grants it', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = accessBody();
      const id = (await createAs(boardId, await accessWriter(), body)).json.approvalRequestId;
      const path = `/v1/boards/${boardId}/approval-requests/${String(id)}`;
      expect((await call('GET', path, bearer(await accessWriter()))).status).toBe(200);
      expect((await call('GET', path, bearer(await service({ scope: 'cards:read' })))).status).toBe(403);
      const granted = await answer(boardId, id, 'usr_apr_admin', { option: 'allow_once', subject: { id: body.subject.id, digest: body.subject.digest } });
      expect(granted.status).toBe(200);
      expect(await readBack(boardId, id)).toMatchObject({
        state: 'approved',
        option: 'allow_once',
        decidedBy: { principalId: 'usr_apr_admin' },
        subject: { id: body.subject.id, digest: body.subject.digest },
      });
    });
  });

  it('is approved only by an owner or admin, with the binding; a member may deny', async () => {
    await legacy(async () => {
      const boardId = await seedBoard();
      const body = accessBody();
      const id = (await createAs(boardId, await accessWriter(), body)).json.approvalRequestId;
      const binding = { id: body.subject.id, digest: body.subject.digest };
      const byMember = await answer(boardId, id, 'usr_apr_member', { option: 'allow_once', subject: binding });
      expect(byMember.status).toBe(403);
      expect(await byMember.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      const unbound = await answer(boardId, id, 'usr_apr_admin', { option: 'allow_once' });
      expect(await unbound.json()).toMatchObject({ error: { code: 'APPROVAL_SUBJECT_MISMATCH' } });
      expect((await readBack(boardId, id)).state).toBe('pending');
      expect((await answer(boardId, id, 'usr_apr_member', { option: 'deny' })).status).toBe(200);
      expect(await readBack(boardId, id)).toMatchObject({ state: 'denied', option: 'deny' });
    });
  });
});

/**
 * The web signs in with a session cookie, which carries no Accounts role, so on the plane a
 * workspace owner answering from the browser was refused every owner-or-admin act. The app holds
 * its own plane token (aud = this deployment) and sends it with the answer; the role comes from it
 * only when it names the same person and workspace as the cookie, and it never changes who that is.
 */
const answerAs = (s: { boardId: string; id: string }, headers: Record<string, string>, body: unknown) =>
  call('POST', `/v1/boards/${s.boardId}/elicitations/${s.id}/answer`, headers, body);
async function rowCount(table: 'users' | 'memberships' | 'tenants'): Promise<number> {
  return Number(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n'));
}
/** How many people, memberships and workspaces exist: what placing someone would change. */
async function placementCounts(): Promise<number[]> {
  return [await rowCount('users'), await rowCount('memberships'), await rowCount('tenants')];
}
async function stateOf(s: { tenantId: string; boardId: string; id: string }): Promise<string | null> {
  const read = await boardStub(env, s.tenantId, s.boardId).getApprovalRequest(s.id);
  return read.ok ? read.value.state : null;
}

describe('on the Organization plane, a session-cookie answer takes its role from the app token', () => {
  const PLANE_ORG = 'org_0000000000000000ab05';
  const SECRET = 'test-session-secret-web-role';
  const OWNER_SUB = 'prn_0000000000000000ab51';
  const OTHER_SUB = 'prn_0000000000000000ab52';

  /** Plane on, a session secret set, an access request pending, and two people placed in the workspace. */
  async function withAccessRequest<T>(fn: (s: {
    boardId: string; id: string; tenantId: string; binding: { id: string; digest: string };
    ownerId: string; otherId: string; cookie: (userId: string) => Promise<string>;
    /** From here on the plane's key set cannot be fetched (a cold cache, the issuer answering 502). */
    keysDown: () => void;
  }) => Promise<T>): Promise<T> {
    let keysUp = true;
    const keysDown = () => {
      keysUp = false;
      __resetJwksCacheForTests();
    };
    return withOrgPlane(async () => {
      const before: unknown = Reflect.get(env, 'SESSION_SECRET');
      Object.assign(env, { SESSION_SECRET: SECRET });
      try {
        const tenantId = await ensureOrgTenant(env.DB, PLANE_ORG);
        const owner = await provisionOrgHuman(env.DB, tenantId, { sub: OWNER_SUB, email: 'web-owner@example.com', email_verified: true });
        const other = await provisionOrgHuman(env.DB, tenantId, { sub: OTHER_SUB, email: 'web-other@example.com', email_verified: true });
        if (!owner || !other) throw new Error('could not place the two people');
        const boardId = await seedBoard(tenantId);
        const svc = await planeToken({ sub: SERVICE, principalKind: 'service', org: PLANE_ORG, scope: 'access-requests:write', email: undefined, email_verified: undefined });
        const body = accessBody();
        const created = await createAs(boardId, svc, body);
        expect(created.status).toBe(201);
        const cookie = async (userId: string) =>
          `superpipeline_session=${await signSession({ userId, tenantId, exp: Date.now() + 60_000 }, SECRET)}`;
        return await fn({
          boardId, id: String(created.json.approvalRequestId), tenantId, binding: { id: body.subject.id, digest: body.subject.digest },
          ownerId: owner.userId, otherId: other.userId, cookie, keysDown,
        });
      } finally {
        if (before === undefined) Reflect.deleteProperty(env, 'SESSION_SECRET');
        else Object.assign(env, { SESSION_SECRET: before });
      }
    }, undefined, (jwks) => (keysUp ? new Response(jwks, { headers: { 'content-type': 'application/json' } }) : new Response('bad gateway', { status: 502 })));
  }
  const appToken = (sub: string, orgRole: string, over: Record<string, unknown> = {}, opts: Parameters<typeof planeToken>[1] = {}) =>
    planeToken({ sub, org: PLANE_ORG, orgRole, email: undefined, email_verified: undefined, ...over }, opts);

  it('grants when the cookie owner also sends their own app token naming them owner', async () => {
    await withAccessRequest(async (s) => {
      const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId), ...bearer(await appToken(OWNER_SUB, 'owner')) }, { option: 'allow_once', subject: s.binding });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ approvalRequest: { state: 'approved', option: 'allow_once', decidedBy: { principalId: OWNER_SUB } } });
    });
  });

  it('refuses the same cookie with no bearer: the cookie alone carries no Accounts role', async () => {
    await withAccessRequest(async (s) => {
      const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId) }, { option: 'allow_once', subject: s.binding });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
    });
  });

  it('ignores an owner token naming someone else: the cookie person is refused, and nothing is decided as the token\'s person', async () => {
    await withAccessRequest(async (s) => {
      const res = await answerAs(s, { Cookie: await s.cookie(s.otherId), ...bearer(await appToken(OWNER_SUB, 'owner')) }, { option: 'allow_once', subject: s.binding });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      // The bearer never changes who answers: a deny made the same way is the cookie person's.
      const denied = await answerAs(s, { Cookie: await s.cookie(s.otherId), ...bearer(await appToken(OWNER_SUB, 'owner')) }, { option: 'deny' });
      expect(denied.status).toBe(200);
      expect(await denied.json()).toMatchObject({ approvalRequest: { state: 'denied', decidedBy: { principalId: OTHER_SUB } } });
    });
  });

  it('ignores an owner token for the same person in another workspace', async () => {
    await withAccessRequest(async (s) => {
      const elsewhere = await appToken(OWNER_SUB, 'owner', { org: 'org_0000000000000000ab06' });
      const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId), ...bearer(elsewhere) }, { option: 'allow_once', subject: s.binding });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
    });
  });

  it('ignores a bearer that fails verification (another key, another audience): no 401, still refused', async () => {
    await withAccessRequest(async (s) => {
      const stranger = (await generateKeyPair('EdDSA')).privateKey;
      for (const bad of [
        await appToken(OWNER_SUB, 'owner', {}, { key: stranger }),
        await appToken(OWNER_SUB, 'owner', {}, { aud: 'https://elsewhere.test' }),
      ]) {
        const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId), ...bearer(bad) }, { option: 'allow_once', subject: s.binding });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      }
      expect(await stateOf(s)).toBe('pending');
    });
  });

  it('refuses when the app token names the person a member, or is not a human token', async () => {
    await withAccessRequest(async (s) => {
      for (const token of [await appToken(OWNER_SUB, 'member'), await appToken(OWNER_SUB, 'owner', { principalKind: 'agent' })]) {
        const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId), ...bearer(token) }, { option: 'allow_once', subject: s.binding });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      }
      expect(await stateOf(s)).toBe('pending');
    });
  });

  it('during an Accounts key-set outage, a cookie person is not refused on the bearer: Deny lands, Grant is refused for the role, not 503', async () => {
    await withAccessRequest(async (s) => {
      const token = await appToken(OWNER_SUB, 'owner');
      s.keysDown();
      const headers = { Cookie: await s.cookie(s.ownerId), ...bearer(token) };
      const grant = await answerAs(s, headers, { option: 'allow_once', subject: s.binding });
      expect(grant.status).toBe(403);
      expect(await grant.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      const deny = await answerAs(s, headers, { option: 'deny' });
      expect(deny.status).toBe(200);
      expect(await deny.json()).toMatchObject({ approvalRequest: { state: 'denied', decidedBy: { principalId: OWNER_SUB } } });
    });
  });

  // The board list: the check runs before routing, so any route shows it (the decision routes'
  // HTTP contracts list no 503, which is a separate matter from this change).
  it('without a cookie, a bearer that cannot be checked is still 503; with one, the cookie person reads on', async () => {
    await withAccessRequest(async (s) => {
      const token = await appToken(OWNER_SUB, 'owner');
      s.keysDown();
      const bare = await call('GET', '/v1/boards', bearer(token));
      expect(bare.status).toBe(503);
      expect(await bare.json()).toMatchObject({ error: 'token_check_unavailable' });
      expect((await call('GET', '/v1/boards', { Cookie: await s.cookie(s.ownerId), ...bearer(token) })).status).toBe(200);
    });
  });

  it('a forged or expired cookie does not lift the 503: with the key set unreachable the bearer is still the credential', async () => {
    await withAccessRequest(async (s) => {
      const token = await appToken(OWNER_SUB, 'owner');
      s.keysDown();
      const valid = await s.cookie(s.ownerId);
      const forged = `${valid.slice(0, -4)}${valid.endsWith('0000') ? '1111' : '0000'}`;
      const expired = `superpipeline_session=${await signSession({ userId: s.ownerId, tenantId: s.tenantId, exp: Date.now() - 1000 }, SECRET)}`;
      for (const cookie of [forged, expired]) {
        const res = await call('GET', '/v1/boards', { Cookie: cookie, ...bearer(token) });
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ error: 'token_check_unavailable' });
      }
    });
  });

  it('a cookie person with a verified bearer not entitled to superpipeline is not refused product_not_enabled, and gains no role', async () => {
    await withAccessRequest(async (s) => {
      const headers = { Cookie: await s.cookie(s.ownerId), ...bearer(await appToken(OWNER_SUB, 'owner', { ent: [] })) };
      const grant = await answerAs(s, headers, { option: 'allow_once', subject: s.binding });
      expect(grant.status).toBe(403);
      expect(await grant.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      expect((await answerAs(s, headers, { option: 'deny' })).status).toBe(200);
    });
  });

  it('a card queued with cookie and bearer records the same queuedGrant as with the cookie alone', async () => {
    await withAccessRequest(async (s) => {
      const queue = async (headers: Record<string, string>) => {
        const res = await call('POST', `/v1/boards/${s.boardId}/cards`, headers, { title: 'From the web' });
        expect(res.status).toBe(201);
        const json: unknown = await res.json();
        const card = isRecord(json) && isRecord(json.card) ? json.card : {};
        return card.queuedGrant;
      };
      const cookie = { Cookie: await s.cookie(s.ownerId) };
      const alone = await queue(cookie);
      const withToken = await queue({ ...cookie, ...bearer(await appToken(OWNER_SUB, 'owner', { mayDispatch: ['prn_0000000000000000ab59'] })) });
      expect(withToken).toEqual(alone);
    });
  });

  it('a bearer naming an unknown person, or an org with no workspace here, places nobody: users, memberships and tenants are unchanged', async () => {
    await withAccessRequest(async (s) => {
      const before = await placementCounts();
      for (const token of [
        await appToken('prn_0000000000000000ab5a', 'owner', { email: 'stranger@example.com', email_verified: true }),
        await appToken(OWNER_SUB, 'owner', { org: 'org_0000000000000000ab5b', email: 'web-owner@example.com', email_verified: true }),
      ]) {
        const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId), ...bearer(token) }, { option: 'allow_once', subject: s.binding });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      }
      expect(await placementCounts()).toEqual(before);
    });
  });

  it('an owner token for another real workspace the same person belongs to adds no role on the cookie\'s workspace', async () => {
    await withAccessRequest(async (s) => {
      const SECOND_ORG = 'org_0000000000000000ab5c';
      const second = await ensureOrgTenant(env.DB, SECOND_ORG);
      const there = await provisionOrgHuman(env.DB, second, { sub: OWNER_SUB, email: 'web-owner@example.com', email_verified: true });
      expect(there?.userId).toBe(s.ownerId);
      const res = await answerAs(s, { Cookie: await s.cookie(s.ownerId), ...bearer(await appToken(OWNER_SUB, 'owner', { org: SECOND_ORG })) }, { option: 'allow_once', subject: s.binding });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_ADMIN_REQUIRED' } });
      expect(await stateOf(s)).toBe('pending');
    });
  });
});
