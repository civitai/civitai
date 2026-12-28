package feed

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

var creatorOn = GalleryPorts{Creator: true}

type fakeUsernames map[string]int

// UserIDByUsername matches case-insensitively, as the replica's citext User.username does.
func (f fakeUsernames) UserIDByUsername(_ context.Context, username string) (int, bool, error) {
	for name, id := range f {
		if strings.EqualFold(name, username) {
			return id, true, nil
		}
	}
	return 0, false, nil
}

// Off (the default), the creator scope falls back as before the port. An invariant guard.
func TestGalleryCreatorPortOffFallsBackAsBefore(t *testing.T) {
	for input, want := range map[string]string{`{"userId":5}`: "input-userId", `{"username":"alice"}`: "input-username"} {
		if _, err := ParseGallery(parseObj(t, input), GalleryPorts{}); fallback.Reason(err) != want {
			t.Errorf("%s off: %v, want %s", input, err, want)
		}
	}
}

// On, `userId` is a positive int4 integer (0 is gallery-user-zero) and `username` usernameSchema's.
func TestParseGalleryCreator(t *testing.T) {
	in, err := ParseGallery(parseObj(t, `{"userId":2115901,"username":"alice_2"}`), creatorOn)
	if err != nil || in.UserID != 2115901 || in.Username != "alice_2" {
		t.Fatalf("creator: %+v, %v", in, err)
	}
	for input, want := range map[string]string{
		`{"userId":0}`:           "gallery-user-zero",
		`{"userId":-1}`:          "input-invalid",
		`{"userId":1.5}`:         "input-invalid",
		`{"username":"a b"}`:     "input-invalid",
		`{"username":5}`:         "input-invalid",
		`{"userId":5,"ids":[1]}`: "input-ids",
	} {
		if _, err := ParseGallery(parseObj(t, input), creatorOn); fallback.Reason(err) != want {
			t.Errorf("%s: %v, want %s", input, err, want)
		}
	}
}

// The feed path sends the creator as `userIds`: the userId as sent, or the id a username resolves to.
// A username the replica does not hold, or no lookup configured, falls back before any feed call.
func TestServeGalleryCreatorFeedQuery(t *testing.T) {
	serve := func(input string, names UsernameLookup) ([]string, error) {
		t.Helper()
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Model3Ds: model3dServed5, Feed: feed, Usernames: names, Config: Config{ImageIndexFeed: true, LazyPostImages: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, input), creatorOn)
		if err != nil {
			t.Fatalf("%s: parse: %v", input, err)
		}
		_, err = Serve(context.Background(), d, Request{Input: in})
		return feed.queries, err
	}
	names := fakeUsernames{"alice": 2115902}
	for _, c := range []struct {
		input, want string
	}{
		{`{"model3dId":5,"limit":10,"userId":2115901}`, "&userIds=2115901&"},
		{`{"model3dId":5,"limit":10,"username":"alice"}`, "&userIds=2115902&"},
		{`{"model3dId":5,"limit":10,"userId":2115901,"username":"alice"}`, "&userIds=2115901&"},
	} {
		queries, err := serve(c.input, names)
		if fallback.Reason(err) != "feed-status" || len(queries) != 1 || !strings.Contains(queries[0], c.want) {
			t.Errorf("%s: err %v, queries %v, want one call carrying %s", c.input, err, queries, c.want)
		}
	}
	if queries, err := serve(`{"model3dId":5,"limit":10,"username":"nobody"}`, names); fallback.Reason(err) != "username-miss" || len(queries) != 0 {
		t.Errorf("unknown username: err %v, queries %v, want username-miss and no call", err, queries)
	}
	if queries, err := serve(`{"model3dId":5,"limit":10,"username":"alice"}`, nil); fallback.Reason(err) != "username-unconfigured" || len(queries) != 0 {
		t.Errorf("no lookup: err %v, queries %v, want username-unconfigured and no call", err, queries)
	}
	// Control: without a creator there is no userIds.
	if queries, _ := serve(`{"model3dId":5,"limit":10}`, names); len(queries) != 1 || strings.Contains(queries[0], "userIds=") {
		t.Errorf("no creator: queries %v, want one call without userIds", queries)
	}
}

// On the Postgres path the page query carries the creator clause.
func TestServeGalleryCreatorPostgresPage(t *testing.T) {
	in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10,"userId":2115901}`), creatorOn)
	if err != nil {
		t.Fatal(err)
	}
	db := &recordingDB{}
	d := &Deps{Model3Ds: model3dServed5, DB: db, Config: Config{}, Now: func() time.Time { return time.Unix(0, 0) }}
	if _, err := Serve(context.Background(), d, Request{Input: in}); err == nil {
		t.Fatal("want the recording DB's error")
	}
	if len(db.sql) != 1 || !strings.Contains(db.sql[0], `i."userId" = $`) || !hasArg(db.args[0], 2115901) {
		t.Fatalf("page query %v args %v: want the creator clause for 2115901", db.sql, db.args)
	}
}

// applyAddonExclusions' own-scope carve-out: on the viewer's own creator scope (their userId, or
// without one their username, case-insensitively) the addons' tags are not excluded on the feed query;
// on another creator's they are.
func TestServeGalleryCreatorOwnScopeAddons(t *testing.T) {
	serve := func(input, viewerUsername string) string {
		t.Helper()
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Model3Ds: model3dServed5, Feed: feed, Usernames: fakeUsernames{"alice": 2115901, "bob": 2115902}, Config: Config{ImageIndexFeed: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, input), creatorOn)
		if err != nil {
			t.Fatalf("%s: %v", input, err)
		}
		_, _ = Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 2115901}, ViewerUsername: viewerUsername})
		if len(feed.queries) != 1 {
			t.Fatalf("%s: queries %v, want one", input, feed.queries)
		}
		return feed.queries[0]
	}
	for _, c := range []struct {
		name, input, username string
		excluded              bool
	}{
		{"own userId", `{"model3dId":5,"limit":10,"browsingLevel":1,"userId":2115901}`, "alice", false},
		{"own username, another case", `{"model3dId":5,"limit":10,"browsingLevel":1,"username":"ALICE"}`, "alice", false},
		{"another creator's userId", `{"model3dId":5,"limit":10,"browsingLevel":1,"userId":2115902}`, "alice", true},
		{"own username beside another userId", `{"model3dId":5,"limit":10,"browsingLevel":1,"userId":2115902,"username":"alice"}`, "alice", true},
		{"no creator scope", `{"model3dId":5,"limit":10,"browsingLevel":1}`, "alice", true},
	} {
		if got := strings.Contains(serve(c.input, c.username), "excludedTags="); got != c.excluded {
			t.Errorf("%s: addon tags excluded %v, want %v", c.name, got, c.excluded)
		}
	}
}
