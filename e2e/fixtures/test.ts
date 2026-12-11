import { test as base, type Page } from '@playwright/test'

/**
 * `authedPage` — a page that is already signed in.
 *
 * The sign-in itself happens once per run in e2e/global-setup.ts; its browser
 * state is loaded into every test through `storageState` in
 * playwright.config.ts. No test types the credentials, so they cannot end up
 * in a failure snapshot, trace or video.
 */
export const test = base.extend<{ authedPage: Page }>({
  authedPage: async ({ page }, use) => {
    await page.goto('/dashboard')
    await page.waitForURL('**/dashboard', { timeout: 15000 })
    await use(page)
  }
})

export { expect } from '@playwright/test'
