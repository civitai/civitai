package feed

import (
	"reflect"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// topUpFeedPage (hq:feed_service_exclude_19zf): the feed picks a CivitaiOfficial follower's Followed
// page with shipped trees in it and the hydrate drops them, so the page is made up from the feed's next
// pages, at most followedTreeTopUpCalls calls. Ids 30-33 stand for trees: the hydrate has no row for them.
func TestServeInfiniteFollowedTopUp(t *testing.T) {
	const (
		first  = "levels=1&excludedTags=9901&userIds=12042163%2C5&excludePoi=1&viewerId=9&sort=newest&limit=2"
		second = "levels=1&excludedTags=9901&userIds=12042163%2C5&excludePoi=1&viewerId=9&sort=newest&limit=2&cursor=1700000000000%7C31"
		third  = "levels=1&excludedTags=9901&userIds=12042163%2C5&excludePoi=1&viewerId=9&sort=newest&limit=2&cursor=1700000000000%7C32"
		fourth = "levels=1&excludedTags=9901&userIds=12042163%2C5&excludePoi=1&viewerId=9&sort=newest&limit=2&cursor=1700000000000%7C33"
	)
	// The fixture's hydrate answers its rows whatever ids it is asked for; with none, every call empties.
	serve := func(t *testing.T, follows []int, answers map[string]feedsvc.Answer, rows ...RawImage) (*infFixture, map[string]any) {
		t.Helper()
		f := newInfFixture(t)
		f.deps.Sources.(*fakeV1Sources).follows = map[int][]int{9: follows}
		f.deps.ServeFeedHydrateEmpty = true
		// After the event: until then CivitaiOfficial is not asked of the feed (feedFollowList).
		f.deps.Now = func() time.Time { return treeFarmEndsAt }
		f.feed.answers = answers
		f.rows = rows
		j, _, _, err := serveInf(t, f, map[string]any{"followed": true, "sort": "Newest", "limit": num("2")},
			InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 9}, ViewerUsername: "nine"})
		if err != nil {
			t.Fatalf("serve: %v (queries %v)", err, f.feed.queries)
		}
		return f, j
	}
	pages := map[string]feedsvc.Answer{
		first:  {Status: 200, IDs: []int{30, 31}, NextCursor: "1700000000000|31"},
		second: {Status: 200, IDs: []int{12, 32}, NextCursor: "1700000000000|32"},
		third:  {Status: 200, IDs: []int{11, 33}, NextCursor: "1700000000000|33"},
	}

	t.Run("made up to the limit over three calls", func(t *testing.T) {
		f, j := serve(t, []int{officialUserID, 5}, pages, infRow(11, 100), infRow(12, 100))
		if !reflect.DeepEqual(f.feed.queries, []string{first, second, third}) {
			t.Fatalf("feed queries = %v, want [first second third]", f.feed.queries)
		}
		if got := itemIDs(j); !reflect.DeepEqual(got, []float64{12, 11}) || j["nextCursor"] != "feed:1700000000000:33" {
			t.Fatalf("ids %v next %v, want [12 11] after feed:1700000000000:33", got, j["nextCursor"])
		}
	})

	t.Run("stops at the cap", func(t *testing.T) {
		capped := map[string]feedsvc.Answer{
			first:  pages[first],
			second: {Status: 200, IDs: []int{32}, NextCursor: "1700000000000|32"},
			third:  {Status: 200, IDs: []int{12, 33}, NextCursor: "1700000000000|33"},
			// Past the cap: a fourth call would add 11.
			fourth: {Status: 200, IDs: []int{11}, NextCursor: "1700000000000|11"},
		}
		f, j := serve(t, []int{officialUserID, 5}, capped, infRow(11, 100), infRow(12, 100))
		// A literal, not followedTreeTopUpCalls: the cap is the decision under test.
		if len(f.feed.queries) != 3 {
			t.Fatalf("feed calls = %d, want the cap of 3", len(f.feed.queries))
		}
		if got := itemIDs(j); !reflect.DeepEqual(got, []float64{12}) || j["nextCursor"] != "feed:1700000000000:33" {
			t.Fatalf("ids %v next %v, want the short page [12] after feed:1700000000000:33", got, j["nextCursor"])
		}
	})

	// Control: a viewer who does not follow CivitaiOfficial gets one call, as before.
	t.Run("no CivitaiOfficial follow, no top-up", func(t *testing.T) {
		const q = "levels=1&excludedTags=9901&userIds=6%2C5&excludePoi=1&viewerId=9&sort=newest&limit=2"
		f, j := serve(t, []int{6, 5}, map[string]feedsvc.Answer{
			q: {Status: 200, IDs: []int{30, 12}, NextCursor: "1700000000000|12"},
			// A top-up would add 11.
			q + "&cursor=1700000000000%7C12": {Status: 200, IDs: []int{11}, NextCursor: "1700000000000|11"},
		}, infRow(11, 100), infRow(12, 100))
		if len(f.feed.queries) != 1 {
			t.Fatalf("feed calls = %v, want one", f.feed.queries)
		}
		if got := itemIDs(j); !reflect.DeepEqual(got, []float64{12}) || j["nextCursor"] != "feed:1700000000000:12" {
			t.Fatalf("ids %v next %v, want the short page [12]", got, j["nextCursor"])
		}
	})

	// An emptied page stays hydrate:empty when the top-up after it fails (fakeFeed answers an unknown
	// query 400), rather than becoming that failure.
	t.Run("a failed top-up after an emptied page", func(t *testing.T) {
		f, j := serve(t, []int{officialUserID, 5}, map[string]feedsvc.Answer{first: pages[first]})
		if len(f.feed.queries) != 2 {
			t.Fatalf("feed calls = %v, want two", f.feed.queries)
		}
		if got := itemIDs(j); len(got) != 0 || j["nextCursor"] != "feed:1700000000000:31" {
			t.Fatalf("ids %v next %v, want the empty page on feed:1700000000000:31", got, j["nextCursor"])
		}
	})

	// A failed top-up after a page that gave rows answers those rows, on the failed call's cursor so
	// the next scroll retries it.
	t.Run("a failed top-up after gathered rows", func(t *testing.T) {
		f, j := serve(t, []int{officialUserID, 5}, map[string]feedsvc.Answer{first: pages[first], second: pages[second]},
			infRow(12, 100))
		if len(f.feed.queries) != 3 {
			t.Fatalf("feed calls = %v, want three", f.feed.queries)
		}
		if got := itemIDs(j); !reflect.DeepEqual(got, []float64{12}) || j["nextCursor"] != "feed:1700000000000:32" {
			t.Fatalf("ids %v next %v, want [12] on feed:1700000000000:32", got, j["nextCursor"])
		}
	})
}

