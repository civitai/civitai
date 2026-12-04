// Generates resource-select/: Node's answer to `model.getResourceSelect` (DESIGN.md §23) for a search
// response each fixture holds, and the search request Node sends.
//
// What is real Node code and what is transcribed:
//   - real: the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs).
//   - transcribed: the filter (buildFilter over src/shared/utils/meili-filter.ts, coverageFilter,
//     modelPricingFilterClause), the request getResourceSelectModels / lookupResourceSelectModel send
//     (meiliSortFor, offset, limit), and transformModelHits.
//
// Both transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/resource-select.feed-go-golden.test.ts runs the real service, through
// the real input schema, over each fixture's search response and requires the request it sends and the
// bytes it answers to equal the fixture's. internal/server/resourceselect_golden_test.go holds feed-go
// to the same.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-resource-select.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'resource-select');
const superjson = (await importDep('superjson')).default;

// ---- src/shared/utils/meili-filter.ts ------------------------------------------------------------
const quote = (v) => (typeof v === 'string' ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `${v}`);
const eq = (f, v) => `${f} = ${quote(v)}`;
const ne = (f, v) => `${f} != ${quote(v)}`;
const inArray = (f, vs) => `${f} IN [${vs.map(quote).join(', ')}]`;
const not = (c) => `NOT ${c}`;
const exists = (f) => `${f} EXISTS`;
const combine = (op, cs) => {
  const valid = cs.filter((c) => typeof c === 'string' && c.length > 0);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];
  return `(${valid.join(` ${op} `)})`;
};
const and = (...c) => combine('AND', c);
const or = (...c) => combine('OR', c);

const OFFICIAL_USER_ID = 12042163;
const coverageFilter = ({ canGenerate, coverageNext, member }) => {
  if (canGenerate === undefined) return null;
  if (!coverageNext || member || !canGenerate)
    return eq(coverageNext ? 'canGenerateNext' : 'canGenerate', canGenerate);
  throw new Error('non-member audience: not generated');
};
const pricing = ({ hidePaid }) => (hidePaid ? or(eq('versions.pricing', 3), not(exists('versions.pricing'))) : null);

// buildFilter (resource-select.service.ts) for the tabs these fixtures use (no featured list).
function buildFilter({ input, user, tabIds, excludeIds, coverageNext, member }) {
  const { tab, selectSource, canGenerate, resources, filterTypes, filterBaseModels, filterLoaded, filterTurbo, tagName, hidePaid } = input;
  const skipBaseModel = (tab === 'mine' || tab === 'official') && selectSource === 'modelVersion';
  const typeClauses = resources.map(({ type, baseModels = [] }) => {
    const _type = filterTypes.length > 0 ? filterTypes.find((x) => x === type) : type;
    if (!_type) return null;
    const _baseModels = skipBaseModel
      ? []
      : filterBaseModels.length > 0
      ? filterBaseModels.filter((b) => baseModels.includes(b))
      : baseModels;
    return _baseModels.length ? and(eq('type', _type), inArray('versions.baseModel', _baseModels)) : eq('type', _type);
  });
  return and(
    selectSource === 'auction' || !user?.id ? ne('availability', 'Private') : or(ne('availability', 'Private'), eq('user.id', user.id)),
    coverageFilter({ canGenerate, coverageNext, member }),
    selectSource === 'auction' && not(eq('cannotPromote', true)),
    or(...typeClauses),
    filterTypes.length > 0 && inArray('type', filterTypes),
    filterBaseModels.length > 0 && inArray('versions.baseModel', filterBaseModels),
    filterLoaded && eq('versions.generatorLoaded', true),
    filterTurbo && eq('versions.turbo', true),
    tagName ? eq('tags.name', tagName) : null,
    pricing({ hidePaid }),
    tabIds && inArray('id', tabIds),
    tab === 'mine' && user ? eq('user.id', user.id) : null,
    tab === 'official' ? eq('user.id', OFFICIAL_USER_ID) : null,
    excludeIds && excludeIds.length > 0 ? not(inArray('id', excludeIds)) : null,
    not(eq('tags.name', 'celebrity'))
  );
}

// getResourceSelectSchema's defaults.
const withDefaults = (i) => ({
  sort: 'relevance',
  limit: 20,
  resources: [],
  filterTypes: [],
  filterBaseModels: [],
  filterLoaded: false,
  filterTurbo: false,
  excludedVersionIds: [],
  ...i,
  resources: (i.resources ?? []).map((r) => ({ baseModels: [], ...r })),
});
const meiliSortFor = (sort) =>
  sort === 'popularity' ? ['metrics.thumbsUpCount:desc'] : sort === 'newest' ? ['createdAt:desc'] : undefined;

