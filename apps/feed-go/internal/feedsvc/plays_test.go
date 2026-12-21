package feedsvc

import "testing"

// The feed answers `sort=plays` only beside `types=audio` alone (a 400 otherwise), so the mapper rejects
// every other Most Played request, as feed-shadow's `sort:plays:types` does: Node's 400, not an empty page.
func TestMapMostPlayed(t *testing.T) {
	base := func(types []string) Query {
		return Query{BrowsingLevel: 1, Types: types, Sort: "Most Played", Period: "Week", Limit: 50,
			CursorText: "feed:1234:99"}
	}
	got, ref := Map(base([]string{"audio"}))
	if ref != nil {
		t.Fatalf("songs refused: %+v", *ref)
	}
	if want := "levels=1&types=audio&sort=plays&periodDays=7&limit=50&cursor=1234%7C99"; got != want {
		t.Fatalf("mapped %q, want %q", got, want)
	}
	for _, types := range [][]string{nil, {"image"}, {"video"}, {"image", "audio"}} {
		got, ref := Map(base(types))
		if ref == nil {
			t.Errorf("types %v: mapped to %q, want a rejection", types, got)
			continue
		}
		if ref.Reason != "sort:plays:types" || !ref.Rejected {
			t.Errorf("types %v: refusal %+v, want rejected sort:plays:types", types, *ref)
		}
	}
}

func TestMapMostCommentsOnSongsUnchanged(t *testing.T) {
	got, ref := Map(Query{BrowsingLevel: 1, Types: []string{"audio"}, Sort: "Most Comments", Limit: 50})
	if ref != nil {
		t.Fatalf("refused: %+v", *ref)
	}
	if want := "levels=1&types=audio&sort=comments&limit=50"; got != want {
		t.Fatalf("mapped %q, want %q", got, want)
	}
}
