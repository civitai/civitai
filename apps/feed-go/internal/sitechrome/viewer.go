package sitechrome

import (
	"context"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Two signed-in page-chrome reads, each one viewer's and each read-only (DESIGN.md §41): the header
// chat badge (`chat.getUnreadCount`, getUnreadMessagesForUserHandler in
// src/server/controllers/chat.controller.ts) and the account-level announcement dismissals
// (`announcement.getDismissedAnnouncements`, getDismissedAnnouncementIds in
// src/server/services/announcement.service.ts). Neither is memoized: Node reads both on every call.

// Hand-back reasons of the viewer reads.
const (
	// ReasonChatUnreadRead: one of the two unread statements failed. Node's handler rethrows it
	// (throwDbError, a 500); the app answers it.
	ReasonChatUnreadRead = "chat-unread-read"
	// ReasonDismissedAnnouncementsRead: the dismissal statement failed. Node's read rejects (500).
	ReasonDismissedAnnouncementsRead = "dismissed-announcements-read"
)

// ViewerReasons are every hand-back reason the viewer reads return, for the routes' seeded series.
var ViewerReasons = []string{ReasonChatUnreadRead, ReasonDismissedAnnouncementsRead}

// ChatInboxUnreadSQL is inboxUnreadSql (src/server/utils/chat.ts) as Prisma.sql renders it: the text
// with `$n` placeholders (Prisma numbers every interpolation, so the viewer's id is $1 and $2) and
// inboxStatuses inlined as literals. Byte for byte, so the replica plans the statement Node sends.
const ChatInboxUnreadSQL = "\n  select memb.\"chatId\"          as \"chatId\",\n         count(msg.id)::integer as \"cnt\"\n  from \"ChatMember\" memb\n         left join \"ChatMessage\" msg\n                   on msg.\"chatId\" = memb.\"chatId\" and\n                      (msg.id > memb.\"lastViewedMessageId\" or\n                       memb.\"lastViewedMessageId\" is null\n                        ) and\n                      (memb.\"clearedAt\" is null or msg.\"createdAt\" > memb.\"clearedAt\") and\n                      msg.\"deletedAt\" is null\n  where memb.\"userId\" = $1\n    and memb.status in ('Joined', 'Invited')\n    and memb.\"notifyLevel\" <> 'None'\n    and memb.\"filteredAt\" is null\n    and msg.\"userId\" != $2\n  group by memb.\"chatId\"\n"

// ChatRequestUnreadSQL is requestUnreadSql (src/server/utils/chat.ts) as Prisma.sql renders it: $1 is
// REQUEST_UNREAD_CAP, $2-$7 the viewer's id.
const ChatRequestUnreadSQL = "\n  select memb.\"chatId\" as \"chatId\",\n         unread.cnt    as \"cnt\"\n  from \"ChatMember\" memb\n         cross join lateral (\n    -- authors, not messages, get the block and ban checks: per message they were most of the cost\n    select least(coalesce(sum(byAuthor.cnt), 0), $1)::integer as cnt\n    from (\n      select msg.\"userId\" as \"authorId\", count(*) as cnt\n      from \"ChatMessage\" msg\n      where msg.\"chatId\" = memb.\"chatId\"\n        and msg.id > coalesce(memb.\"lastViewedMessageId\", 0)\n        and (memb.\"clearedAt\" is null or msg.\"createdAt\" > memb.\"clearedAt\")\n        and msg.\"deletedAt\" is null\n        and msg.\"userId\" not in ($2, -1)\n      group by msg.\"userId\"\n    ) byAuthor\n    -- same two-way rule as the BlockedUsers / BlockedByUsers caches in user-preferences.service\n    where not exists (\n        select 1 from \"UserEngagement\" ue\n        where ue.type = 'Block'\n          and ((ue.\"userId\" = $3 and ue.\"targetUserId\" = byAuthor.\"authorId\")\n            or (ue.\"userId\" = byAuthor.\"authorId\" and ue.\"targetUserId\" = $4))\n      )\n      and not exists (\n        select 1 from \"User\" author\n        where author.id = byAuthor.\"authorId\" and author.\"bannedAt\" is not null\n      )\n    ) unread\n  where memb.\"userId\" = $5\n    and memb.status in ('Joined', 'Invited')\n    and memb.\"notifyLevel\" <> 'None'\n    and memb.\"filteredAt\" is not null\n    and not exists (\n      select 1 from \"ChatReport\" cr\n               join \"Report\" r on r.id = cr.\"reportId\"\n      where cr.\"chatId\" = memb.\"chatId\"\n        and (r.\"userId\" = $6 or $7 = any(r.\"alsoReportedBy\"))\n    )\n    and unread.cnt > 0\n"

// ChatRequestUnreadCap is REQUEST_UNREAD_CAP (src/server/utils/chat.ts), sent as $1 of
// ChatRequestUnreadSQL.
const ChatRequestUnreadCap = 99

// ChatUnreadCount is getUnreadMessagesForUserHandler for userID: the inbox statement's rows, then the
// Requests statement's, each `{ chatId, cnt }` in the order the replica returns them (neither
// statement orders; Node concatenates in this order, `parts.flat()`). No row is `[]`.
func ChatUnreadCount(ctx context.Context, q Querier, userID int) ([]any, error) {
	out := []any{}
	for _, st := range []struct {
		sql  string
		args []any
	}{
		{ChatInboxUnreadSQL, []any{userID, userID}},
		{ChatRequestUnreadSQL, []any{ChatRequestUnreadCap, userID, userID, userID, userID, userID, userID}},
	} {
		rows, err := q.Query(ctx, st.sql, st.args...)
		if err != nil {
			return nil, fallback.Wrap(ReasonChatUnreadRead, err)
		}
		for rows.Next() {
			var chatID, cnt int32
			if err := rows.Scan(&chatID, &cnt); err != nil {
				rows.Close()
				return nil, fallback.Wrap(ReasonChatUnreadRead, err)
			}
			out = append(out, superjson.Object{{Key: "chatId", Val: int(chatID)}, {Key: "cnt", Val: int(cnt)}})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fallback.Wrap(ReasonChatUnreadRead, err)
		}
	}
	return out, nil
}

// DismissedAnnouncementsSQL is listDismissedAnnouncementIds (packages/civitai-db-queries/src/
// hot-reads-5.db.ts) as Kysely compiles it for a request with no domain color: $1 the viewer, $2
// `false`, $3 and $4 the instant.
const DismissedAnnouncementsSQL = `select "AnnouncementDismissal"."announcementId" from "AnnouncementDismissal" inner join "Announcement" on "Announcement"."id" = "AnnouncementDismissal"."announcementId" where "AnnouncementDismissal"."userId" = $1 and "Announcement"."disabled" = $2 and ("Announcement"."startsAt" <= $3 or "Announcement"."startsAt" is null) and ("Announcement"."endsAt" >= $4 or "Announcement"."endsAt" is null)`

// DismissedAnnouncementsDomainSQL is the same with a domain color: $5 is `[all, color]`.
const DismissedAnnouncementsDomainSQL = DismissedAnnouncementsSQL + ` and "Announcement"."domain"::text[] && $5::text[]`

// DismissedAnnouncements is getDismissedAnnouncementIds({ userId, domain }) at now: the ids of the
// announcements userID dismissed that are live at now (enabled, now inside the open-ended
// [startsAt, endsAt] window), in the order the replica returns them (unordered, as Node's). domain is
// "" (no color: NO domain filter, unlike bug.getLatest's `[all]`) or a DomainColor, which keeps the
// announcements whose `domain` overlaps `[all, domain]`.
func DismissedAnnouncements(ctx context.Context, q Querier, userID int, domain string, now time.Time) ([]any, error) {
	sql := DismissedAnnouncementsSQL
	args := []any{userID, false, now.UTC(), now.UTC()}
	if domain != "" {
		sql = DismissedAnnouncementsDomainSQL
		args = append(args, []string{"all", domain})
	}
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, fallback.Wrap(ReasonDismissedAnnouncementsRead, err)
	}
	defer rows.Close()
	out := []any{}
	for rows.Next() {
		var id int32
		if err := rows.Scan(&id); err != nil {
			return nil, fallback.Wrap(ReasonDismissedAnnouncementsRead, err)
		}
		out = append(out, int(id))
	}
	if err := rows.Err(); err != nil {
		return nil, fallback.Wrap(ReasonDismissedAnnouncementsRead, err)
	}
	return out, nil
}