// ---- transformModelHits (src/shared/search/models-transform.ts) ---------------------------------
// Flags.arrayToInstance: the SUM of the values that are 2^0..2^31 (a repeat counts twice).
const POWERS = [...new Array(32)].map((_, i) => Math.pow(2, i));
const flagify = (levels) => levels.reduce((agg, cur) => agg + (POWERS.includes(cur) ? cur : 0), 0);
const oldTags = (tags) => (!tags ? [] : tags.map((t) => (typeof t === 'number' ? t : t?.id)));
const transform = (items) =>
  items.map((item) => ({
    ...item,
    nsfwLevel: flagify(item.nsfwLevel),
    publishedAt: item.publishedAt ? new Date(item.publishedAt) : item.publishedAt,
    lastVersionAt: item.lastVersionAt ? new Date(item.lastVersionAt) : item.lastVersionAt,
    earlyAccessDeadline: item.earlyAccessDeadline ? new Date(item.earlyAccessDeadline) : item.earlyAccessDeadline,
    tags: item.tags.map((t) => t.id),
    images: item.images?.map((image) => ({ ...image, tags: oldTags(image.tags) })) ?? [],
  }));

// ---- the search documents (synthetic, shaped as models_v9 hits) ---------------------------------
const hit = (id, over = {}) => ({
  id,
  name: `Model ${id} "quoted" \\ name`,
  type: 'Checkpoint',
  nsfw: false,
  nsfwLevel: [1, 2, 4],
  minor: false,
  status: 'Published',
  createdAt: '2024-10-05T15:55:39.302Z',
  lastVersionAt: '2026-04-23T13:02:02.382Z',
  publishedAt: '2024-10-05T16:45:46.236Z',
  locked: false,
  mode: null,
  availability: 'Public',
  metrics: { commentCount: 21, thumbsUpCount: 870.5, downloadCount: 1629525 },
  earlyAccessDeadline: null,
  hasActivePaidAccess: false,
  lastVersionAtUnix: 1776949322382,
  user: { id: 1001, username: 'creator-é', image: null, deletedAt: null },
  version: { id: id * 10, name: 'v1', baseModel: 'SDXL 1.0' },
  versions: [
    { id: id * 10, name: 'v1', baseModel: 'SDXL 1.0', hashData: [{ type: 'AutoV2', hash: 'ABCDEF0123' }], trainedWords: ['a', 'b'], pricing: [0, 3], createdAt: '2024-10-05T15:55:39.302Z' },
  ],
  tags: [{ id: 5, name: 'anime' }, { id: 7, name: 'style' }],
  images: [
    { id: id * 100, url: '00000000-0000-4000-8000-000000000001', nsfwLevel: 1, type: 'image', tags: [1, 2], metadata: { width: 832, height: 1216 } },
    { id: id * 100 + 1, url: '00000000-0000-4000-8000-000000000002', nsfwLevel: 4, type: 'video', tags: [{ id: 9 }, { id: 11 }] },
    { id: id * 100 + 2, url: '00000000-0000-4000-8000-000000000003', nsfwLevel: 2, type: 'image' },
  ],
  hashes: ['abcdef0123'],
  permissions: { allowNoCredit: true, allowCommercialUse: ['Image'] },
  ...over,
});

