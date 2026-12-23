// Generates sticker-cosmetics/: Node's answer to `cosmetic.getSticker` (getStickerCosmetics,
// src/server/services/cosmetic.service.ts) and the cosmetic cache entries it reads (DESIGN.md §40).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the cache entries, as packages/civitai-redis/src/client.ts
//     writes them), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: getStickerCosmetics' filter and map, parseStickerAnchor and parseStickerContentScale
//     (src/shared/utils/sticker-anchor.ts), and the fetch result's ascending integer-key order.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/sticker-cosmetics.feed-go-golden.test.ts runs the real service over each
// fixture's cache entries and requires the bytes to equal the fixture's.
// internal/server/stickercosmetics_golden_test.go requires feed-go's to equal them too. Every fixture's
// ids are all answered by the cache (an entry or a notFound marker): a miss is handed back by feed-go.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-sticker-cosmetics.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'sticker-cosmetics');
const superjson = (await importDep('superjson')).default;

const KEY = 'packed:caches:cosmetics2';
const CACHED_AT = { $date: '2026-12-23T14:00:00.000Z' };
const TREE_FARM = 'treefarm2026';

// ---- the transcription -------------------------------------------------------------------------------

const clampHalf = (v) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(0.5, Math.max(-0.5, v)) : 0;
function parseStickerAnchor(data) {
  if (!data || typeof data !== 'object') return undefined;
  const anchor = data.anchor;
  if (!anchor || typeof anchor !== 'object') return undefined;
  const parsed = { x: clampHalf(anchor.x), y: clampHalf(anchor.y) };
  return parsed.x || parsed.y ? parsed : undefined;
}
function parseStickerContentScale(data) {
  const ornament =
    !!data && typeof data === 'object' && data.event === TREE_FARM && data.ornament === true;
  if (!ornament) return 1;
  const value = data.contentScale;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.min(2, Math.max(0.5, value));
}
function answer(entries) {
  // The fetch result: an object keyed by id (notFound markers left out), read by Object.values in
  // ascending integer-key order.
  const byId = {};
  for (const e of entries) if (!e.notFound) byId[e.id] = e;
  return Object.values(byId)
    .filter((c) => c.type === 'Sticker')
    .map(({ id, name, data }) => {
      const { slug, url, animated } = data ?? {};
      return {
        id,
        name,
        slug,
        url,
        animated,
        anchor: parseStickerAnchor(data),
        contentScale: parseStickerContentScale(data),
      };
    })
    .filter((s) => !!s.slug && !!s.url);
}

// ---- the fixtures ------------------------------------------------------------------------------------

const cosmetic = (id, type, data, name = `cosmetic ${id}`) => ({
  id,
  name,
  type,
  data,
  source: 'Purchase',
  flags: 0,
  cachedAt: CACHED_AT,
});
const notFound = (id) => ({ id, notFound: true, cachedAt: CACHED_AT });
const art = (slug, extra = {}) => ({ slug, url: `https://images.example/${slug}.png`, ...extra });

const fixtures = [
  ['one-sticker', [11], [cosmetic(11, 'Sticker', art('heart', { animated: true }))]],
  [
    'mixed-types-and-duplicates',
    [30, 12, 11, 12],
    [
      cosmetic(11, 'Sticker', art('heart', { animated: false })),
      cosmetic(12, 'Badge', art('badge')),
      cosmetic(30, 'Sticker', { slug: 'no-url' }),
    ],
  ],
  [
    'anchors',
    [21, 22, 23, 24],
    [
      cosmetic(21, 'Sticker', art('clamped', { anchor: { x: 0.7, y: -0.25 } })),
      cosmetic(22, 'Sticker', art('centred', { anchor: { x: 0, y: 0 } })),
      cosmetic(23, 'Sticker', art('non-number', { anchor: { x: 'left', y: 0.125 } })),
      cosmetic(24, 'Sticker', art('not-an-object', { anchor: 'top' })),
    ],
  ],
  [
    'ornaments',
    [41, 42, 43, 44],
    [
      cosmetic(41, 'Sticker', art('big', { event: TREE_FARM, ornament: true, contentScale: 2.5 })),
      cosmetic(42, 'Sticker', art('mid', { event: TREE_FARM, ornament: true, contentScale: 0.75 })),
      cosmetic(
        43,
        'Sticker',
        art('not-ornament', { event: TREE_FARM, ornament: false, contentScale: 1.5 })
      ),
      cosmetic(
        44,
        'Sticker',
        art('other-event', { event: 'other', ornament: true, contentScale: 1.5 })
      ),
    ],
  ],
  [
    'not-found-and-empty-slug',
    [51, 52, 53],
    [
      notFound(51),
      cosmetic(52, 'Sticker', { slug: '', url: 'https://images.example/x.png' }),
      cosmetic(53, 'Sticker', art('kept')),
    ],
  ],
  ['null-data', [61, 62], [cosmetic(61, 'Sticker', null), cosmetic(62, 'Sticker', art('kept'))]],
  ['none-a-sticker', [71], [cosmetic(71, 'ProfileDecoration', art('frame'))]],
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const [name, ids, entries] of fixtures) {
  const value = answer(entries);
  const redis = {};
  for (const e of entries) redis[`${KEY}:${e.id}`] = { value: e, packed: packMarked(e) };
  const out = {
    name,
    request: { input: JSON.stringify({ json: { ids, authed: true } }) },
    redis,
    expect: {
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify(out, null, 2) + '\n');
}
console.log(`wrote ${fixtures.length} fixtures to ${OUT}`);
