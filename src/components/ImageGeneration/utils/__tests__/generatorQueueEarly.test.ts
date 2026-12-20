// @vitest-environment happy-dom
import superjson from 'superjson';
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultGeneratorQueueInput } from '~/components/ImageGeneration/utils/generatedImagesQueryInput';
import {
  GENERATION_FILTERS_STORAGE_KEY,
  generatorQueueEarlyUrl,
} from '~/components/ImageGeneration/utils/generatorQueueEarly';
import { getInitialLocalStorageValues } from '~/providers/FiltersProvider';
import { isCanonicalTrpcGetUrl } from '~/server/middleware.trpc';

/**
 * The document script copies two things it cannot import into the document's bundle: the tRPC
 * client's GET encoding, and FiltersProvider's storage key for the generation filters. Each is
 * pinned here against the code that owns it.
 */
describe('/generate early queue request', () => {
  beforeEach(() => localStorage.clear());

  // The edge cache keys on the URL byte for byte and caches only the client's exact form
  // (`isCanonicalTrpcGetUrl`), so the early URL must be that form for the input it carries.
  it("sends the exact URL the server takes as the tRPC client's own", () => {
    const url = generatorQueueEarlyUrl(defaultGeneratorQueueInput());
    const query = new URL(url, 'https://civitai.com').searchParams.get('input');
    const input = superjson.deserialize(JSON.parse(query ?? 'null'));
    expect(input).toMatchObject({ direction: 'forward', authed: true });
    expect(isCanonicalTrpcGetUrl(url, input)).toBe(true);
  });

  // The script reads the filters under this key; FiltersProvider stores them under its own.
  it('reads the generation filters under the key FiltersProvider stores them under', () => {
    localStorage.setItem(GENERATION_FILTERS_STORAGE_KEY, JSON.stringify({ sort: 'Oldest' }));
    expect(getInitialLocalStorageValues({ isRed: false }).generation.sort).toBe('Oldest');
  });
});
