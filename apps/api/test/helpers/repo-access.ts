/**
 * A fake workspace answering `POST /api/access/decide`, for the repository access tests. It turns
 * `REPO_ACCESS` and the plane on the shared `env` (the board DO reads the same object), replaces
 * `fetch` for the duration, records every question asked, and puts both back afterwards.
 */
import { env } from 'cloudflare:test';
import { clearRepoAccessCacheForTests, type RepoTarget } from '../../src/access/repo-access';
import { PLANE, PLANE_ENV } from './org-plane';

export const DECIDE_CREDENTIAL = 'svc_00000000000000000dec:decide-secret';
export const DECIDE_URL = `${PLANE}/api/access/decide`;

export interface Question { subject: string; verb: string; resources: RepoTarget[] }
/** How the fake answers one question: a decision per resource, or a whole response. */
export type Answer = (q: Question, signal: AbortSignal | undefined) => Response | Promise<Response>;

export interface FakeAccounts {
  /** Every question that reached the workspace, in order. */
  questions: Question[];
  /** Every URL fetched while the fake was installed. */
  urls: string[];
  /** Replace how the next questions are answered. */
  answer: Answer;
}

/** Allow every resource except those whose `system:path` is in `refused`. */
export function allowExcept(refused: string[] = [], reasons: string[] = ['no-grant']): Answer {
  return (q) => Response.json({
    policyVersion: 3,
    decisions: q.resources.map((r, i) => {
      const no = refused.includes(`${r.system}:${r.path}`);
      return { ...r, allow: !no, reasons: no ? reasons : ['grt_0000000001'], decisionId: `pdc_${String(i).padStart(20, '0')}` };
    }),
  });
}

/** A workspace that accepts the request and never answers; the client's abort ends it. */
export const hangs: Answer = (_q, signal) => new Promise<Response>((_resolve, reject) => {
  signal?.addEventListener('abort', () => reject(new Error('aborted')));
});

export const down: Answer = () => new Response('unavailable', { status: 503 });

const KNOBS = ['REPO_ACCESS', 'ACCESS_DECIDE_CREDENTIAL', ...Object.keys(PLANE_ENV)];

const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/**
 * Run `fn` with `REPO_ACCESS=mode`, the plane on and the credential set (each overridable in
 * `vars`; `undefined` removes one), and the fake workspace answering.
 */
export async function withAccounts<T>(
  mode: string, fn: (fake: FakeAccounts) => Promise<T>, vars: Record<string, string | undefined> = {},
): Promise<T> {
  const saved = KNOBS.map((k): [string, boolean, unknown] => [k, Reflect.has(env, k), Reflect.get(env, k)]);
  const set: Record<string, string | undefined> = { ...PLANE_ENV, REPO_ACCESS: mode, ACCESS_DECIDE_CREDENTIAL: DECIDE_CREDENTIAL, ...vars };
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined) Reflect.deleteProperty(env, k);
    else Reflect.set(env, k, v);
  }
  clearRepoAccessCacheForTests();
  const realFetch = globalThis.fetch;
  const fake: FakeAccounts = { questions: [], urls: [], answer: allowExcept() };
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    fake.urls.push(url);
    if (url !== DECIDE_URL) return realFetch(input, init);
    const raw = init?.body;
    if (typeof raw !== 'string') throw new Error('expected a JSON body');
    const q: Question = JSON.parse(raw);
    fake.questions.push(q);
    return fake.answer(q, init?.signal ?? undefined);
  };
  try {
    return await fn(fake);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, had, v] of saved) {
      if (had) Reflect.set(env, k, v);
      else Reflect.deleteProperty(env, k);
    }
    clearRepoAccessCacheForTests();
  }
}
