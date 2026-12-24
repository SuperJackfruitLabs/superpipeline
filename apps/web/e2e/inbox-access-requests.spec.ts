// apps/web/e2e/inbox-access-requests.spec.ts — agents' access requests in the Inbox, answered on the real board: the
// realistic workspace with its two access requests (one whose preview is complete, one whose preview was cut) seeded
// as the board's approval requests.
//
// One read is served from the fixture: under dev headers the board's pending-questions read resolves its caller as a
// dev agent (it is open to agents and people, and dev headers name an agent without a token), and an agent is shown no
// approval requests. A signed-in person's session is never an agent, so in a deployment the read carries them. The
// page's read is passed through and the fixture's requests, in the read's own shape, are added to it; the answer goes
// to the real board, which checks the option, the role and the subject's id and digest against the seeded request (and a request it
// answered leaves the served read).
import { expect, test } from '@playwright/test';
import { realisticAccessRequests, REALISTIC_BOARD_IDS, REALISTIC_TENANT, REALISTIC_USER } from '../src/lib/fixtures/realistic';
import { seedRealistic, useRealistic } from './support/realistic-inbox';
import { API } from './support/seed';
import { waitForAppReady } from './support/readiness';

const AS_OWNER = { 'X-Tenant-Id': REALISTIC_TENANT, 'X-User-Id': REALISTIC_USER, 'Content-Type': 'application/json' };

test('access requests head the Inbox; Grant answers the one shown on the board, a cut preview cannot be granted', async ({ page, request }) => {
  await seedRealistic(request, { accessRequests: true });
  await useRealistic(page);
  const requests = realisticAccessRequests();
  // A request the board answered leaves the served read, as it leaves the real one.
  const decided = new Set<string>();
  page.on('response', (res) => {
    const m = /\/elicitations\/([^/]+)\/answer$/.exec(res.url());
    if (m && res.request().method() === 'POST' && res.ok()) decided.add(m[1]);
  });
  await page.route(/\/v1\/boards\/([^/]+)\/elicitations\/pending$/, async (route) => {
    const boardId = /\/v1\/boards\/([^/]+)\//.exec(route.request().url())?.[1] ?? '';
    const res = await route.fetch();
    const read: unknown = await res.json();
    const served = typeof read === 'object' && read !== null && 'elicitations' in read && Array.isArray(read.elicitations) ? read.elicitations : [];
    await route.fulfill({ response: res, json: { elicitations: [...served, ...(requests[boardId] ?? []).filter((r) => !decided.has(r.approvalRequestId)).map((r) => ({ event: 'elicitation.pending', boardId, cardId: '', elicitationId: r.approvalRequestId, ...r }))] } });
  });
  await page.goto('/inbox');
  await waitForAppReady(page);

  const group = page.locator('#ib-g-access');
  await expect(group).toContainText('Access requests', { timeout: 15_000 });
  // The first group on the page, before every card group.
  await expect(page.locator('.ib-group').first()).toHaveAttribute('id', 'ib-g-access');
  // The headline counts the cards and its lede names the requests: it never contradicts the group.
  await expect(page.locator('.ib-head')).toContainText('Two access requests,');

  const kai = group.locator('[data-access-row="apr_rl_access_1"]');
  await expect(kai.locator('h4')).toHaveText('coder-kai wants read on acme/estate (github) for 1 hour');
  await expect(kai).toContainText('Card “plan 7 proof 4”');

  const cut = group.locator('[data-access-row="apr_rl_access_2"]');
  await expect(cut.getByRole('button', { name: /^Grant/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(cut).toContainText('Grant is off');

  await kai.getByRole('button', { name: /^Grant/ }).click();
  await expect(kai.getByRole('status')).toHaveText('Granted.');
  await expect(kai).toHaveCount(0, { timeout: 15_000 });

  // The board took that grant: the request is decided, so a second answer is refused as already decided.
  const again = await request.post(`${API}/v1/boards/${REALISTIC_BOARD_IDS.planning}/elicitations/apr_rl_access_1/answer`, {
    headers: AS_OWNER, data: { option: 'deny', subject: { id: requests[REALISTIC_BOARD_IDS.planning][0].approvalSubject.id, digest: requests[REALISTIC_BOARD_IDS.planning][0].approvalSubject.digest } },
  });
  expect(again.status()).toBe(409);
  expect(await again.json()).toMatchObject({ error: { code: 'ELICITATION_NOT_PENDING', message: 'this approval request is already approved' } });
  await expect(cut).toBeVisible();
});
