import { expect, test } from '@playwright/test';
import { storageStatePath } from './preview-fixtures';

/**
 * Smoke tests for a deployed PR preview environment.
 *
 * Asserts the preview login gate (preview-auth.middleware) behaves per role and
 * that core pages render for users who pass it. Runs only under
 * playwright.preview.config.ts (needs PREVIEW_URL + the minted storage states).
 */

// Core pages every gate-passing user should be able to load.
const CORE_PAGES = ['/', '/models', '/images'];

// Roles that MUST clear the gate (mod via code, tester/gold via Flipt allowlist).
const ALLOWED_ROLES = ['mod', 'tester', 'gold'] as const;

for (const role of ALLOWED_ROLES) {
  test.describe(`gate passes for ${role}`, () => {
    test.use({ storageState: storageStatePath(role) });

    for (const path of CORE_PAGES) {
      test(`${role} loads ${path}`, async ({ page }) => {
        const resp = await page.goto(path, { waitUntil: 'domcontentloaded' });
        expect(resp?.status(), `HTTP status for ${path}`).toBeLessThan(400);
        // Not bounced to either gate destination.
        expect(page.url(), 'should not redirect to /login').not.toContain('/login');
        expect(page.url(), 'should not redirect to /preview-restricted').not.toContain(
          '/preview-restricted'
        );
      });
    }
  });
}

test.describe('gate denies a logged-in non-tester', () => {
  test.use({ storageState: storageStatePath('restricted') });

  test('restricted user is redirected to /preview-restricted', async ({ page }) => {
    await page.goto('/models', { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/preview-restricted/);
  });

  test('restricted user is refused on the API too', async ({ page }) => {
    for (const path of ['/api/v1/me', '/api/trpc/user.getSettings', '/api/page-data/images/1']) {
      const res = await page.request.get(path, { maxRedirects: 0 });
      expect(res.status(), `HTTP status for ${path}`).toBe(403);
    }
  });
});

test.describe('gate admits an allowlisted tester on the API', () => {
  test.use({ storageState: storageStatePath('tester') });

  test('tester reaches /api/v1/me', async ({ page }) => {
    const res = await page.request.get('/api/v1/me', { maxRedirects: 0 });
    expect(res.status(), 'HTTP status for /api/v1/me').toBe(200);
  });
});

test.describe('gate denies anonymous', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('anonymous user is redirected to /login', async ({ page }) => {
    await page.goto('/models', { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/login/);
  });

  test('anonymous user is refused on the API, except the session endpoint', async ({ page }) => {
    for (const path of [
      '/api/v1/models?limit=1',
      '/api/trpc/user.getSettings',
      // A route on no endpoint wrapper.
      '/api/page-data/images/1',
    ]) {
      const res = await page.request.get(path, { maxRedirects: 0 });
      expect(res.status(), `HTTP status for ${path}`).toBe(403);
    }
    const session = await page.request.get('/api/auth/session', { maxRedirects: 0 });
    expect(session.status(), 'HTTP status for /api/auth/session').toBe(200);
    // The client error reporter is exempt: the sign-in pages report through it while signed out.
    // A valid same-origin report (the route refuses any other) is accepted.
    const report = await page.request.post('/api/application-error', {
      data: JSON.stringify({ name: 'preview-smoke-probe', message: 'preview smoke', stack: '' }),
      headers: { origin: new URL(process.env.PREVIEW_URL ?? '').origin },
      maxRedirects: 0,
    });
    expect(report.status(), 'HTTP status for /api/application-error').toBe(200);
  });

  test('anonymous user can still load /preview-restricted', async ({ page }) => {
    const resp = await page.goto('/preview-restricted', { waitUntil: 'domcontentloaded' });
    expect(resp?.status(), 'HTTP status for /preview-restricted').toBe(200);
    await expect(page.getByText('Preview Environment')).toBeVisible();
  });
});
