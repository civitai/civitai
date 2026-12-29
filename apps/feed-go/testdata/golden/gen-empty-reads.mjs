// Generates followed-announcements/ and contest-details/: Node's empty answers to two signed-in reads
// (DESIGN.md §44), `announcement.getFollowedAnnouncements` (getFollowedAnnouncements,
// src/server/services/creator-announcement.service.ts) and `image.getContestCollectionDetails`
// (getImageContestCollectionDetailsHandler, src/server/controllers/image.controller.ts). feed-go answers
// each only when the answer is empty, and hands back every other request.
//
// What is real Node code and what is transcribed:
//   - real: the repo's `superjson` and `devalue` (the two response formats);
//   - transcribed: getFollowedAnnouncements' empty answer `{ items: [], nextCursor: undefined }` and the
//     handler's `{ collectionItems: [], post: null }`; contestCollectionItemsStatement's text for one
//     id (src/server/services/contest-collection-items.cache.ts); getRequestDomainColor's host walk;
//     and feed-go's own followed-announcements statement (followedannouncements.SQL), which Node never
//     sends: its fixture rows are what the replica answers feed-go, not Node.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/empty-reads.feed-go-golden.test.ts runs the real routers over each
// fixture (Node's own reads answered as the fixture's state has them) and requires the bytes they answer
// to equal the fixture's, the contest statement Node sends to be the fixture's (exact text and
// arguments), the feed query's `where` to be the one feed-go's statement was written against, and a
// fixture marked `handBack` to take the path feed-go hands back. internal/server/emptyreads_golden_test.go
// requires feed-go's statements and bytes to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-empty-reads.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';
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

const VIEWER = 7001;

// ---- announcement.getFollowedAnnouncements --------------------------------------------------------------
// applyRequestDomainColor stamps getRequestDomainColor(req) over the input's `domain` (lower-case the
// host, then the first of green, blue, red whose primary or an alias equals it); no color is no domain
// condition. SERVER_DOMAINS is viewer-chrome's (production's shape: red's primary is also blue's).
const SERVER_DOMAINS = {
  green: { primary: 'green.example', aliases: ['www.green.example'] },
  blue: { primary: 'civitai-red.example', aliases: ['blue-alias.example'] },
  red: { primary: 'civitai-red.example', aliases: ['red-alias.example'] },
};
function requestDomainColor(host) {
  const h = host.toLowerCase();
  for (const color of ['green', 'blue', 'red']) {
    const cfg = SERVER_DOMAINS[color];
    if (cfg.primary === h || cfg.aliases.includes(h)) return color;
  }
  return '';
}
// followedannouncements.SQL / DomainSQL: feed-go's statement, not Node's.
const FOLLOWED_SQL =
  'select exists (select 1 from "Announcement" inner join "UserEngagement" on "UserEngagement"."targetUserId" = "Announcement"."userId" where "UserEngagement"."userId" = $1 and "UserEngagement"."type" = \'Follow\' and "Announcement"."profileOnly" = false and "Announcement"."disabled" = false and ("Announcement"."startsAt" <= $2 or "Announcement"."startsAt" is null) and ("Announcement"."endsAt" >= $2 or "Announcement"."endsAt" is null)';
const DOMAIN_CLAUSE = ' and "Announcement"."domain"::text[] && $3::text[]';
const NOW = '2026-12-26T15:00:00.000Z';

const followed = [];
for (const [name, host, input, present] of [
  ['none-green', 'www.green.example', { limit: 20 }],
  ['none-red', 'red-alias.example', { limit: 5 }],
  // An unknown host has no color: no domain condition, whatever `domain` was sent.
  ['none-no-domain', 'other.example', { limit: 20, domain: 'green' }],
  // No input: the schema's default `{ limit: 20 }`.
  ['none-default-input', 'blue-alias.example', null],
  // Production's civitai.red shape: the red primary walks to blue.
  ['none-red-primary-walks-blue', 'civitai-red.example', { limit: 50 }],
  // A live announcement by a followed author: Node reads the feed (feed-go hands it back).
  ['followed-live', 'www.green.example', { limit: 20 }, true],
]) {
  const domain = requestDomainColor(host);
  const args = [VIEWER, NOW];
  if (domain) args.push(['all', domain]);
  followed.push({
    name,
    procedure: 'announcement.getFollowedAnnouncements',
    now: NOW,
    userId: VIEWER,
    serverDomains: SERVER_DOMAINS,
    host,
    domain,
    input,
    statements: [
      {
        name: 'followed-live',
        sql: FOLLOWED_SQL + (domain ? DOMAIN_CLAUSE : '') + ')',
        args,
        rows: [{ exists: !!present }],
      },
    ],
    ...(present
      ? { handBack: 'followed-announcements-present' }
      : { answer: { items: [], nextCursor: undefined } }),
  });
}
write('followed-announcements', followed);

// ---- image.getContestCollectionDetails ------------------------------------------------------------------
// contestCollectionItemsStatement([id]) as Prisma.sql renders it: `$1` the image id.
const CONTEST_SQL = `
    SELECT
      ci.id,
      ci."imageId",
      ci."addedById",
      ci.status,
      ci."rejectionReason"::text as "rejectionReason",
      ci."rejectionDetail",
      CASE WHEN t.id IS NOT NULL
        THEN jsonb_build_object('id', t.id, 'name', t.name)
        ELSE NULL
      END as tag,
      jsonb_build_object('id', c.id, 'name', c.name, 'metadata', c.metadata, 'mode', c.mode) as collection,
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object('userId', cis."userId", 'score', cis.score))
         FROM "CollectionItemScore" cis
         WHERE cis."collectionItemId" = ci.id),
        '[]'::jsonb
      ) as scores
    FROM "CollectionItem" ci
    JOIN "Collection" c ON c.id = ci."collectionId"
    LEFT JOIN "Tag" t ON t.id = ci."tagId"
    WHERE ci."imageId" IN ($1)
      AND c.mode = 'Contest'
  `;
const entry = (id, imageId, collectionId, status, addedById) => ({
  id,
  imageId,
  addedById,
  status,
  rejectionReason: null,
  rejectionDetail: null,
  tag: null,
  collection: { id: collectionId, name: 'Winter Contest', metadata: {}, mode: 'Contest' },
  scores: [],
});

const contest = [];
for (const [name, id, rows, handBack] of [
  ['no-entries', 9101, []],
  ['no-entries-int4-max', 2147483647, []],
  ['no-entries-zero-id', 0, []],
  ['no-entries-negative-id', -5, []],
  // An image with contest entries: Node reads the collections' permissions for the viewer (feed-go
  // hands it back).
  ['entry-present', 9102, [entry(31, 9102, 41, 'ACCEPTED', 7101)], 'contest-details-present'],
  [
    'entries-in-review',
    9103,
    [entry(32, 9103, 41, 'REVIEW', 7102), entry(33, 9103, 42, 'REJECTED', 7103)],
    'contest-details-present',
  ],
]) {
  contest.push({
    name,
    procedure: 'image.getContestCollectionDetails',
    userId: VIEWER,
    input: { id },
    statements: [{ name: 'contest-entries', sql: CONTEST_SQL, args: [id], rows }],
    ...(handBack ? { handBack } : { answer: { collectionItems: [], post: null } }),
  });
}
write('contest-details', contest);
