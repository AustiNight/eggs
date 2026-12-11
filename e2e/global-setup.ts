import { chromium, devices, type FullConfig } from '@playwright/test'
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
    // Same browser identity as the tests' "chromium" project (a plain launch announces itself as HeadlessChrome).
    const page = await browser.newPage({ ...devices['Desktop Chrome'], baseURL })
    let step = 'open /sign-in'
    try {
      await page.goto('/sign-in')
      step = 'fill the email field'
      await page.getByLabel(/email/i).fill(email)
      step = 'fill the password field'
      await page.getByLabel(/^password$/i).fill(password)
      step = 'submit'
      await page.getByRole('button', { name: /sign in|continue/i }).click()
      step = 'reach the dashboard'
      await page.waitForURL('**/dashboard', { timeout: 30000 })
    } catch (e) {
      // Report what the page says, with anything that could be a credential removed.
      // (Typed values are not part of a page's inner text, and are stripped anyway.)
      const clean = (t: string) => t.split(email).join('<email>').split(password).join('<password>')
      const alerts = (await page.locator('[role="alert"], .cl-formFieldErrorText, .cl-alertText, .cl-alert').allInnerTexts().catch(() => []))
        .map(t => t.trim()).filter(Boolean).join(' | ')
      const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
      const where = page.url().split('?')[0]
      const cause = clean(String((e as Error).message ?? e).split('\n')[0])
      throw new Error(
        `E2E sign-in failed at step "${step}" (page: ${where}; ${cause}). ` +
        (alerts ? `The page said: "${clean(alerts)}". ` : '') +
        `Visible page text: "${clean(body)}". ` +
        'Check the PLAYWRIGHT_STAGING_URL / TEST_USER_EMAIL / TEST_USER_PASSWORD repository secrets and the account\'s state in Clerk.',
      )
    }
    mkdirSync(dirname(AUTH_STATE), { recursive: true })
    await page.context().storageState({ path: AUTH_STATE })
  } finally {
    await browser.close()
  }
}
