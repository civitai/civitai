// Generates entity-collaborators/ and auctions/: Node's answers to two signed-in public reads
// (DESIGN.md §43), `entityCollaborator.get` (getEntityCollaborators,
// src/server/services/entity-collaborator.service.ts) and `auction.getAll` (getAllAuctions,
// src/server/services/auction.service.ts, over one fetchThroughCache entry).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the fetchThroughCache entry, as
//     packages/civitai-redis/src/client.ts writes it), the repo's `superjson` and `devalue` (the two
//     response formats);
//   - transcribed: listPostCollaborators' compiled statement (packages/civitai-db-queries/src/
//     hot-reads-5.db.ts), getEntityCollaborators' `[]` for a type other than `Post`, for no row and for a
//     post with no collaborator row; fetchThroughCache's freshness rule (`Date.now() - ttl * 1000 >
//     cachedAt` is stale, ttl 30 s) and its answer, the entry's `data`.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/signed-in-reads.feed-go-golden.test.ts runs the real routers (their whole
// middleware chain) over each fixture's rows or cache entry and requires the statements they send and the
// bytes they answer to equal the fixture's, and that a fixture marked `handBack` takes the path feed-go
// hands back. internal/server/signedinreads_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-signed-in-reads.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const superjson = (await importDep('superjson')).default;

const write = (dir, fixtures) => {
  const out = join(HERE, dir);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of fixtures) {
    const { answer, ...rest } = f;
    const body = f.handBack
      ? rest
      : {
          ...rest,
          expect: {
            superjsonBody: JSON.stringify({ result: { data: superjson.serialize(answer) } }),
            devalueBody: devalueBody(answer),
          },
        };
    writeFileSync(join(out, `${f.name}.json`), JSON.stringify(body, null, 2) + '\n');
  }
  console.log(`wrote ${fixtures.length} fixtures to ${out}`);
};

// ---- entityCollaborator.get ---------------------------------------------------------------------------
// listPostCollaborators(db, postId) as Kysely compiles it: the join's 'Post' literal, then the post id.
const COLLAB_SQL =
  'select "Post"."userId" as "postUserId", "EntityCollaborator"."userId" as "collaboratorUserId", ' +
  '"EntityCollaborator"."entityId", "EntityCollaborator"."entityType", "EntityCollaborator"."status" ' +
  'from "Post" left join "EntityCollaborator" on "EntityCollaborator"."entityId" = "Post"."id" and ' +
  '"EntityCollaborator"."entityType" = $1 where "Post"."id" = $2';
const statement = (postId, rows) => ({ sql: COLLAB_SQL, args: ['Post', postId], rows });
const noCollaborator = (postUserId) => ({
  postUserId,
  collaboratorUserId: null,
  entityId: null,
  entityType: null,
  status: null,
});
const collaborator = (postUserId, userId, status) => ({
  postUserId,
  collaboratorUserId: userId,
  entityId: 0, // set below
  entityType: 'Post',
  status,
});

const collaborators = [];
for (const [name, input, rows, handBack] of [
  // A post with no collaborator: one row, the owner's, the join's columns null.
  ['post-without-collaborators', { entityId: 501, entityType: 'Post' }, [noCollaborator(7001)]],
  // No such post: no row.
  ['post-missing', { entityId: 502, entityType: 'Post' }, []],
  // The viewer's own post, with none: the same `[]`.
  ['own-post-without-collaborators', { entityId: 503, entityType: 'Post' }, [noCollaborator(7001)]],
  // The int4 bounds bind as they are.
  ['post-int4-max', { entityId: 2147483647, entityType: 'Post' }, []],
  // Every other entity type is `[]` with no read.
  ['image', { entityId: 504, entityType: 'Image' }, null],
  ['model', { entityId: 505, entityType: 'Model' }, null],
  ['article-zero-id', { entityId: 0, entityType: 'Article' }, null],
  ['storyline-negative-id', { entityId: -3, entityType: 'Storyline' }, null],
  // A post with collaborators: Node reads their users and filters them per viewer (feed-go hands it
  // back).
  [
    'post-with-collaborators',
    { entityId: 506, entityType: 'Post' },
    [collaborator(7002, 7003, 'Approved'), collaborator(7002, 7004, 'Pending')],
    'entity-collaborators-present',
  ],
]) {
  for (const r of rows ?? []) if (r.entityId === 0) r.entityId = input.entityId;
  collaborators.push({
    name,
    procedure: 'entityCollaborator.get',
    userId: 7001,
    input,
    statements: rows ? [statement(input.entityId, rows)] : [],
    ...(handBack ? { handBack } : { answer: [] }),
  });
}
write('entity-collaborators', collaborators);

// ---- auction.getAll -----------------------------------------------------------------------------------
const KEY = 'packed:caches:active-auctions';
const TTL_MS = 30_000;
const NOW = '2026-12-25T12:00:00.000Z';
const nowMs = Date.parse(NOW);
const auction = (id, base, lowestBidRequired) => ({ id, auctionBase: base, lowestBidRequired });
const base = (id, type, ecosystem, name, slug, description) => ({
  id,
  type,
  ecosystem,
  name,
  slug,
  description,
});
const twoAuctions = [
  auction(
    301,
    base(
      11,
      'Model',
      'SDXL',
      'Featured SDXL Models',
      'featured-sdxl',
      'Top spots on the SDXL page'
    ),
    5001
  ),
  // The misc auction sorts last (getAllAuctionsUncached); a null ecosystem and description.
  auction(302, base(12, 'Image', null, 'Featured Images', 'featured-images', null), 250),
];

const auctionsFx = [];
for (const [name, entry, handBack] of [
  ['fresh', { data: twoAuctions, cachedAt: nowMs - 10_000 }],
  ['fresh-empty', { data: [], cachedAt: nowMs - 1 }],
  // `Date.now() - ttl * 1000 > cachedAt` is false at exactly the ttl: still fresh.
  ['at-ttl', { data: twoAuctions.slice(0, 1), cachedAt: nowMs - TTL_MS }],
  // Values the writers escape: quotes, a backslash, non-ASCII and an emoji in the strings.
  [
    'escaped-strings',
    {
      data: [
        auction(
          303,
          base(
            13,
            'Collection',
            'Flux.1 "D"',
            'Café \\ naïve',
            'cafe-naive',
            'Line one\nline two — ✨ <b>bold</b>'
          ),
          1
        ),
      ],
      cachedAt: nowMs - 29_999,
    },
  ],
  // A cached null is a legitimate value: answered as it is.
  ['null-data', { data: null, cachedAt: nowMs - 5_000 }],
  // Past the ttl: Node refreshes it under the lock (feed-go hands it back).
  ['stale', { data: twoAuctions, cachedAt: nowMs - TTL_MS - 1 }, 'auctions-stale'],
  // No entry at all: Node reads the primary and fills it (feed-go hands it back).
  ['missing', null, 'auctions-miss'],
  // An entry fetchThroughCache treats as a miss: no `cachedAt` number.
  ['no-cached-at', { data: twoAuctions }, 'auctions-miss'],
]) {
  const redis = entry ? { [KEY]: { value: entry, packed: packMarked(entry) } } : {};
  auctionsFx.push({
    name,
    procedure: 'auction.getAll',
    now: NOW,
    redis,
    ...(handBack ? { handBack } : { answer: entry.data }),
  });
}
write('auctions', auctionsFx);
