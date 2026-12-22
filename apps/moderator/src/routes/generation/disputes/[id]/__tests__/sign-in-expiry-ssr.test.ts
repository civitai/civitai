// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appFileUrl, compileForSsr, type SsrComponent } from '../../../../../test/svelte-ssr';

/** The orchestrator sign-in's expiry, shown before it runs out, with a way to sign in again. */
let expiry: SsrComponent;
beforeAll(async () => {
  expiry = await compileForSsr({
    file: 'src/lib/components/SignInExpiry.svelte',
    imports: [
      [
        /from '\$lib\/orchestrator-sign-in';/,
        `from '${appFileUrl('src/lib/orchestrator-sign-in.ts')}';`,
      ],
      [/import \{ LINK_CLASS \} from '\$lib\/format';/, "const LINK_CLASS = '';"],
    ],
  });
});
afterAll(() => expiry?.dispose());

const show = (expiresAt: Date | null) => {
  document.body.innerHTML = expiry.render({ expiresAt, returnTo: '/generation/disputes/2' });
  return document.querySelector('[data-sign-in-expiry]');
};

describe('the orchestrator sign-in expiry', () => {
  it('says how long is left, warns near the end, and links to sign in again', () => {
    const later = show(new Date(Date.now() + 42 * 60_000 + 30_000));
    expect(later?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Orchestrator sign-in expires in 42 min · Sign in again'
    );
    expect(later?.className).toContain('text-dark-2');
    expect(later?.querySelector('a')?.getAttribute('href')).toBe(
      '/api/auth/orchestrator/authorize?returnTo=%2Fgeneration%2Fdisputes%2F2'
    );
    expect(show(new Date(Date.now() + 5 * 60_000 + 30_000))?.className).toContain('text-amber-300');
    expect(show(new Date(Date.now() + 10_000))?.textContent).toContain('under a minute');
  });

  it('shows nothing without a sign-in', () => {
    expect(show(null)).toBeNull();
  });
});
