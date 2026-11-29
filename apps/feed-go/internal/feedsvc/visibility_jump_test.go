package feedsvc

import "testing"

// mapSearchInputToFeedQuery's `visibility` (feed-shadow.service.ts): `unpublished` for a true
// notPublished, else `scheduled`, set after model3dIds and before the sort; refused without a creator.
func TestMapVisibility(t *testing.T) {
	for _, c := range []struct {
		name string
		q    Query
		want string
	}{
		{"notPublished", Query{BrowsingLevel: 1, Sort: "Newest", UserID: 5, NotPublished: true},
			"levels=1&userIds=5&visibility=unpublished&sort=newest&limit=100"},
		{"scheduled", Query{BrowsingLevel: 1, Sort: "Newest", UserID: 5, Scheduled: true},
			"levels=1&userIds=5&visibility=scheduled&sort=newest&limit=100"},
		{"both: notPublished wins", Query{BrowsingLevel: 1, Sort: "Newest", UserID: 5, NotPublished: true, Scheduled: true},
			"levels=1&userIds=5&visibility=unpublished&sort=newest&limit=100"},
		{"after model3dIds", Query{BrowsingLevel: 1, Sort: "Oldest", UserID: 5, Model3DID: 8, Scheduled: true},
			"levels=1&userIds=5&model3dIds=8&visibility=scheduled&sort=oldest&limit=100"},
		{"neither", Query{BrowsingLevel: 1, Sort: "Newest", UserID: 5},
			"levels=1&userIds=5&sort=newest&limit=100"},
	} {
		got, ref := Map(c.q)
		if ref != nil || got != c.want {
			t.Errorf("%s: %q, %v; want %q", c.name, got, ref, c.want)
		}
	}
	for _, c := range []struct {
		name   string
		q      Query
		reason string
	}{
		{"notPublished without a creator", Query{BrowsingLevel: 1, Sort: "Newest", NotPublished: true}, "flag:unpublished:no-user"},
		{"scheduled without a creator", Query{BrowsingLevel: 1, Sort: "Newest", Scheduled: true}, "flag:scheduled:no-user"},
		// The model scope's refusal comes first (the mapper's order).
		{"after the model refusal", Query{BrowsingLevel: 1, Sort: "Newest", ModelID: 3, NotPublished: true}, "modelId"},
	} {
		_, ref := Map(c.q)
		if ref == nil || ref.Reason != c.reason || ref.Rejected {
			t.Errorf("%s: %+v, want the empty-page refusal %q", c.name, ref, c.reason)
		}
	}
}

// resolveJumpTo / jumpToMonthBounds: the month in UTC, Date.UTC's reading of a two-digit year, and
// nothing without a creator or a chronological sort.
func TestResolveJumpTo(t *testing.T) {
	for _, c := range []struct {
		month, sort string
		user        int
		want        *Jump
	}{
		{"2024-02", "Newest", 5, &Jump{Before: true, StartMs: 1706745600000, EndMs: 1709251200000}},
		{"2024-02", "Oldest", 5, &Jump{Before: false, StartMs: 1706745600000, EndMs: 1709251200000}},
		{"2023-12", "Newest", 5, &Jump{Before: true, StartMs: 1701388800000, EndMs: 1704067200000}},
		{"0050-01", "Newest", 5, &Jump{Before: true, StartMs: -631152000000, EndMs: -628473600000}},
		{"2024-02", "Newest", -1, &Jump{Before: true, StartMs: 1706745600000, EndMs: 1709251200000}},
		{"2024-02", "Most Reactions", 5, nil},
		{"2024-02", "Newest", 0, nil},
		{"", "Newest", 5, nil},
		{"2024-13", "Newest", 5, nil},
	} {
		got := ResolveJumpTo(c.month, c.sort, c.user)
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("%s %s user %d: %+v, want %+v", c.month, c.sort, c.user, got, c.want)
		}
	}
	for s, want := range map[string]bool{"2024-01": true, "2024-12": true, "0000-01": true, "2024-00": false,
		"2024-13": false, "2024-1": false, "24-01": false, "\x202024-01": false, "2024-01\n": false, "２０２４-01": false} {
		if ValidJumpTo(s) != want {
			t.Errorf("ValidJumpTo(%q) = %v, want %v", s, !want, want)
		}
	}
}

// A jump is the feed's keyset cursor at the month's edge, unless a feed cursor already pages; beside
// an offset cursor it is refused.
func TestMapJumpTo(t *testing.T) {
	base := Query{BrowsingLevel: 1, Sort: "Newest", UserID: 5, JumpTo: "2024-02"}
	for _, c := range []struct {
		name string
		edit func(*Query)
		want string
	}{
		{"Newest scrolls back from the month's end", func(*Query) {},
			"levels=1&userIds=5&sort=newest&limit=100&cursor=1709251199999%7C2147483647"},
		{"Oldest forward from its start", func(q *Query) { q.Sort = "Oldest" },
			"levels=1&userIds=5&sort=oldest&limit=100&cursor=1706745600000%7C0"},
		{"a feed cursor keeps paging", func(q *Query) { q.CursorText = "feed:1700000000000:11" },
			"levels=1&userIds=5&sort=newest&limit=100&cursor=1700000000000%7C11"},
		{"no creator: no jump", func(q *Query) { q.UserID = 0 },
			"levels=1&sort=newest&limit=100"},
		{"another sort: no jump", func(q *Query) { q.Sort = "Most Reactions" },
			"levels=1&userIds=5&sort=reactions&limit=100"},
		{"an offset-0 cursor's entry still freezes Newest", func(q *Query) { q.CursorText = "0|1709000000000" },
			"levels=1&userIds=5&sort=newest&limit=100&cursor=1709251199999%7C2147483647&before=1708999980000"},
	} {
		q := base
		c.edit(&q)
		got, ref := Map(q)
		if ref != nil || got != c.want {
			t.Errorf("%s: %q, %v; want %q", c.name, got, ref, c.want)
		}
	}
	for _, edit := range []func(*Query){
		func(q *Query) { q.CursorNum = 40 },
		func(q *Query) { q.CursorText = "40|1709000000000" },
	} {
		q := base
		edit(&q)
		if _, ref := Map(q); ref == nil || ref.Reason != "jumpTo:offset" || ref.Rejected {
			t.Errorf("offset beside a jump: %+v, want the empty-page refusal jumpTo:offset", ref)
		}
	}
}
