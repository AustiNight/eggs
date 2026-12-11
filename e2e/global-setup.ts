import { chromium, type FullConfig } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Where the signed-in browser state is kept for the run. Never uploaded, never committed. */
export const AUTH_STATE = 'e2e/.auth/user.json'

/**
 * Sign in ONCE per run, outside any test.
 *
 * Why here and not in a per-test fixture (as it was until 2026-12):
 *  - A sign-in inside a test is recorded in that test's failure artifacts. The
 *    page snapshot and trace of a failed sign-in contained the typed email and
 *    password, and the report is uploaded as a workflow artifact of a public
 *    repository. Nothing in global setup is traced, filmed or snapshotted.
 *  - Every test (and each of its retries) signed in again: 12 attempts per run.
 *    With a rejected password that locked the account at Clerk, and every later
 *    push kept it locked.
 *
 * If sign-in fails, the error says what the page said (for example "Your
 * account is locked…") and never includes the credentials.
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
  const email = process.env.TEST_USER_EMAIL ?? ''
  const password = process.env.TEST_USER_PASSWORD ?? ''
  if (!email || !password) {
    throw new Error('TEST_USER_EMAIL and TEST_USER_PASSWORD must be set for E2E tests')
  }
  const baseURL = config.projects[0]?.use.baseURL ?? process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:5173'

  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ baseURL })
    await page.goto('/sign-in')
    await page.getByLabel(/email/i).fill(email)
    await page.getByLabel(/^password$/i).fill(password)
    await page.getByRole('button', { name: /sign in|continue/i }).click()
    try {
      await page.waitForURL('**/dashboard', { timeout: 30000 })
    } catch {
      // Report what the page says, with anything that could be a credential removed.
      const said = (await page.locator('[role="alert"], .cl-formFieldErrorText, .cl-alertText, .cl-alert').allInnerTexts().catch(() => []))
        .map(t => t.trim()).filter(Boolean).join(' | ')
        .split(email).join('<email>').split(password).join('<password>')
      const where = page.url().split('?')[0]
      throw new Error(
        `E2E sign-in did not reach the dashboard (stopped at ${where}). ` +
        (said ? `The page said: "${said}"` : 'The page showed no error message.') +
        ' Check the TEST_USER_EMAIL / TEST_USER_PASSWORD repository secrets and the account\'s state in Clerk.',
      )
    }
    mkdirSync(dirname(AUTH_STATE), { recursive: true })
    await page.context().storageState({ path: AUTH_STATE })
  } finally {
    await browser.close()
  }
}
