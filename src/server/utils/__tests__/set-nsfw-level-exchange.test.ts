import { describe, expect, it } from 'vitest';
import {
  KNIGHTS_CLIENT_ID,
  KNIGHTS_RATING_PATH,
} from '../../../../apps/auth/src/lib/server/oauth/__tests__/fixtures/knights-rating-resource';
import setNsfwLevel, { exchange } from '~/server/api-routes/mod/image/set-nsfw-level';
import { routes } from '~/server/utils/api-routes/mod.generated';

// The real set-nsfw-level endpoint's `exchange` config, against the path and client the hub's tests
// register (the shared fixture) and the path the mod router serves the endpoint at. A typo in either
// would refuse every exchanged token with a 401, and no other test would notice.

describe('set-nsfw-level exchange config', () => {
  it('names the path the hub registers, on the route that serves it, for the Knights client', async () => {
    expect(exchange.path).toBe(KNIGHTS_RATING_PATH);
    expect(exchange.clientId).toBe(KNIGHTS_CLIENT_ID);
    // The mod router serves `routes[key]` at /api/mod/<key>: that key must load this endpoint.
    const key = exchange.path.replace(/^\/api\/mod\//, '');
    expect(Object.keys(routes)).toContain(key);
    expect((await routes[key]()).default).toBe(setNsfwLevel);
  });

  it('lets a token act on the one image it names only', () => {
    const item = { imageId: 1, nsfwLevel: 1 };
    expect(exchange.actsOnlyOn({ items: [item] }, 1)).toBe(true);
    expect(exchange.actsOnlyOn({ items: [item] }, 2)).toBe(false);
    expect(exchange.actsOnlyOn({ items: [item, { ...item, imageId: 2 }] }, 1)).toBe(false);
  });
});
