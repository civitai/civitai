// Generates placement-space/: Node's answer to `placement.getSpace` for a sticker space on an image (the
// one input the web client sends: useImagePlacementSpace), and the statements it sends, for the rows each
// fixture's primary and replica hold, with `placement-space-read-cache` off (DESIGN.md §32).
//
// What is real Node code and what is transcribed:
//   - real: the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: the statements (the Kysely reads of packages/civitai-db-queries as Kysely compiles
//     them) and the value the router answers (assertPromotionSurfaceReadable, resolvePlacementSpaceFor,
//     resolvePlacementSpace, getPlacementConfig, placementPriceRange, getCapTierViaKysely,
//     displayedReservedFreeSlots).
//
// Both transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/placement-space.feed-go-golden.test.ts runs the real router procedure over
// each fixture's rows and requires the statements it sends (text, arguments and pool) and the value it
// returns (superjson and devalue bytes) to equal the fixture's. internal/server/placementspace_golden_test.go
// and internal/placementspace/golden_test.go require feed-go's to equal them too.
//
// A space row's `settings` is written with its keys in the order Postgres keeps jsonb keys (shorter
// first, then bytewise), the order both runtimes read them in.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-placement-space.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'placement-space');
const superjson = (await importDep('superjson')).default;

class B {
  args = [];
  arg(v) {
    this.args.push(v);
    return `$${this.args.length}`;
  }
}
const SURFACE = 'sticker';
const TARGET_TYPE = 'image';

// ---- the Kysely statements ----------------------------------------------------------------------

const targetStatement = (id) => ({
  sql: `select "Image"."id", "Image"."userId", "Image"."postId", "Image"."type", "User"."username" from "Image" left join "User" on "User"."id" = "Image"."userId" where "Image"."id" = $1`,
  args: [id],
});
function spacesStatement(levels) {
  const b = new B();
  const s = b.arg(SURFACE);
  const ors = levels
    .map(([type, id]) => `("entityType" = ${b.arg(type)} and "entityId" = ${b.arg(id)})`)
    .join(' or ');
  return {
    sql: `select "entityType", "mode", "price", "freeSlots", "settings" from "PlacementSpace" where "surface" = ${s} and (${ors})`,
    args: b.args,
  };
}
const configStatement = () => ({
  sql: `select "KeyValue"."key", "KeyValue"."value" from "KeyValue" where "KeyValue"."key" = $1`,
  args: ['placement:config'],
});
const scoreStatement = (id) => ({
  sql: `select floor((meta -> 'scores' ->> 'total')::numeric)::int as "score" from "User" where "id" = $1`,
  args: [id],
});
const subscriptionsStatement = (id) => ({
  sql: `select "s"."id", "s"."status", "s"."cancelAtPeriodEnd", "s"."cancelAt", "s"."canceledAt", "s"."currentPeriodStart", "s"."currentPeriodEnd", "s"."createdAt", "s"."endedAt", "s"."metadata", "s"."buzzType", "product"."id" as "productId", "product"."name" as "productName", "product"."description" as "productDescription", "product"."metadata" as "productMetadata", "product"."provider" as "productProvider", "product"."active" as "productActive", "price"."id" as "priceId", "price"."unitAmount" as "priceUnitAmount", "price"."interval" as "priceInterval", "price"."intervalCount" as "priceIntervalCount", "price"."currency" as "priceCurrency", "price"."active" as "priceActive" from "CustomerSubscription" as "s" inner join "Product" as "product" on "product"."id" = "s"."productId" inner join "Price" as "price" on "price"."id" = "s"."priceId" where "s"."userId" = $1 and "s"."status" not in ($2, $3, $4, $5)`,
  args: [id, 'canceled', 'incomplete_expired', 'past_due', 'unpaid'],
});
function reservedStatement(id, waiver) {
  const base = `select count(*) as "count" from "Placement" where "surface" = $1 and "targetType" = $2 and "targetId" = $3 and "free" = $4 and "status" in ($5, $6)`;
  const args = [SURFACE, TARGET_TYPE, id, true, 'pending', 'approved'];
  return waiver
    ? { sql: `${base} and "data"->>$7 = $8`, args: [...args, 'waiver', waiver] }
    : { sql: base, args };
}

