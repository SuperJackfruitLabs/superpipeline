// apps/web/src/lib/components/inbox/access-requests.test.ts
import { describe, expect, it } from 'vitest';
import { isAccessRequest, type PendingAccessRequest } from '$lib/api/access-requests';
import { realisticAccessRequests, REALISTIC_BOARD_IDS, REALISTIC_NOW_MS } from '$lib/fixtures/realistic';
import { accessView, agentHandle, answerFor, dayWords, durationWords, NO_OPTION, PREVIEW_CUT, refusalWords } from './access-requests';

const fixture = realisticAccessRequests();
const [KAI] = fixture[REALISTIC_BOARD_IDS.planning];
const [CUT] = fixture[REALISTIC_BOARD_IDS.devex];
const TZ = 'Asia/Kolkata';
const BOARD = { id: REALISTIC_BOARD_IDS.planning, name: 'Planning & Roadmap' };

describe('isAccessRequest (the same filter as supi access)', () => {
  it('keeps an access-request/v1 approval request and nothing else', () => {
    const broker = { ...KAI, approvalRequestId: 'apr_2', approvalSubject: { ...KAI.approvalSubject, id: 'stk_req_1', schema: 'stk-capability/v1' } };
    const cardQuestion = { ...KAI, elicitationId: 'eli_1', approvalRequestId: undefined, approvalSubject: undefined, cardId: 'crd_1' };
    const noDigest = { ...KAI, approvalSubject: { ...KAI.approvalSubject, digest: undefined } };
    const emptyId = { ...KAI, approvalRequestId: '' };
    expect([KAI, broker, cardQuestion, noDigest, emptyId, null, 'apr_1'].filter(isAccessRequest)).toEqual([KAI]);
  });
});

describe('accessView', () => {
  it('builds the headline and meta line from the preview fields', () => {
    const v = accessView(KAI, BOARD, REALISTIC_NOW_MS, TZ);
    expect(v.headline).toBe('coder-kai wants read on acme/estate (github) for 1 hour');
    expect(v.agent).toBe('coder-kai');
    expect(v.card).toEqual({ text: 'plan 7 proof 4', href: null });
    // Asked 2.5 h before 09:00 UTC (14:30 in Kolkata); decide by 26 h after it.
    expect(v.asked).toBe('asked 12:00');
    expect(v.decideBy).toBe('decide by tomorrow, 16:30');
    expect(v.reason).toMatch(/^plan 7 end-to-end proof/);
    expect(v.grantable).toBe(true);
  });

  it('shows every preview block verbatim, links only when https', () => {
    const v = accessView(CUT, BOARD, REALISTIC_NOW_MS, TZ);
    expect(v.blocks.map((b) => [b.label, b.value])).toEqual((CUT.approvalSubject.preview ?? []).map((b) => [b.label, b.type === 'field' ? b.value : b.type === 'link' ? b.url : b.text]));
    expect(v.blocks.find((b) => b.label === 'Card')?.href).toBe('https://work.example/c/crd_rl_devex_reported_1');
    expect(v.card?.href).toBe('https://work.example/c/crd_rl_devex_reported_1');
    expect(v.blocks.find((b) => b.label === 'Reason')?.value).toBe('Fix the flaky login test.\nNeeds a branch push to rerun CI on the fix.');
    const unsafe: PendingAccessRequest = { ...CUT, approvalSubject: { ...CUT.approvalSubject, preview: [{ type: 'link', label: 'Card', url: 'javascript:alert(1)' }] } };
    expect(accessView(unsafe, BOARD, REALISTIC_NOW_MS).blocks[0].href).toBeNull();
    expect(v.grantable).toBe(false);
  });

  it('falls back to the question when the fields are missing', () => {
    const bare: PendingAccessRequest = { ...KAI, approvalSubject: { ...KAI.approvalSubject, preview: [] } };
    const v = accessView(bare, BOARD, REALISTIC_NOW_MS, TZ);
    expect(v.headline).toBe('Grant coder-kai read on github:acme/estate for 1h?');
    expect(v.reason).toBeNull();
    expect(v.card).toBeNull();
    expect(accessView({ ...bare, question: undefined }, BOARD, REALISTIC_NOW_MS).headline).toBe('An agent asks for access');
  });

  it('reads the words the workspace writes', () => {
    expect(agentHandle('coder-kai (prn_0123)')).toBe('coder-kai');
    expect(agentHandle('Asha Rao')).toBe('Asha Rao');
    expect(durationWords('24 hours after approval')).toBe('for 24 hours');
    expect(durationWords('1 hours after approval')).toBe('for 1 hour');
    expect(durationWords('until Friday')).toBe('for until Friday');
    expect(dayWords('2026-11-18T12:00:00.000Z', REALISTIC_NOW_MS, TZ)).toBe('today, 17:30');
    expect(dayWords('2026-11-21T12:00:00.000Z', REALISTIC_NOW_MS, TZ)).toBe('Sat 21 Nov, 17:30');
  });
});

