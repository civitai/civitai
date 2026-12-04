import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import {
  ARTICLES_SEARCH_INDEX,
  BOUNTIES_SEARCH_INDEX,
  COLLECTIONS_SEARCH_INDEX,
  COMICS_SEARCH_INDEX,
  MODELS_SEARCH_INDEX,
  SONGS_SEARCH_INDEX,
} from '~/server/common/constants';
import {
  BROWSER_SEARCH_INDEXES,
  SEARCH_TOKEN_TTL_MS,
  buildSearchRules,
  mintSearchToken,
} from '~/server/meilisearch/search-token';
import { filterableAttributesByIndex } from '~/server/search-index/filterable-attributes';
import { indexBrowsingLevelClause } from '~/components/Search/search-filters';
import {
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

const PARENT_UID = '6062abda-a5aa-4414-ac91-ecd7944c0f8d';

const decodePayload = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8'));

afterEach(() => resetEnv());

describe('buildSearchRules', () => {
  const anonModels = '(poi != true) AND (availability != Private)';
  // The privacy rules, less the content-level clause the next describe covers.
  const privacy = (rule: { filter?: unknown } | undefined) =>
    String(rule?.filter).replace(/^\((.*)\) AND \(nsfwLevel=[^()]*\)$/, '$1');
  const viewers = [undefined, { id: 42 }, { id: 7, isModerator: true }];

  it.each([
    ['anonymous', undefined],
    ['null viewer', null],
    ['a viewer with no id', {}],
    ['a non-integer id', { id: 1.5 }],
    ['a zero id', { id: 0 }],
  ])('%s gets the filters with no owner carve-out', (_label, viewer) => {
    expect(privacy(buildSearchRules(viewer)[MODELS_SEARCH_INDEX])).toBe(anonModels);
  });

  it('a signed-in user also sees their own models, keyed on user.id', () => {
    const rules = buildSearchRules({ id: 42, isModerator: false }, []);
    expect(privacy(rules[MODELS_SEARCH_INDEX])).toBe(
      '(poi != true OR user.id = 42) AND (availability != Private OR user.id = 42)'
    );
  });

  it('moderators on an uncapped site get no filters on any index', () => {
    const rules = buildSearchRules({ id: 7, isModerator: true, browsingLevelCap: null });
    expect(Object.values(rules)).toEqual(BROWSER_SEARCH_INDEXES.map(() => ({})));
  });

  it('grants exactly the browser indexes, never a wildcard', () => {
    for (const viewer of viewers) {
      expect(Object.keys(buildSearchRules(viewer)).sort()).toEqual(
        [...BROWSER_SEARCH_INDEXES].sort()
      );
    }
  });

  // A key in the token's rules is a grant, so a retired index must have no key at all: a query
  // on it is refused (403) instead of reaching an index that no longer carries the attributes
  // its filter names. None of today's retired indexes is a browser index, so retire live ones.
  it('never grants a retired index', () => {
    const retired = [MODELS_SEARCH_INDEX, ARTICLES_SEARCH_INDEX];
    for (const viewer of viewers) {
      expect(Object.keys(buildSearchRules(viewer, retired)).sort()).toEqual(
        BROWSER_SEARCH_INDEXES.filter((index) => !retired.includes(index)).sort()
      );
    }
  });

  it('every filter names only attributes its index declares filterable', () => {
    const filterable: Record<string, readonly string[]> = filterableAttributesByIndex;
    const checked: string[] = [];
    for (const viewer of [undefined, { id: 42 }]) {
      for (const [index, rule] of Object.entries(buildSearchRules(viewer, []))) {
        const filter = typeof rule.filter === 'string' ? rule.filter : '';
        for (const [, attribute] of filter.matchAll(/([\w.]+)\s*(?:!=|>=|<=|=|<|>|IS |NOT IN)/g)) {
          expect(filterable[index], `${index}: ${attribute}`).toContain(attribute);
          checked.push(`${index}:${attribute}`);
        }
      }
    }
    // Without this, a filter shape the pattern stopped matching would pass with nothing checked.
    expect(new Set(checked)).toEqual(
      new Set([
        `${MODELS_SEARCH_INDEX}:poi`,
        `${MODELS_SEARCH_INDEX}:availability`,
        `${MODELS_SEARCH_INDEX}:user.id`,
        ...LEVELLED_INDEXES.map((index) => `${index}:nsfwLevel`),
      ])
    );
  });
});

// The levelled indexes a token grants (collections are searched through /api/search only).
const LEVELLED_INDEXES = [
  MODELS_SEARCH_INDEX,
  ARTICLES_SEARCH_INDEX,
  BOUNTIES_SEARCH_INDEX,
  COMICS_SEARCH_INDEX,
];

describe('buildSearchRules: the site content level', () => {
  // Each levelled index gets its privacy rules (as on an uncapped site) ANDed with the clause the
  // site-search proxy applies; the opt-in real-Meilisearch test shows Meilisearch enforcing it.
  type Viewer = Parameters<typeof buildSearchRules>[0];
  const expectedRules = (viewer: Viewer, cap: number) => {
    const uncapped = buildSearchRules(
      viewer ? { ...viewer, browsingLevelCap: null } : { browsingLevelCap: null },
      []
    );
    return Object.fromEntries(
      Object.entries(uncapped).map(([index, rule]) => {
        const clause = LEVELLED_INDEXES.includes(index)
          ? indexBrowsingLevelClause(index, cap)
          : null;
        if (!clause) return [index, rule];
        return [index, { filter: rule.filter ? `(${rule.filter}) AND (${clause})` : clause }];
      })
    );
  };

  it('a capped site holds every levelled index to its cap, moderators included', () => {
    for (const isModerator of [false, true]) {
      const viewer = { id: 42, isModerator, browsingLevelCap: publicBrowsingLevelsFlag };
      expect(buildSearchRules(viewer, [])).toEqual(expectedRules(viewer, publicBrowsingLevelsFlag));
    }
  });

  it.each([
    [
      'a signed-in viewer, capped to PG',
      { id: 42, browsingLevelCap: publicBrowsingLevelsFlag },
      '((poi != true OR user.id = 42) AND (availability != Private OR user.id = 42)) AND (nsfwLevel=1)',
      'nsfwLevel IS NOT EMPTY AND nsfwLevel NOT IN [2, 4, 8, 16, 32]',
    ],
    [
      'a moderator, capped to PG',
      { id: 7, isModerator: true, browsingLevelCap: publicBrowsingLevelsFlag },
      'nsfwLevel=1',
      'nsfwLevel IS NOT EMPTY AND nsfwLevel NOT IN [2, 4, 8, 16, 32]',
    ],
    [
      'a moderator with no cap (fails closed to SFW)',
      { id: 7, isModerator: true },
      'nsfwLevel=1 OR nsfwLevel=2',
      'nsfwLevel IS NOT EMPTY AND nsfwLevel NOT IN [4, 8, 16, 32]',
    ],
  ])('pins the filters for %s', (_label, viewer, models, comics) => {
    const rules = buildSearchRules(viewer, []);
    expect(rules[MODELS_SEARCH_INDEX]).toEqual({ filter: models });
    expect(rules[COMICS_SEARCH_INDEX]).toEqual({ filter: comics });
  });

  it('pins the clause for a levelled index and none for an index with no level', () => {
    const rules = buildSearchRules({ browsingLevelCap: publicBrowsingLevelsFlag }, []);
    expect(rules[ARTICLES_SEARCH_INDEX]).toEqual({ filter: 'nsfwLevel=1' });
    for (const index of BROWSER_SEARCH_INDEXES.filter((i) => !LEVELLED_INDEXES.includes(i)))
      expect(rules[index], index).toEqual({});
  });

  it('a missing or unusable cap fails closed to the SFW cap', () => {
    const viewers = [
      null,
      undefined,
      { id: 42 },
      ...[0, -1, 1.5, NaN, '31'].map((browsingLevelCap) => ({
        id: 42,
        browsingLevelCap: browsingLevelCap as number,
      })),
    ];
    for (const viewer of viewers)
      expect(buildSearchRules(viewer, []), JSON.stringify(viewer)).toEqual(
        expectedRules(viewer, sfwBrowsingLevelsFlag)
      );
  });

  it('an uncapped site adds no level clause', () => {
    const rules = buildSearchRules({ id: 42, browsingLevelCap: null }, []);
    expect(JSON.stringify(rules)).not.toContain('nsfwLevel');
  });
});

describe('mintSearchToken', () => {
  it('returns null while no signing key is configured', async () => {
    setEnv({ SEARCH_TOKEN_API_KEY: undefined, SEARCH_TOKEN_API_KEY_UID: undefined });
    expect(await mintSearchToken({ id: 42 })).toBeNull();

    setEnv({ SEARCH_TOKEN_API_KEY: 'parent-key', SEARCH_TOKEN_API_KEY_UID: undefined });
    expect(await mintSearchToken({ id: 42 })).toBeNull();
  });

  it('signs the viewer rules with the configured key uid and a one-hour expiry', async () => {
    setEnv({
      SEARCH_TOKEN_API_KEY: 'parent-key',
      SEARCH_TOKEN_API_KEY_UID: PARENT_UID,
      NEXT_PUBLIC_SEARCH_HOST: 'http://localhost:7700',
    });
    // Signing refuses an expiry in the past, so the clock has to be the real one.
    const now = Date.now();
    const minted = await mintSearchToken({ id: 42 }, now);

    expect(minted?.expiresAt).toBe(now + SEARCH_TOKEN_TTL_MS);
    const payload = decodePayload(minted!.token);
    expect(payload.apiKeyUid).toBe(PARENT_UID);
    expect(payload.exp).toBe(Math.floor((now + SEARCH_TOKEN_TTL_MS) / 1000));
    expect(payload.searchRules).toEqual(buildSearchRules({ id: 42 }));
  });
});

describe('mintSearchToken while the search keys are rotated', () => {
  // Every probe request the stub saw, asserted here rather than inside the stub: the code under
  // test catches errors thrown by fetch, which would swallow an assertion made in the stub.
  let requests: { url: string; body: unknown }[] = [];
  afterEach(() => {
    for (const r of requests) {
      expect(r.url).toBe(`${HOST}/indexes/${BROWSER_SEARCH_INDEXES[0]}/search`);
      expect(r.body).toEqual({ limit: 0 });
    }
    requests = [];
  });

  const HOST = 'http://search.test';
  const signedWith = (token: string, key: string) => {
    const [header, payload, signature] = token.split('.');
    return (
      createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url') === signature
    );
  };

  /**
   * The backend: accepts `accepted` keys (read at each call), refuses any other as unknown, and
   * answers only once `gate` settles. Records each key probed.
   */
  function stubBackend(accepted: string[], gate?: Promise<void>) {
    const probed: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      probed.push(key);
      requests.push({ url, body: JSON.parse(String(init?.body)) });
      await gate;
      return accepted.includes(key)
        ? Response.json({ hits: [], estimatedTotalHits: 0 })
        : Response.json(
            { message: 'The provided API key is invalid.', code: 'invalid_api_key' },
            { status: 403 }
          );
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, probed };
  }

  const keysEnv = (current: string, next?: string) =>
    setEnv({
      SEARCH_TOKEN_API_KEY: current,
      SEARCH_TOKEN_API_KEY_NEXT: next,
      SEARCH_TOKEN_API_KEY_UID: PARENT_UID,
      NEXT_PUBLIC_SEARCH_HOST: HOST,
      SEARCH_INTERNAL_HOST: undefined,
    });

  afterEach(() => vi.unstubAllGlobals());

  it('signs with the next key once the probe finds the current one refused', async () => {
    keysEnv('mint-old-1', 'mint-new-1');
    const { probed } = stubBackend(['mint-new-1']);

    const minted = await mintSearchToken({ id: 42 });
    expect(probed).toEqual(['mint-old-1', 'mint-new-1']);
    expect(signedWith(minted!.token, 'mint-new-1')).toBe(true);

    // The switch holds, and the next mint inside the interval sends no probe.
    const again = await mintSearchToken({ id: 42 });
    expect(signedWith(again!.token, 'mint-new-1')).toBe(true);
    expect(probed).toHaveLength(2);
  });

  it('keeps the current key while the backend accepts it', async () => {
    keysEnv('mint-old-2', 'mint-new-2');
    const { probed } = stubBackend(['mint-old-2', 'mint-new-2']);
    const minted = await mintSearchToken({ id: 42 });
    expect(probed).toEqual(['mint-old-2']);
    expect(signedWith(minted!.token, 'mint-old-2')).toBe(true);
  });

  it('keeps the current key when the backend refuses both', async () => {
    keysEnv('mint-old-3', 'mint-new-3');
    const { probed } = stubBackend([]);
    const minted = await mintSearchToken({ id: 42 });
    expect(probed).toEqual(['mint-old-3', 'mint-new-3']);
    expect(signedWith(minted!.token, 'mint-old-3')).toBe(true);
  });

  it('without a next key, signs with the one key and probes nothing', async () => {
    keysEnv('mint-only-4');
    const { fetchMock } = stubBackend([]);
    const minted = await mintSearchToken({ id: 42 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(signedWith(minted!.token, 'mint-only-4')).toBe(true);
  });

  it('mints that arrive during a check wait for it and share its one probe', async () => {
    keysEnv('mint-old-5', 'mint-new-5');
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { probed } = stubBackend(['mint-new-5'], gate);

    const first = mintSearchToken({ id: 42 });
    const second = mintSearchToken({ id: 7 });
    await vi.waitFor(() => expect(probed).toEqual(['mint-old-5']));
    open();
    const minted = await Promise.all([first, second]);

    expect(probed).toEqual(['mint-old-5', 'mint-new-5']);
    for (const m of minted) expect(signedWith(m!.token, 'mint-new-5')).toBe(true);
  });

  describe('after a flip, within the check interval', () => {
    afterEach(() => vi.useRealTimers());

    it('re-checks after 5 s, and after 1 s when the browser asks for a re-check', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      keysEnv('mint-old-6', 'mint-new-6');
      const accepted = ['mint-old-6', 'mint-new-6'];
      const { probed } = stubBackend(accepted);

      await mintSearchToken({ id: 42 });
      expect(probed).toEqual(['mint-old-6']);

      // The master is rotated: only the next key works now.
      accepted.splice(0, 1);
      vi.setSystemTime(start + 999);
      const early = await mintSearchToken({ id: 42 }, Date.now(), { recheck: true });
      expect(probed).toHaveLength(1);
      expect(signedWith(early!.token, 'mint-old-6')).toBe(true);

      vi.setSystemTime(start + 1_000);
      const rechecked = await mintSearchToken({ id: 42 }, Date.now(), { recheck: true });
      expect(probed).toEqual(['mint-old-6', 'mint-old-6', 'mint-new-6']);
      expect(signedWith(rechecked!.token, 'mint-new-6')).toBe(true);
    });

    it('re-checks on its own after 5 s', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      keysEnv('mint-old-7', 'mint-new-7');
      const accepted = ['mint-old-7', 'mint-new-7'];
      const { probed } = stubBackend(accepted);
      await mintSearchToken({ id: 42 });

      accepted.splice(0, 1);
      vi.setSystemTime(start + 4_999);
      expect(signedWith((await mintSearchToken({ id: 42 }))!.token, 'mint-old-7')).toBe(true);
      vi.setSystemTime(start + 5_000);
      expect(signedWith((await mintSearchToken({ id: 42 }))!.token, 'mint-new-7')).toBe(true);
      expect(probed).toEqual(['mint-old-7', 'mint-old-7', 'mint-new-7']);
    });
  });
});

describe('collections: searched through /api/search only', () => {
  it('no token grants the collections index, whoever the viewer', () => {
    expect(BROWSER_SEARCH_INDEXES).not.toContain(COLLECTIONS_SEARCH_INDEX);
    for (const viewer of [
      null,
      { id: 7, browsingLevelCap: null },
      { id: 7, browsingLevelCap: null, isModerator: true },
      { id: 7 },
    ])
      expect(Object.keys(buildSearchRules(viewer, []))).not.toContain(COLLECTIONS_SEARCH_INDEX);
  });
});

// A pin, not a red-first test: songs reach the browser only through image.searchSongsAsYouType, so
// a songs request the bar's adapter misses fails closed on the token path.
describe('the songs index', () => {
  it('is granted to no browser token', () => {
    expect(BROWSER_SEARCH_INDEXES).not.toContain(SONGS_SEARCH_INDEX);
    const rules = buildSearchRules({ id: 7, isModerator: true, browsingLevelCap: null }, []);
    expect(Object.keys(rules)).not.toContain(SONGS_SEARCH_INDEX);
    // Control: the same rules do grant the site's searchable indexes.
    expect(Object.keys(rules)).toContain(MODELS_SEARCH_INDEX);
  });
});