// ---- the value (resolvePlacementSpaceFor, getPlacementConfig, placementPriceRange) ---------------

const PRICE_TIERS = [
  { minScore: 0, caps: { free: 100, bronze: 200, silver: 300, gold: 500 } },
  { minScore: 10_000, caps: { free: 250, bronze: 500, silver: 750, gold: 1_000 } },
  { minScore: 25_000, caps: { free: 500, bronze: 1_000, silver: 1_500, gold: 2_500 } },
  { minScore: 100_000, caps: { free: 1_000, bronze: 2_000, silver: 3_000, gold: 5_000 } },
];
const SLOT_TIERS = [
  { minScore: 0, caps: { free: 1, bronze: 2, silver: 3, gold: 4 } },
  { minScore: 10_000, caps: { free: 2, bronze: 3, silver: 4, gold: 6 } },
  { minScore: 25_000, caps: { free: 3, bronze: 4, silver: 6, gold: 8 } },
  { minScore: 100_000, caps: { free: 4, bronze: 6, silver: 8, gold: 10 } },
];
const usable = (tiers, fallback) => (tiers?.some((t) => t.minScore === 0) ? tiers : fallback);
const tierCap = (score, tier, tiers) =>
  [...tiers]
    .sort((a, b) => a.minScore - b.minScore)
    .reduce((best, c) => (Math.max(score, 0) >= c.minScore ? c : best), null)?.caps[tier] ?? 0;
const declineFeeAmount = (amount, rate) => {
  if (rate <= 0 || amount <= 0) return 0;
  const exact = Math.round(amount * rate * 1e4) / 1e4;
  return Math.min(amount, Math.max(1, Math.floor(exact)));
};

/** The fixture's `config` is the parsed row (`valid: false` reads as `{}`, as a refused safeParse does). */
function configFor(spec) {
  const c = spec.config?.valid ? spec.config.value : {};
  const rate = c.declineFeeRates?.[SURFACE];
  const shares = c.approvalShares?.[SURFACE] ?? {};
  const use = (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : 0);
  let seller = use(shares.seller);
  let platform = use(shares.platform);
  if (seller + platform > 0.5) [seller, platform] = [0, 0];
  return {
    rate: Math.min(Math.max(typeof rate === 'number' ? rate : 0.3, 0.05), 0.5),
    priceTiers: usable(c.priceCapTiersBySurface?.[SURFACE] ?? c.priceCapTiers, PRICE_TIERS),
    slotTiers: usable(c.freeSlotTiersBySurface?.[SURFACE] ?? c.freeSlotTiers, SLOT_TIERS),
    seller,
    platform,
  };
}

const ORDER = ['free', 'founder', 'bronze', 'silver', 'gold'];
function capTier(subs) {
  const good = subs.filter(
    (s) =>
      !s.metadata?.renewalEmailSent &&
      !['incomplete', 'incomplete_expired', 'past_due', 'unpaid'].includes(s.status)
  );
  const best = good.reduce(
    (h, c) =>
      !h || ORDER.indexOf(c.productMetadata.tier) > ORDER.indexOf(h.productMetadata.tier) ? c : h,
    null
  );
  const tier = best?.productMetadata.tier;
  return ['bronze', 'silver', 'gold'].includes(tier) ? tier : 'free';
}

function subscriptionRow(s, i) {
  return {
    id: `sub_${i}`,
    status: s.status,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    canceledAt: null,
    currentPeriodStart: '2026-11-01T00:00:00.000Z',
    currentPeriodEnd: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    metadata: s.metadata ?? {},
    buzzType: 'yellow',
    productId: `prod_${i}`,
    productName: 'Membership',
    productDescription: null,
    productMetadata: s.productMetadata,
    productProvider: 'Paddle',
    productActive: true,
    priceId: `price_${i}`,
    priceUnitAmount: 1000,
    priceInterval: 'month',
    priceIntervalCount: 1,
    priceCurrency: 'USD',
    priceActive: true,
  };
}

