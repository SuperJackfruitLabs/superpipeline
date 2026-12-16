// apps/web/e2e/visual/playwright.visual.config.ts — capture this tree's visual screens (capture.spec.ts).
// Never reuses a running server: base and head take turns on the same ports, and each must be served by
// its own tree.
import { defineConfig, devices } from '@playwright/test';
import { PORTS } from '../../scripts/ports';
export default defineConfig({
  testDir: '.',
  testMatch: ['capture.spec.ts'],
  // Loads one screen on the fresh servers until the app is ready, so the first capture is not also the cold start.
  globalSetup: './warm-up.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  reporter: [['list']],
  outputDir: '../../test-results/visual-artifacts',
  // Reduced motion: the logo animation (LogoMotion.svelte) and every transition sit at rest for the camera.
  use: { ...devices['Desktop Chrome'], baseURL: PORTS.webUrl, deviceScaleFactor: 1, timezoneId: 'Asia/Kolkata', reducedMotion: 'reduce' },
  // The Worker only needs its assets directory to exist (wrangler refuses to start without it); the screens
  // are served by Vite, so building the web here spent about 26 s per tree on the forge runner for nothing.
  webServer: [
    { command: 'node -e "require(\'node:fs\').mkdirSync(\'../../build\', { recursive: true })" && pnpm --filter @superpipeline/api dev:setup && pnpm --filter @superpipeline/api dev:pixel', url: `${PORTS.apiUrl}/health`, reuseExistingServer: false, timeout: 180_000 },
    { command: 'pnpm --filter @superpipeline/web dev', url: PORTS.webUrl, reuseExistingServer: false, timeout: 120_000 },
  ],
});
