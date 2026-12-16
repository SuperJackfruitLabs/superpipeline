// apps/web/e2e/visual/warm-up.ts — the capture run's globalSetup: load one fixture screen until the app says
// it is ready, before the first capture starts its own clock.
//
// A cold dev server compiles the app's modules on the first browser load, and the Worker starts the board's
// Durable Object on the first read. On a saturated CI runner that first load outlasted the 20 s ready wait, so
// whichever screen ran first failed (SP-Board-Daylight, forge run 2997) while the other 64 passed. Waiting here
// once, with room to spare, keeps each capture's own wait honest. It never fails the run: a warm-up that does
// not finish is logged, and the first capture then says what is wrong.
import { chromium, request as http } from '@playwright/test';
import { seedWorld, FIXTURE_TENANT, FIXTURE_USER } from './fixture/seed';
import { DX } from './steps';
import { PORTS } from '../../scripts/ports';

const LIMIT_MS = 120_000;

export default async function warmUp(): Promise<void> {
  const started = Date.now();
  const left = () => Math.max(1, LIMIT_MS - (Date.now() - started));
  try {
    const api = await http.newContext();
    try { await seedWorld(api); } finally { await api.dispose(); }
    const browser = await chromium.launch({ timeout: left() });
    try {
      const context = await browser.newContext({ baseURL: PORTS.webUrl });
      await context.addInitScript(([t, u]) => {
        localStorage.setItem('superpipeline.devTenant', t);
        localStorage.setItem('superpipeline.devUser', u);
      }, [FIXTURE_TENANT, FIXTURE_USER] as const);
      const page = await context.newPage();
      await page.goto(DX, { timeout: left() });
      await page.waitForFunction(() => document.documentElement.dataset.ready === 'true', undefined, { timeout: left() });
    } finally {
      await browser.close();
    }
    console.log(`[visual warm-up] ${PORTS.webUrl}${DX} ready in ${Date.now() - started} ms`);
  } catch (e) {
    console.log(`[visual warm-up] gave up after ${Date.now() - started} ms (${String(e).split('\n')[0]}); the first capture may fail`);
  }
}