/** stickerMediaTypes(settings). */
function stickerMediaTypes(settings) {
  const stored = settings?.mediaTypes;
  if (!Array.isArray(stored)) return ['image', 'video'];
  const known = ['image', 'video'].filter((t) => stored.includes(t));
  return known.length > 0 ? known : ['image', 'video'];
}

// ---- the fixtures ---------------------------------------------------------------------------------

const specs = [
  {
    // Every default: no space row, no config row, no score, no subscription. The one default free slot
    // reads the reserved count (none), so no waived counts.
    name: 'defaults',
    viewer: { id: 2001 },
    target: { id: 6100, userId: 710, postId: 8100, type: 'image', username: 'owner710' },
    spaces: [],
    config: null,
    score: null,
    subscriptions: [],
    reserved: { all: 0, team: 0, event: 0 },
  },
  {
    // Every level set: the image's mode and price, the post's free slots, the account's mode left
    // behind. Settings merge account < post < image, a key keeping the place it first took. A gold
    // owner at 30k (cap 2500, 8 slots), a config with a 29% decline fee and a 10% platform share, three
    // reserved free placements of which one is team-waived. Signed out.
    name: 'levels-and-settings',
    viewer: null,
    target: { id: 6200, userId: 720, postId: 8200, type: 'image', username: 'owner720' },
    spaces: [
      {
        entityType: 'image',
        mode: 'auto',
        price: 700,
        freeSlots: null,
        settings: { x: 1, note: 'Ünïcode ✓ "quoted"', scale: { max: 2.5, min: 0.25 } },
      },
      {
        entityType: 'post',
        mode: 'review',
        price: null,
        freeSlots: 3,
        settings: { x: 2, theme: 'light' },
      },
      {
        entityType: 'user',
        mode: 'off',
        price: 50,
        freeSlots: 9,
        settings: { flags: [true, null, 3], theme: 'dark', mediaTypes: ['image', 'video'] },
      },
    ],
    config: {
      valid: true,
      value: { declineFeeRates: { sticker: 0.29 }, approvalShares: { sticker: { platform: 0.1 } } },
    },
    score: 30_000,
    subscriptions: [{ status: 'active', productMetadata: { tier: 'gold', monthlyBuzz: '5000' } }],
    reserved: { all: 3, team: 1, event: 0 },
  },
  {
    // A video whose owner's account takes stickers on images only: the account level reads `off`. No
    // username. The owner's best good-standing subscription is silver (an incomplete gold and a gold
    // whose renewal email was sent are dropped); score 0 caps silver at 300 and 3 slots.
    name: 'video-closed-by-account',
    viewer: { id: 2003 },
    target: { id: 6300, userId: 730, postId: null, type: 'video', username: null },
    spaces: [
      {
        entityType: 'user',
        mode: 'auto',
        price: null,
        freeSlots: null,
        settings: { mediaTypes: ['image'] },
      },
    ],
    config: null,
    score: 0,
    subscriptions: [
      { status: 'incomplete', productMetadata: { tier: 'gold' } },
      { status: 'active', metadata: { renewalEmailSent: true }, productMetadata: { tier: 'gold' } },
      { status: 'active', productMetadata: { tier: 'bronze' } },
      { status: 'trialing', productMetadata: { tier: 'silver' } },
    ],
    reserved: { all: 1, team: 0, event: 1 },
  },
  {
    // No free slots (the post's explicit 0), so no reserved count at all. A config row the schema
    // refuses (an empty table) reads every default. A negative score is the bottom band; a founder
    // prices as free. The price set over the cap is held to it.
    name: 'no-free-slots',
    viewer: { id: 2004 },
    target: { id: 6400, userId: 740, postId: 8400, type: 'image', username: 'owner740' },
    spaces: [
      {
        entityType: 'post',
        mode: 'review',
        price: 450,
        freeSlots: 0,
        settings: null,
      },
      {
        entityType: 'user',
        mode: 'review',
        price: null,
        freeSlots: null,
        settings: { mediaTypes: 'video' },
      },
    ],
    config: { valid: false, value: { priceCapTiers: [] } },
    score: -500,
    subscriptions: [{ status: 'active', productMetadata: { tier: 'founder' } }],
    reserved: null,
  },
];

