package feed

import (
	"errors"
	"net/http"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// v1PrimaryUsers is the primary (dbWrite) answering findUnique({ where: { username } }) from users;
// fail makes every read fail.
func v1PrimaryUsers(users map[string]int, fail bool) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "User" WHERE username = $1`, Rows: func(args []any) (*testkit.Rows, error) {
		if fail {
			return nil, errors.New("primary down")
		}
		if id, ok := users[args[0].(string)]; ok {
			return testkit.NewRows([]string{"id"}, []any{id}), nil
		}
		return testkit.NewRows([]string{"id"}), nil
	}}}}
}

// FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS (V1Deps.Primary): a `username` the replica misses is read on the
// primary, as Node reads dbWrite next. Feed path (findUserIdByUsername, image.service.ts): a user there
// is the creator scope; none is getImagesFromFeedServiceForRest's empty page ("An unknown username is
// an empty page, not a 404"), before the feed is asked. Legacy path (getAllImagesUncaptured): none is
// throwNotFoundError('User not found'), handleEndpointError's `{"message":"User not found"}` 404 under
// noStore. Without the primary every miss is `v1-username-miss`, as before. Red before the change:
// every replica miss was `v1-username-miss`.
func TestServeV1UsernameMissOnThePrimary(t *testing.T) {
	type observed []string
	setup := func(primary *testkit.DB) (*v1Fixture, *observed) {
		f := newV1Fixture([]RawImage{row(10, 100, "image", "a", 1, "")})
		f.src.usernames = map[string]int{"alice": 5}
		var seen observed
		if primary != nil {
			f.deps.Primary = primary
			f.deps.ObserveUsernameMiss = func(o string) { seen = append(seen, o) }
		}
		return f, &seen
	}

	t.Run("feed path: a user only the primary has is the creator scope", func(t *testing.T) {
		primary := v1PrimaryUsers(map[string]int{"bob": 7}, false)
		f, seen := setup(primary)
		if _, err := serveV1(t, f, "username=bob", nil); err != nil {
			t.Fatal(err)
		}
		if q := f.feed.queries[0]; q != "levels=1&excludedTags=5&userIds=7&excludeMinor=1&excludePoi=1&sort=reactions&limit=100" {
			t.Fatalf("feed query = %s", q)
		}
		if len(primary.Calls) != 1 || len(*seen) != 1 || (*seen)[0] != UsernameMissFound {
			t.Fatalf("primary reads %d, observed %v; want 1 [found]", len(primary.Calls), *seen)
		}
	})
	t.Run("feed path: on neither, the empty page, the feed never asked", func(t *testing.T) {
		f, seen := setup(v1PrimaryUsers(nil, false))
		got, err := serveV1(t, f, "username=nobody", nil)
		if err != nil || got != `{"items":[],"metadata":{}}` {
			t.Fatalf("body %s err %v, want the empty page", got, err)
		}
		if len(f.feed.queries) != 0 || len(*seen) != 1 || (*seen)[0] != UsernameMissEmpty {
			t.Fatalf("feed queries %v, observed %v; want none and [empty]", f.feed.queries, *seen)
		}
	})
	t.Run("feed path, paged: the empty page keeps the paging metadata", func(t *testing.T) {
		f, _ := setup(v1PrimaryUsers(nil, false))
		got, err := serveV1(t, f, "username=nobody&page=2&limit=5", nil)
		if err != nil || got != `{"items":[],"metadata":{"currentPage":2,"pageSize":5}}` {
			t.Fatalf("body %s err %v", got, err)
		}
	})
	t.Run("legacy path: on neither, the 404", func(t *testing.T) {
		f, seen := setup(v1PrimaryUsers(nil, false))
		_, err := serveV1(t, f, "ids=10&username=nobody", nil)
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.V1ImagesUserNotFound || a.Status != http.StatusNotFound ||
			string(a.Body) != `{"message":"User not found"}` || a.CacheControl != "no-store, max-age=0" ||
			fallback.Reason(err) != "v1-username-miss" {
			t.Fatalf("answer %+v (%v), want the 404 over v1-username-miss", a, err)
		}
		if len(f.hq) != 0 || len(*seen) != 1 || (*seen)[0] != UsernameMissNotFound {
			t.Fatalf("page queries %d, observed %v; want none and [not-found]", len(f.hq), *seen)
		}
	})
	t.Run("legacy path: a user only the primary has is the target", func(t *testing.T) {
		f, _ := setup(v1PrimaryUsers(map[string]int{"bob": 7}, false))
		if _, err := serveV1(t, f, "ids=10&username=bob", nil); err != nil {
			t.Fatal(err)
		}
		if f.hq[0].TargetUserID != 7 {
			t.Fatalf("target user %d, want 7", f.hq[0].TargetUserID)
		}
	})
	t.Run("a failed primary read: handed back", func(t *testing.T) {
		f, seen := setup(v1PrimaryUsers(nil, true))
		for _, q := range []string{"username=bob", "ids=10&username=bob"} {
			if _, err := serveV1(t, f, q, nil); fallback.Reason(err) != "v1-username-miss-failed" {
				t.Fatalf("%s: %v, want v1-username-miss-failed", q, err)
			}
		}
		if len(*seen) != 2 || (*seen)[0] != UsernameMissFailed {
			t.Fatalf("observed %v, want [failed failed]", *seen)
		}
	})
	t.Run("no primary (switch off): v1-username-miss, as before", func(t *testing.T) {
		f, _ := setup(nil)
		for _, q := range []string{"username=bob", "ids=10&username=bob"} {
			_, err := serveV1(t, f, q, nil)
			if _, answered := nodeanswer.From(err); fallback.Reason(err) != "v1-username-miss" || answered {
				t.Fatalf("%s: %v, want the plain v1-username-miss", q, err)
			}
		}
	})
	t.Run("a replica hit never reads the primary", func(t *testing.T) {
		primary := v1PrimaryUsers(nil, false)
		f, _ := setup(primary)
		if _, err := serveV1(t, f, "username=alice", nil); err != nil {
			t.Fatal(err)
		}
		if len(primary.Calls) != 0 {
			t.Fatalf("primary reads %d, want 0", len(primary.Calls))
		}
	})
}

// The outcome labels are literals, seeded in this order.
func TestUsernameMissOutcomes(t *testing.T) {
	want := []string{"found", "empty", "not-found", "failed"}
	if len(UsernameMissOutcomes) != len(want) {
		t.Fatalf("outcomes %v, want %v", UsernameMissOutcomes, want)
	}
	for i := range want {
		if UsernameMissOutcomes[i] != want[i] {
			t.Fatalf("outcomes %v, want %v", UsernameMissOutcomes, want)
		}
	}
}
