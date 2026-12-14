import { describe, expect, it, vi } from 'vitest';
import type { NextApiRequest } from 'next';

/**
 * The registry's Flipt context carries the request's site as `domain`, so a Flipt segment can stage
 * a flag by site (`generationDataRequiresLogin`: civitai.red first, then civitai.com). The hosts are
 * the documented deployment (docs/multi-host-domain-aliases.md): green is civitai.com, civitai.red
 * is both blue's primary and red, civitaired.com a blue alias.
 */

const { evals } = vi.hoisted(() => {
  process.env.SERVER_DOMAIN_GREEN = 'civitai.com';
  process.env.SERVER_DOMAIN_BLUE = 'civitai.red';
  process.env.SERVER_DOMAIN_BLUE_ALIASES = 'civitaired.com';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
  return {
    evals: [] as { flag: string; entityId: string; context: Record<string, string> }[],
  };
});

vi.mock('~/server/flipt/client', () => ({
  isFliptSync: (flag: string, entityId: string, context: Record<string, string>) => {
    evals.push({ flag, entityId, context });
    return null;
  },
  ensureFliptInitialized: async () => undefined,
  FLIPT_FEATURE_FLAGS: {},
}));

import { buildFliptContext, getFeatureFlagsAsync } from '../feature-flags.service';

const req = (host: string) =>
  ({ headers: { host, 'cf-ipcountry': 'US' } } as unknown as NextApiRequest);

describe('the Flipt context carries the request domain', () => {
  it.each([
    ['civitai.red', 'red'],
    ['civitaired.com', 'red'],
    ['civitai.com', 'green'],
  ])('%s → domain %s', (host, domain) => {
    expect(buildFliptContext(undefined, host).domain).toBe(domain);
  });

  it('an unknown host or no host carries no domain', () => {
    expect(buildFliptContext(undefined, 'example.test')).not.toHaveProperty('domain');
    expect(buildFliptContext(undefined)).not.toHaveProperty('domain');
  });

  it.each([
    ['civitai.red', 'red'],
    ['civitai.com', 'green'],
  ])(
    'a signed-out request on %s evaluates generation-data-requires-login as anonymous with domain %s',
    async (host, domain) => {
      evals.length = 0;
      await getFeatureFlagsAsync({ user: undefined, req: req(host) });

      const ev = evals.find((e) => e.flag === 'generation-data-requires-login');
      expect(ev).toBeDefined();
      expect(ev!.entityId).toBe('anonymous');
      expect(ev!.context).toMatchObject({ isLoggedIn: 'false', domain });
    }
  );
});