// The site's tRPC client adds `authed: true` to every signed-in browser's object input
// (authedCacheBypassLink, src/utils/trpc.ts); the schema strips it. `defaults-authed` is defaults
// asked with it, the input the Go transport's signed-in cohort sends: the same statements and answer.
{
  const base = specs.find((s) => s.name === 'defaults');
  specs.push({ ...base, name: 'defaults-authed', authed: true });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const spec of specs) {
  const t = spec.target;
  const id = t.id;
  const statements = [];
  const st = (name, pool, s, rows) => statements.push({ name, pool, ...s, rows });

  st('target', 'primary', targetStatement(id), [t]);
  const levels = [['image', id], ...(t.postId ? [['post', t.postId]] : []), ['user', t.userId]];
  st('spaces', 'primary', spacesStatement(levels), spec.spaces);
  st(
    'config',
    'replica',
    configStatement(),
    spec.config ? [{ key: 'placement:config', value: spec.config.value }] : []
  );
  st(
    'score',
    'replica',
    scoreStatement(t.userId),
    spec.score === null ? [] : [{ score: spec.score }]
  );
  st(
    'subscriptions',
    'primary',
    subscriptionsStatement(t.userId),
    spec.subscriptions.map(subscriptionRow)
  );

  // resolveSpaceWith over image, post, user.
  const row = (type) => spec.spaces.find((r) => r.entityType === type);
  const at = (type) => {
    const r = row(type);
    return r
      ? { mode: r.mode, price: r.price, freeSlots: r.freeSlots, settings: r.settings ?? {} }
      : undefined;
  };
  const mediaType = t.type === 'video' ? 'video' : 'image';
  const account = at('user');
  const mediaClosed = !stickerMediaTypes(account?.settings).includes(mediaType);
  const ordered = [
    at('image'),
    at('post'),
    mediaClosed && account ? { ...account, mode: 'off' } : account,
  ];
  const mode = ordered.find((l) => l?.mode !== undefined)?.mode ?? 'review';
  const setPrice = ordered.find((l) => l?.price != null)?.price ?? 100;
  const setFreeSlots = ordered.find((l) => l?.freeSlots != null)?.freeSlots ?? 1;
  const settings = Object.assign(
    {},
    at('user')?.settings,
    at('post')?.settings,
    at('image')?.settings
  );
  const cfg = configFor(spec);
  const tier = capTier(spec.subscriptions);
  const score = spec.score ?? 0;
  const cap = tierCap(score, tier, cfg.priceTiers);
  const freeSlotCap = tierCap(score, tier, cfg.slotTiers);
  const price = Math.max(Math.min(setPrice, cap), 0);
  const freeSlots = Math.max(Math.min(setFreeSlots, freeSlotCap), 0);
  let reserved = 0;
  if (freeSlots > 0) {
    const r = spec.reserved;
    st('reserved', 'replica', reservedStatement(id), [{ count: r.all }]);
    if (r.all) {
      st('reservedTeam', 'replica', reservedStatement(id, 'team'), [{ count: r.team }]);
      st('reservedEvent', 'replica', reservedStatement(id, 'event'), [{ count: r.event }]);
      reserved = r.all - r.team - r.event;
    }
  }
  const value = {
    ownerId: t.userId,
    mediaType,
    ownerUsername: t.username,
    mode,
    setPrice,
    price,
    cap,
    ownerShare: 1 - cfg.seller - cfg.platform,
    declineFee: declineFeeAmount(price, cfg.rate),
    declineFeeRate: cfg.rate,
    hostDeclineFeePercent: null,
    setFreeSlots,
    freeSlots,
    freeSlotCap,
    freeSlotsRemaining: Math.max(freeSlots - reserved, 0),
    settings,
  };

  const fixture = {
    name: spec.name,
    request: {
      input: JSON.stringify({
        json: {
          surface: SURFACE,
          targetType: TARGET_TYPE,
          targetId: id,
          ...(spec.authed ? { authed: true } : {}),
        },
      }),
      viewerId: spec.viewer?.id ?? null,
    },
    expect: {
      statements,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
console.log(`wrote ${specs.length} fixtures to ${OUT}`);
