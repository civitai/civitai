import { beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

/**
 * A purge by URL on the takedown path: each URL goes to its host's zone, and a site of ours with
 * no zone configured must neither take down the civitai.com purge nor go unnoticed.
 */

const { cfPurge } = vi.hoisted(() => ({ cfPurge: vi.fn() }));
vi.mock('cloudflare', () => ({
  default: class {
    zones = { purgeCache: cfPurge };
  },
}));

// The served hosts and the zone map are read when the modules load.
process.env.SERVER_DOMAIN_BLUE = 'civitai.com';
process.env.SERVER_DOMAIN_RED = 'civitai.red';
const zones = (CF_ZONE_IDS: string) =>
  envMock.set({ CF_ZONE_ID: 'com-zone', CF_ZONE_IDS, CF_API_TOKEN: 'token' });

const COM = 'https://civitai.com/api/og?type=model&id=1&v=2';
const RED = 'https://civitai.red/api/og?type=model&id=1&v=2';
const IMAGE_HOST = 'https://image.civitai.com/x/y.jpeg';

const load = async (CF_ZONE_IDS: string) => {
  vi.resetModules();
  zones(CF_ZONE_IDS);
  return (await import('~/server/cloudflare/client')).purgeCache;
};
const purged = () =>
  Object.fromEntries(cfPurge.mock.calls.map(([zone, { files }]) => [zone, files as string[]]));

beforeEach(() => {
  vi.clearAllMocks();
  cfPurge.mockResolvedValue({ success: true });
});

describe('purgeCache by URL', () => {
  it("sends each URL to its host's zone", async () => {
    const purgeCache = await load('civitai.red=red-zone');
    await purgeCache({ urls: [COM, RED, IMAGE_HOST] });
    expect(purged()).toEqual({ 'com-zone': [COM, IMAGE_HOST], 'red-zone': [RED] });
  });

  it('with no zone for civitai.red, still purges civitai.com and logs the missing zone', async () => {
    const purgeCache = await load('');
    await purgeCache({ urls: [COM, RED, IMAGE_HOST] });
    expect(purged()).toEqual({ 'com-zone': [COM, IMAGE_HOST] });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cloudflare-purge-no-zone',
        type: 'error',
        payload: expect.objectContaining({ host: 'civitai.red' }),
      }),
      'civitai-prod'
    );
  });
});
