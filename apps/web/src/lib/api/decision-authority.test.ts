import { describe, it, expect, beforeEach, vi } from 'vitest';
import { answerAccessRequest } from './access-requests';
import { answerElicitation, resolveGate } from './gates';
import { createBoard, patchStage, setStages } from './boards';
import { forgetHubToken } from '../hub-token';

/**
 * On the Organization plane the session cookie carries no Accounts workspace role, so the writes
 * that need one (Grant access, Always allow, a gate decision an admins-quorum counts, and changing
 * decision policy: creating a board whose stages name deciders, rewriting or patching stages,
 * checkpoint policy) send the app's own plane token alongside the cookie. The server takes the role from it only when it names
 * the signed-in person. With no token, nothing is sent and the cookie stands alone.
 */
const APP_JWT = `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')}.s`;

beforeEach(() => {
  vi.restoreAllMocks();
  forgetHubToken();
});

/** A same-origin back end in plane mode: `/hub/token` answers `token`, every other request 200. */
function stubPlane(token: string | null) {
  const spy = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url.startsWith('/hub/token')) return Response.json({ token, signIn: 'org-plane', hubConfigured: false });
    return Response.json({});
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

/** The Authorization the request to `path` carried: undefined if there was no such request, null if none was sent. */
function authorizationTo(spy: ReturnType<typeof stubPlane>, path: string): string | null | undefined {
  const call = spy.mock.calls.find(([url]) => url === path);
  return call ? new Headers(call[1]?.headers).get('Authorization') : undefined;
}

const ANSWERS: [string, () => Promise<Response>, string][] = [
  ['answerAccessRequest', () => answerAccessRequest('brd_1', 'apr_1', { option: 'allow_once', subject: { id: 'acr_1', digest: 'sha256:x' } }), '/v1/boards/brd_1/elicitations/apr_1/answer'],
  ['answerElicitation', () => answerElicitation('brd_1', 'eli_1', { option: 'always' }), '/v1/boards/brd_1/elicitations/eli_1/answer'],
  ['resolveGate', () => resolveGate('brd_1', 'gat_1', 'approve'), '/v1/boards/brd_1/gates/gat_1/resolve'],
  ['createBoard', () => createBoard('Publishing', [{ key: 'approve', name: 'Approve', order: 0, ownerKind: 'human', gate: 'approval' }]).then(() => Response.json({})), '/v1/boards'],
  ['setStages', () => setStages('brd_1', [{ key: 'review', name: 'Review', order: 0, ownerKind: 'human', gate: 'none' }]), '/v1/boards/brd_1/stages'],
  ['patchStage', () => patchStage('brd_1', 'review', { gate: 'none' }), '/v1/boards/brd_1/stages/review'],
];

describe('decisions carry the app token when there is one', () => {
  it.each(ANSWERS)('%s sends Authorization: Bearer <app token>, to its own origin only', async (_name, send, path) => {
    const spy = stubPlane(APP_JWT);
    await send();
    expect(authorizationTo(spy, path)).toBe(`Bearer ${APP_JWT}`);
    // Every request went to this origin: the token is never handed elsewhere.
    for (const [url] of spy.mock.calls) expect(url.startsWith('/')).toBe(true);
  });

  it.each(ANSWERS)('%s sends no Authorization when there is no token', async (_name, send, path) => {
    const spy = stubPlane(null);
    await send();
    expect(authorizationTo(spy, path)).toBeNull();
  });
});
