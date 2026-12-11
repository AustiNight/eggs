import { defineConfig, devices } from '@playwright/test'

/**
 * E2E test config for E.G.G.S.
 * Smoke tests (@smoke tag) run on every PR.
 * Full suite runs nightly and on merge to main.
 */
export default defineConfig({
  testDir: './e2e',
  // Signs in once, outside any test, and saves the browser state (see the file for why).
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI
    ? [['github'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : [['html', { open: 'on-failure' }]],

  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5173',
    storageState: 'e2e/.auth/user.json',
    // No traces and no videos. These tests run signed in, and a trace records
    // every request with its cookies and Authorization header plus the browser
    // storage, i.e. the test account's live session. The report is uploaded as
    // a workflow artifact of a PUBLIC repository, so a trace would publish that
    // session. For a trace while debugging on your own machine, pass
    // `--trace on` on the command line and do not upload the result.
    // e2e/check-upload.sh enforces this before every artifact upload.
    trace: 'off',
    video: 'off',
    // A still image of the page at the moment of failure; holds no cookies or tokens.
    screenshot: 'only-on-failure'
  },

  projects: [
    // Web — primary browsers
    { name: 'chromium',  use: { ...devices['Desktop Chrome']  } },
    { name: 'firefox',   use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit',    use: { ...devices['Desktop Safari']  } },

    // Mobile web — viewport + touch simulation
    { name: 'mobile-chrome',  use: { ...devices['Pixel 7']       } },
    { name: 'mobile-safari',  use: { ...devices['iPhone 15 Pro'] } }
  ],

  // Start the Vite dev server for local E2E runs
  webServer: process.env.CI ? undefined : {
    command: 'npm --prefix eggs-frontend run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: !process.env.CI
  }
})