describe('answerFor', () => {
  it('binds the subject id and digest the request was read with, and the request’s own option ids', () => {
    expect(answerFor(KAI, 'grant')).toEqual({ ok: true, body: { option: 'allow_once', subject: { id: KAI.approvalSubject.id, digest: KAI.approvalSubject.digest } } });
    expect(answerFor(KAI, 'deny')).toEqual({ ok: true, body: { option: 'deny', subject: { id: KAI.approvalSubject.id, digest: KAI.approvalSubject.digest } } });
    const renamed: PendingAccessRequest = { ...KAI, options: [{ id: 'yes_please', meaning: 'approve' }, { id: 'no_thanks', meaning: 'reject' }] };
    expect(answerFor(renamed, 'grant')).toMatchObject({ ok: true, body: { option: 'yes_please' } });
    expect(answerFor(renamed, 'deny')).toMatchObject({ ok: true, body: { option: 'no_thanks' } });
  });

  it('never grants a request whose preview was cut, and still denies it', () => {
    expect(answerFor(CUT, 'grant')).toEqual({ ok: false, reason: PREVIEW_CUT });
    const unsaid: PendingAccessRequest = { ...CUT, approvalSubject: { ...CUT.approvalSubject, previewComplete: undefined } };
    expect(answerFor(unsaid, 'grant')).toEqual({ ok: false, reason: PREVIEW_CUT });
    expect(answerFor(CUT, 'deny')).toEqual({ ok: true, body: { option: 'deny', subject: { id: CUT.approvalSubject.id, digest: CUT.approvalSubject.digest } } });
  });

  it('sends nothing when the request offers no option for that decision', () => {
    expect(answerFor({ ...KAI, options: [{ id: 'deny', meaning: 'reject' }] }, 'grant')).toEqual({ ok: false, reason: NO_OPTION.grant });
    expect(answerFor({ ...KAI, options: undefined }, 'deny')).toEqual({ ok: false, reason: NO_OPTION.deny });
  });
});

describe('refusalWords', () => {
  it('says each refusal in plain words, and passes any other sentence through', () => {
    expect(refusalWords(403, { error: { code: 'WORKSPACE_ADMIN_REQUIRED', message: 'x' } })).toBe('Only a workspace owner or admin can grant access. You can still deny it.');
    expect(refusalWords(409, { error: { code: 'ELICITATION_NOT_PENDING', message: 'this approval request is already approved' } })).toBe('Someone already decided this request.');
    expect(refusalWords(409, { error: { code: 'APPROVAL_SUBJECT_MISMATCH', message: 'x' } })).toMatch(/changed after it was shown/);
    expect(refusalWords(409, { error: { code: 'DECISION_EXPIRED', message: 'x' } })).toBe('This request expired before it was decided.');
    expect(refusalWords(400, { error: { code: 'SOMETHING_NEW', message: 'The board is closed.' } })).toBe('The board is closed.');
    expect(refusalWords(502, null)).toBe('The board refused that answer (502).');
  });
});
