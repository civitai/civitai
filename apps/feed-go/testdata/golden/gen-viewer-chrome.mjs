// Generates viewer-chrome/: Node's answers to the two signed-in page-chrome reads (DESIGN.md §41),
// `chat.getUnreadCount` (getUnreadMessagesForUserHandler, src/server/controllers/chat.controller.ts, over
// unreadCountSql in src/server/utils/chat.ts) and `announcement.getDismissedAnnouncements`
// (getDismissedAnnouncementIds, src/server/services/announcement.service.ts, over
// listDismissedAnnouncementIds in packages/civitai-db-queries/src/hot-reads-5.db.ts), with the statements
// each sends (text and arguments) and the rows the replica answers.
//
// What is real Node code and what is transcribed:
//   - real: the repo's `superjson` and `devalue` (the two response formats);
//   - transcribed: the two Prisma.sql statements as `.text` renders them (one `$n` per interpolation),
//     the Kysely statement as it compiles, getRequestDomainColor's walk, and each handler's assembly
//     (`parts.flat()`; `rows.map((x) => x.announcementId)`).
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/viewer-chrome.feed-go-golden.test.ts runs the real routers (their whole
// middleware chain, applyRequestDomainColor included) over each fixture's rows and requires the
// statements they send and the bytes they answer to equal the fixture's.
// internal/server/viewerchrome_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-viewer-chrome.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'viewer-chrome');
const superjson = (await importDep('superjson')).default;

const NOW = '2026-12-23T15:00:00.000Z';
const VIEWER = 7001;
const fixtures = [];

// ---- chat.getUnreadCount ----------------------------------------------------------------------------
// inboxUnreadSql and requestUnreadSql (src/server/utils/chat.ts), as Prisma.sql's `.text` renders them:
// inboxStatuses inlined as literals, every `${…}` its own `$n`.
const INBOX_SQL = `
  select memb."chatId"          as "chatId",
         count(msg.id)::integer as "cnt"
  from "ChatMember" memb
         left join "ChatMessage" msg
                   on msg."chatId" = memb."chatId" and
                      (msg.id > memb."lastViewedMessageId" or
                       memb."lastViewedMessageId" is null
                        ) and
                      (memb."clearedAt" is null or msg."createdAt" > memb."clearedAt") and
                      msg."deletedAt" is null
  where memb."userId" = $1
    and memb.status in ('Joined', 'Invited')
    and memb."notifyLevel" <> 'None'
    and memb."filteredAt" is null
    and msg."userId" != $2
  group by memb."chatId"
`;
const REQUEST_SQL = `
  select memb."chatId" as "chatId",
         unread.cnt    as "cnt"
  from "ChatMember" memb
         cross join lateral (
    -- authors, not messages, get the block and ban checks: per message they were most of the cost
    select least(coalesce(sum(byAuthor.cnt), 0), $1)::integer as cnt
    from (
      select msg."userId" as "authorId", count(*) as cnt
      from "ChatMessage" msg
      where msg."chatId" = memb."chatId"
        and msg.id > coalesce(memb."lastViewedMessageId", 0)
        and (memb."clearedAt" is null or msg."createdAt" > memb."clearedAt")
        and msg."deletedAt" is null
        and msg."userId" not in ($2, -1)
      group by msg."userId"
    ) byAuthor
    -- same two-way rule as the BlockedUsers / BlockedByUsers caches in user-preferences.service
    where not exists (
        select 1 from "UserEngagement" ue
        where ue.type = 'Block'
          and ((ue."userId" = $3 and ue."targetUserId" = byAuthor."authorId")
            or (ue."userId" = byAuthor."authorId" and ue."targetUserId" = $4))
      )
      and not exists (
        select 1 from "User" author
        where author.id = byAuthor."authorId" and author."bannedAt" is not null
      )
    ) unread
  where memb."userId" = $5
    and memb.status in ('Joined', 'Invited')
    and memb."notifyLevel" <> 'None'
    and memb."filteredAt" is not null
    and not exists (
      select 1 from "ChatReport" cr
               join "Report" r on r.id = cr."reportId"
      where cr."chatId" = memb."chatId"
        and (r."userId" = $6 or $7 = any(r."alsoReportedBy"))
    )
    and unread.cnt > 0
`;
const REQUEST_UNREAD_CAP = 99;

for (const [name, inbox, requests] of [
  ['chat-none', [], []],
  [
    'chat-inbox-only',
    [
      { chatId: 12, cnt: 3 },
      { chatId: 5, cnt: 1 },
    ],
    [],
  ],
  ['chat-requests-only', [], [{ chatId: 88, cnt: 99 }]],
  // The inbox rows first, then the Requests', each in the replica's order (neither statement orders).
  [
    'chat-inbox-and-requests',
    [{ chatId: 40, cnt: 2 }],
    [
      { chatId: 41, cnt: 99 },
      { chatId: 7, cnt: 1 },
    ],
  ],
]) {
  fixtures.push({
    name,
    procedure: 'chat.getUnreadCount',
    now: NOW,
    userId: VIEWER,
    statements: [
      { name: 'inbox', sql: INBOX_SQL, args: [VIEWER, VIEWER], rows: inbox },
      {
        name: 'requests',
        sql: REQUEST_SQL,
        args: [REQUEST_UNREAD_CAP, VIEWER, VIEWER, VIEWER, VIEWER, VIEWER, VIEWER],
        rows: requests,
      },
    ],
    // getUnreadMessagesForUserHandler: `parts.flat()`.
    answer: [...inbox, ...requests],
  });
}

// ---- announcement.getDismissedAnnouncements ---------------------------------------------------------
// applyRequestDomainColor stamps getRequestDomainColor(req) over the input's `domain` (lower-case the
// host, then the first of green, blue, red whose primary or an alias equals it), and
// readDismissedAnnouncementIdsViaKysely passes `[all, domain]` only when there is one: no color is NO
// domain filter at all. SERVER_DOMAINS is site-chrome's (production's shape: red's primary is also
// blue's, so the walk reads it as blue).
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
const DISMISSED_SQL =
  'select "AnnouncementDismissal"."announcementId" from "AnnouncementDismissal" inner join "Announcement" on "Announcement"."id" = "AnnouncementDismissal"."announcementId" where "AnnouncementDismissal"."userId" = $1 and "Announcement"."disabled" = $2 and ("Announcement"."startsAt" <= $3 or "Announcement"."startsAt" is null) and ("Announcement"."endsAt" >= $4 or "Announcement"."endsAt" is null)';
const DOMAIN_CLAUSE = ' and "Announcement"."domain"::text[] && $5::text[]';

for (const [name, host, ids] of [
  ['dismissed-no-domain', 'other.example', [3, 17]],
  ['dismissed-none', 'blue-alias.example', []],
  ['dismissed-red', 'red-alias.example', [204]],
  ['dismissed-green-mixed-case-host', 'WWW.Green.example', [9, 2, 31]],
  // Production's civitai.red shape: the red primary walks to blue.
  ['dismissed-red-primary-walks-blue', 'civitai-red.example', [55]],
]) {
  const domain = requestDomainColor(host);
  const args = [VIEWER, false, NOW, NOW];
  if (domain) args.push(['all', domain]);
  fixtures.push({
    name,
    procedure: 'announcement.getDismissedAnnouncements',
    now: NOW,
    userId: VIEWER,
    serverDomains: SERVER_DOMAINS,
    host,
    domain,
    statements: [
      {
        name: 'dismissed',
        sql: DISMISSED_SQL + (domain ? DOMAIN_CLAUSE : ''),
        args,
        rows: ids.map((announcementId) => ({ announcementId })),
      },
    ],
    answer: ids,
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const f of fixtures) {
  const { answer, ...rest } = f;
  const out = {
    ...rest,
    expect: {
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(answer) } }),
      devalueBody: devalueBody(answer),
    },
  };
  writeFileSync(join(OUT, `${f.name}.json`), JSON.stringify(out, null, 2) + '\n');
}
console.log(`wrote ${fixtures.length} fixtures to ${OUT}`);
