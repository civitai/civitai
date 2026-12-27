//go:build integration

package sitechrome

// ChatUnreadCount and DismissedAnnouncements against a real Postgres: Node's own statement texts as pgx
// sends them (the parameter types Postgres infers from Go values: the Requests cap into `least` over a
// numeric sum, the viewer into an int[] `any`, the instant into timestamp(3), the domain list into
// text[]), and each predicate the statements carry. Chat ids live in 4_141_000..4_141_999 and
// announcement ids in 4_142_000..4_142_999; the viewer is 4141001 and authors are 41410xx. Each statement
// filters by the viewer, so other tests' rows do not reach it.

import (
	"slices"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

func TestIntegrationChatUnreadCount(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "ChatMember" WHERE id BETWEEN 4141000 AND 4141999;
		DELETE FROM "ChatMessage" WHERE id BETWEEN 4141000 AND 4141999;
		DELETE FROM "ChatReport" WHERE "chatId" BETWEEN 4141000 AND 4141999;
		DELETE FROM "Report" WHERE id BETWEEN 4141000 AND 4141999;
		DELETE FROM "UserEngagement" WHERE "userId" BETWEEN 4141000 AND 4141099 OR "targetUserId" BETWEEN 4141000 AND 4141099;
		DELETE FROM "User" WHERE id BETWEEN 4141000 AND 4141099;
		INSERT INTO "User" (id, "bannedAt") VALUES (4141001, NULL), (4141010, NULL), (4141011, '2026-12-01'), (4141012, NULL), (4141013, NULL);
		-- the viewer blocked 4141012; 4141013 blocked the viewer
		INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES (4141001, 4141012, 'Block'), (4141013, 4141001, 'Block');
		INSERT INTO "ChatMember" (id, "userId", "chatId", status, "lastViewedMessageId", "filteredAt", "notifyLevel", "clearedAt") VALUES
		  -- inbox: 4141100 has 2 unread from 4141010 (one before lastViewed, one deleted, one the viewer's own)
		  (4141001, 4141001, 4141100, 'Joined',  4141102, NULL, 'All', NULL),
		  -- inbox, invited, never viewed: 1 unread
		  (4141002, 4141001, 4141200, 'Invited', NULL,    NULL, 'Mentions', NULL),
		  -- inbox muted to None: not counted
		  (4141003, 4141001, 4141300, 'Joined',  NULL,    NULL, 'None', NULL),
		  -- left: not counted
		  (4141004, 4141001, 4141400, 'Left',    NULL,    NULL, 'All', NULL),
		  -- a Request: 3 from 4141010 count, the banned 4141011's, the blocked 4141012's and 4141013's, and
		  -- a system row (-1) do not
		  (4141005, 4141001, 4141500, 'Invited', NULL, '2026-12-20', 'All', NULL),
		  -- a Request the viewer reported (in alsoReportedBy): not counted
		  (4141006, 4141001, 4141600, 'Invited', NULL, '2026-12-20', 'All', NULL),
		  -- a Request over the cap: 99
		  (4141007, 4141001, 4141700, 'Invited', NULL, '2026-12-20', 'All', NULL),
		  -- inbox with a clearedAt watermark: only the message after it counts
		  (4141008, 4141001, 4141800, 'Joined',  NULL,    NULL, 'All', '2026-12-10');
		INSERT INTO "ChatMessage" (id, "createdAt", "userId", "chatId", "deletedAt") VALUES
		  (4141101, '2026-12-01', 4141010, 4141100, NULL),
		  (4141102, '2026-12-02', 4141010, 4141100, NULL),
		  (4141103, '2026-12-03', 4141010, 4141100, NULL),
		  (4141104, '2026-12-04', 4141010, 4141100, NULL),
		  (4141105, '2026-12-05', 4141010, 4141100, '2026-12-06'),
		  (4141106, '2026-12-06', 4141001, 4141100, NULL),
		  (4141201, '2026-12-01', 4141010, 4141200, NULL),
		  (4141301, '2026-12-01', 4141010, 4141300, NULL),
		  (4141401, '2026-12-01', 4141010, 4141400, NULL),
		  (4141501, '2026-12-01', 4141010, 4141500, NULL),
		  (4141502, '2026-12-01', 4141010, 4141500, NULL),
		  (4141503, '2026-12-01', 4141010, 4141500, NULL),
		  (4141504, '2026-12-01', 4141011, 4141500, NULL),
		  (4141505, '2026-12-01', 4141012, 4141500, NULL),
		  (4141506, '2026-12-01', 4141013, 4141500, NULL),
		  (4141507, '2026-12-01', -1,      4141500, NULL),
		  (4141601, '2026-12-01', 4141010, 4141600, NULL),
		  (4141801, '2026-12-09', 4141010, 4141800, NULL),
		  (4141802, '2026-12-11', 4141010, 4141800, NULL);
		INSERT INTO "ChatMessage" (id, "userId", "chatId") SELECT 4141700 + g, 4141010, 4141700 FROM generate_series(1, 120) g
		  WHERE 4141700 + g <= 4141999 AND 4141700 + g NOT BETWEEN 4141800 AND 4141802;
		INSERT INTO "Report" (id, "userId", "alsoReportedBy") VALUES (4141001, 4141010, ARRAY[4141001]);
		INSERT INTO "ChatReport" ("chatId", "reportId") VALUES (4141600, 4141001);
	`)
	got, err := ChatUnreadCount(integtest.Ctx(t), pool, 4141001)
	if err != nil {
		t.Fatal(err)
	}
	// Each statement's rows are unordered: compare the inbox part and the Requests part as sets, the
	// inbox first.
	type row struct{ chat, cnt int }
	rows := make([]row, 0, len(got))
	for _, v := range got {
		o := v.(superjson.Object)
		c, _ := o.Get("chatId")
		n, _ := o.Get("cnt")
		rows = append(rows, row{c.(int), n.(int)})
	}
	if len(rows) != 5 {
		t.Fatalf("rows %v, want 5", rows)
	}
	sortRows := func(rs []row) []row {
		rs = slices.Clone(rs)
		slices.SortFunc(rs, func(a, b row) int { return a.chat - b.chat })
		return rs
	}
	if inbox, want := sortRows(rows[:3]), []row{{4141100, 2}, {4141200, 1}, {4141800, 1}}; !slices.Equal(inbox, want) {
		t.Errorf("inbox rows %v, want %v", inbox, want)
	}
	if req, want := sortRows(rows[3:]), []row{{4141500, 3}, {4141700, 99}}; !slices.Equal(req, want) {
		t.Errorf("request rows %v, want %v", req, want)
	}
	if none, err := ChatUnreadCount(integtest.Ctx(t), pool, 4141099); err != nil || len(none) != 0 {
		t.Errorf("a viewer with no chats: %v, %v; want []", none, err)
	}
}

func TestIntegrationDismissedAnnouncements(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "AnnouncementDismissal" WHERE "announcementId" BETWEEN 4142000 AND 4142999;
		DELETE FROM "Announcement" WHERE id BETWEEN 4142000 AND 4142999;
		INSERT INTO "Announcement" (id, domain, "startsAt", "endsAt", disabled) VALUES
		  (4142001, ARRAY['all']::"DomainColor"[],          NULL,                      NULL,                      false),
		  (4142002, ARRAY['blue']::"DomainColor"[],         '2026-12-01 00:00:00',     '2026-12-31 00:00:00',     false),
		  (4142003, ARRAY['red','green']::"DomainColor"[],  '2026-12-23 15:00:00',     NULL,                      false),
		  (4142004, ARRAY['all']::"DomainColor"[],          NULL,                      NULL,                      true),
		  (4142005, ARRAY['all']::"DomainColor"[],          '2026-12-23 15:00:00.001', NULL,                      false),
		  (4142006, ARRAY['all']::"DomainColor"[],          NULL,                      '2026-12-23 14:59:59.999', false),
		  (4142007, ARRAY['green']::"DomainColor"[],        NULL,                      '2026-12-23 15:00:00',     false),
		  (4142008, ARRAY['all']::"DomainColor"[],          NULL,                      NULL,                      false);
		-- the viewer dismissed every one but 4142008, which another user dismissed
		INSERT INTO "AnnouncementDismissal" ("announcementId", "userId") VALUES
		  (4142001, 4142901), (4142002, 4142901), (4142003, 4142901), (4142004, 4142901),
		  (4142005, 4142901), (4142006, 4142901), (4142007, 4142901), (4142008, 4142902);
	`)
	// The window edges are inclusive: 4142003 starts exactly now, 4142007 ends exactly now.
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		domain string
		want   []int
	}{
		{"", []int{4142001, 4142002, 4142003, 4142007}}, // no color: no domain filter
		{"blue", []int{4142001, 4142002}},
		{"green", []int{4142001, 4142003, 4142007}},
		{"red", []int{4142001, 4142003}},
	} {
		got, err := DismissedAnnouncements(integtest.Ctx(t), pool, 4142901, c.domain, now)
		if err != nil {
			t.Fatal(err)
		}
		ids := make([]int, len(got))
		for i, v := range got {
			ids[i] = v.(int)
		}
		slices.Sort(ids)
		if !slices.Equal(ids, c.want) {
			t.Errorf("domain %q: %v, want %v", c.domain, ids, c.want)
		}
	}
	// A non-UTC instant reads the same window: the statement is sent the UTC wall clock.
	got, err := DismissedAnnouncements(integtest.Ctx(t), pool, 4142901, "blue", now.In(time.FixedZone("x", -5*3600)))
	if err != nil || len(got) != 2 {
		t.Errorf("a non-UTC instant: %v, %v; want the two blue-or-all ids", got, err)
	}
}