// Decision (hq:feed_service_exclude_19zf): while Tree Farm runs, CivitaiOfficial posts almost nothing but
// trees, so it is left out of the follow list the feed is asked with, and no top-up runs. If you are
// removing this, that account's followers go back to Followed pages the hydrate empties.
func TestServeInfiniteFollowedDropsOfficialDuringEvent(t *testing.T) {
	serve := func(t *testing.T, follows []int, answers map[string]feedsvc.Answer, rows ...RawImage) (*infFixture, map[string]any) {
		t.Helper()
		f := newInfFixture(t)
		f.deps.Sources.(*fakeV1Sources).follows = map[int][]int{9: follows}
		f.deps.ServeFeedHydrateEmpty = true
		f.deps.Now = func() time.Time { return treeFarmEndsAt.Add(-time.Minute) }
		f.feed.answers = answers
		f.rows = rows
		j, _, _, err := serveInf(t, f, map[string]any{"followed": true, "sort": "Newest", "limit": num("2")},
			InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 9}, ViewerUsername: "nine"})
		if err != nil {
			t.Fatalf("serve: %v (queries %v)", err, f.feed.queries)
		}
		return f, j
	}

	t.Run("the feed is asked without CivitaiOfficial, in one call", func(t *testing.T) {
		const q = "levels=1&excludedTags=9901&userIds=5&excludePoi=1&viewerId=9&sort=newest&limit=2"
		f, j := serve(t, []int{officialUserID, 5}, map[string]feedsvc.Answer{
			q: {Status: 200, IDs: []int{12}, NextCursor: "1700000000000|12"},
		}, infRow(12, 100))
		if !reflect.DeepEqual(f.feed.queries, []string{q}) {
			t.Fatalf("feed queries = %v, want [%s]", f.feed.queries, q)
		}
		if got := itemIDs(j); !reflect.DeepEqual(got, []float64{12}) {
			t.Fatalf("ids %v, want [12]", got)
		}
	})

	t.Run("following only CivitaiOfficial is an empty page", func(t *testing.T) {
		f, j := serve(t, []int{officialUserID}, map[string]feedsvc.Answer{})
		if len(f.feed.queries) != 0 {
			t.Fatalf("feed queries = %v, want none", f.feed.queries)
		}
		if got := itemIDs(j); len(got) != 0 {
			t.Fatalf("ids %v, want an empty page", got)
		}
	})
}