const specs = [
  {
    // Signed out, the default browse past its first page: the official Checkpoint is kept out of the
    // stream (it was pinned on page 1), the LORA one is not of a requested type. A full page: next 52.
    name: 'signed-out-all-page2',
    input: {
      tab: 'all',
      selectSource: 'generation',
      cursor: 50,
      limit: 2,
      resources: [{ type: 'Checkpoint', baseModels: ['SDXL 1.0', 'Pony'] }],
      canGenerate: true,
    },
    viewerId: null,
    official: [{ id: 10, type: 'Checkpoint' }, { id: 20, type: 'LORA' }],
    hits: [hit(101), hit(102, { earlyAccessDeadline: '2026-12-31T00:00:00.000Z', images: null, '42': 'an index key' })],
  },
  {
    // Signed in, own models, a query, newest first, paid hidden, a type filter: one hit, no next page. A
    // hit without dates gets them as undefined.
    name: 'signed-in-mine-query',
    input: {
      tab: 'mine',
      selectSource: 'addResource',
      query: 'anime "girl"',
      sort: 'newest',
      resources: [{ type: 'LORA' }, { type: 'Checkpoint', baseModels: ['Pony'] }],
      filterTypes: ['LORA'],
      hidePaid: true,
      tagName: 'style',
    },
    viewerId: 1001,
    official: [],
    hits: (() => {
      const h = hit(201, { type: 'LORA' });
      delete h.publishedAt;
      delete h.lastVersionAt;
      return [h];
    })(),
  },
  {
    // Signed in, the official tab from a model-version picker (base models skipped), popularity, loaded
    // and turbo filters, a base-model filter.
    name: 'signed-in-official-model-version',
    input: {
      tab: 'official',
      selectSource: 'modelVersion',
      sort: 'popularity',
      limit: 5,
      resources: [{ type: 'Checkpoint', baseModels: ['SDXL 1.0'] }, { type: 'VAE', baseModels: ['SDXL 1.0'] }],
      filterBaseModels: ['SDXL 1.0'],
      filterLoaded: true,
      filterTurbo: true,
      canGenerate: false,
    },
    viewerId: 1002,
    official: [],
    hits: [hit(301), hit(302, { type: 'VAE', nsfwLevel: [1, 3, 64, 1, 4294967296] })],
  },
  {
    // A pasted version link from the auction picker: one hit, no next page, the filters dropped.
    name: 'signed-in-lookup-auction',
    input: {
      tab: 'liked',
      selectSource: 'auction',
      resources: [{ type: 'LORA', baseModels: ['Pony'] }],
      filterTypes: ['LORA'],
      hidePaid: true,
      tagName: 'x',
      lookup: { modelVersionId: 4010 },
    },
    viewerId: 1003,
    official: [],
    hits: [hit(401)],
  },
  {
    // Signed in, the liked tab on the generator with a query: the bookmarked models (as
    // getUserBookmarkedModels returns them) restrict the search.
    name: 'signed-in-liked-query',
    input: { tab: 'liked', selectSource: 'generation', query: 'cat', limit: 50, resources: [{ type: 'LORA' }], canGenerate: true },
    viewerId: 1004,
    official: [],
    bookmarks: { collectionId: 77, modelIds: [501, 7, 502] },
    hits: [hit(501, { type: 'LORA' })],
  },
  {
    // Signed in, the recent tab on the generator: the history ids the client sends.
    name: 'signed-in-recent-generation',
    input: { tab: 'recent', selectSource: 'generation', limit: 50, resources: [{ type: 'Checkpoint', baseModels: ['Pony'] }], restrictToIds: [601, 602] },
    viewerId: 1005,
    official: [{ id: 10, type: 'Checkpoint' }],
    hits: [hit(601)],
  },
  {
    // Nothing found.
    name: 'signed-out-all-empty',
    input: { tab: 'all', selectSource: 'generation', query: 'nothing', resources: [{ type: 'Checkpoint' }] },
    viewerId: null,
    official: [{ id: 10, type: 'Checkpoint' }],
    hits: [],
  },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const spec of specs) {
  const input = withDefaults(spec.input);
  const user = spec.viewerId ? { id: spec.viewerId } : undefined;
  const audience = { coverageNext: true, member: true };
  let request;
  if (input.lookup) {
    const filter = and(
      buildFilter({
        input: { ...input, tab: 'all', tagName: undefined, resources: [], filterTypes: [], filterBaseModels: [], filterLoaded: false, filterTurbo: false, hidePaid: false },
        user,
        tabIds: null,
        ...audience,
      }),
      !!input.lookup.modelId && eq('id', input.lookup.modelId),
      !!input.lookup.modelVersionId && eq('versions.id', input.lookup.modelVersionId)
    );
    request = { q: '', filter: filter ?? undefined, limit: 1 };
  } else {
    const query = input.query ?? '';
    const pin = input.tab === 'all' && !query && input.filterTypes.length === 0 && input.filterBaseModels.length === 0 && !input.filterLoaded && !input.filterTurbo && !input.tagName;
    const exclude = pin ? spec.official.filter((m) => input.resources.some((r) => r.type === m.type)).map((m) => m.id) : [];
    if (pin && !input.cursor && exclude.length) throw new Error(`${spec.name}: the pinned first page is handed back, not generated`);
    const offset = input.cursor ?? 0;
    // resolveTabIds for the tabs these fixtures use.
    const tabIds = input.tab === 'liked' ? (user ? spec.bookmarks.modelIds : []) : input.tab === 'recent' ? (user ? input.restrictToIds ?? [] : []) : null;
    const filter = buildFilter({ input, user, tabIds, excludeIds: exclude, ...audience });
    request = { q: query, filter: filter ?? undefined, sort: meiliSortFor(input.sort), offset, limit: input.limit };
  }
  const meiliResponse = JSON.stringify({ hits: spec.hits, query: request.q, processingTimeMs: 3, limit: request.limit, offset: request.offset ?? 0, estimatedTotalHits: 1000 });
  const items = transform(JSON.parse(meiliResponse).hits);
  const nextCursor = !input.lookup && JSON.parse(meiliResponse).hits.length === input.limit ? (input.cursor ?? 0) + input.limit : undefined;
  const value = { items, nextCursor, coverageNext: true, member: true };
  const fixture = {
    name: spec.name,
    request: { input: JSON.stringify({ json: spec.input }), viewerId: spec.viewerId },
    official: spec.official,
    bookmarks: spec.bookmarks ?? null,
    expect: {
      // As JSON.stringify writes it: an undefined member is dropped.
      search: JSON.parse(JSON.stringify(request)),
      meiliResponse,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
console.log(`wrote ${specs.length} fixtures to ${OUT}`);
