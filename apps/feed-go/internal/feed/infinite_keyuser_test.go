package feed

import (
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// keyUserID is the user of a narrow-scope API key in these tests: an id no limit, level or fixture id
// can equal, so every bind of it is one the request made for that user.
const keyUserID = 4242

// keyUser is InfiniteRequest.KeyUser for keyUserID with the `music` flag on.
func keyUser() *Viewer { return &Viewer{ID: keyUserID, CanSeeSongs: true} }

// countArg is how many of args are the int v.
func countArg(args []any, v int) int {
	n := 0
	for _, a := range args {
		if x, ok := a.(int); ok && x == v {
			n++
		}
	}
	return n
}

// An API key with neither the owner's nor the moderator's view (credentialViews) reads image.getInfinite
// as its user (`ctx.user`) wherever getInfiniteImagesHandler and getAllImages read `user?.id`, and as
// nobody wherever they read feedViewer's owner id (src/server/services/image.service.ts feedViewer,
// getAllImagesUncaptured). Here, the Postgres page of `reactions`:
//   - the reaction clause binds the user (`userId && reactions?.length`, `ir."userId" = ${userId}`), and
//     nothing else does: the owner carve-outs (blockedMediaListConditions, the minor, POI, availability
//     and restricted terms) bind no owner, so the user's id is bound exactly once;
//   - songsHiddenSql reads canSeeSongs(user, isModerator): the user's flag is on, so no audio clause;
//   - the hydrate reads the user's reactions and tag votes (`userId`), and Model3D visibility as no owner.
//
// The control is the same request as a session of the same user, whose owner terms bind the id too.
func TestServeInfiniteKeyUserReactions(t *testing.T) {
	run := func(req InfiniteRequest) *infFixture {
		t.Helper()
		f := newInfFixture(t)
		f.rows = []RawImage{infRow(31, 702)}
		if _, _, _, err := serveInf(t, f, map[string]any{"reactions": []any{"Like"}}, req); err != nil {
			t.Fatalf("%+v: %v", req, err)
		}
		if len(f.feed.queries) != 0 || len(f.sql) != 1 {
			t.Fatalf("%+v: feed %v, sql %d, want the Postgres page alone", req, f.feed.queries, len(f.sql))
		}
		return f
	}
	f := run(InfiniteRequest{KeyUser: keyUser()})
	if !strings.Contains(f.sql[0], `ir."userId" = $`) {
		t.Fatalf("key user: no reaction clause: %s", f.sql[0])
	}
	if got := countArg(f.sqlArgs[0], keyUserID); got != 1 {
		t.Fatalf("key user: the user is bound %d times, want 1 (the reaction clause only): %v", got, f.sqlArgs[0])
	}
	if strings.Contains(f.sql[0], `i."type" != 'audio'`) {
		t.Fatalf("key user with the music flag: an audio clause: %s", f.sql[0])
	}
	if f.hydrator.req.ViewerID != keyUserID {
		t.Fatalf("key user: hydrate viewer %d, want %d (reactions and tag votes are the user's)", f.hydrator.req.ViewerID, keyUserID)
	}
	// Control: the session of the same user binds the id in its owner terms too.
	ctl := run(InfiniteRequest{Viewer: keyUser()})
	if got := countArg(ctl.sqlArgs[0], keyUserID); got < 2 {
		t.Fatalf("session control: the user is bound %d times, want the reaction clause and the owner terms", got)
	}
}

// `hidden` reads the key user's Hide engagements (getAllImagesUncaptured: `hidden && userId`), where a
// signed-out request is Node's 401 (handed back here).
func TestServeInfiniteKeyUserHidden(t *testing.T) {
	f := newInfFixture(t)
	src := &hiddenSources{fakeV1Sources: f.deps.Sources.(*fakeV1Sources), hidden: map[int][]int{keyUserID: {31}}}
	f.deps.Sources = src
	f.rows = []RawImage{infRow(31, 702)}
	if _, _, err := serveInfWith(t, f, InfinitePorts{Hidden: true}, map[string]any{"hidden": true}, InfiniteRequest{KeyUser: keyUser()}); err != nil {
		t.Fatalf("hidden: %v", err)
	}
	if !reflect.DeepEqual(src.asked, []int{keyUserID}) {
		t.Fatalf("hidden lookups %v, want [%d]", src.asked, keyUserID)
	}
}

// A collection's read permission is the key user's (getUserCollectionPermissionsById({ userId,
// isModerator })), so the user's own private collection is readable; its items' status carve-out is
// the owner's (`ci."addedById" = ${ownerId}`), which a key user is not, so it binds nobody.
func TestServeInfiniteKeyUserCollection(t *testing.T) {
	f := newInfFixture(t)
	src := f.deps.Sources.(*fakeV1Sources)
	src.collections = map[int]hydrate.CollectionPermission{300: {Read: "Private", OwnerID: keyUserID}}
	f.rows = []RawImage{infRow(31, 702)}
	j, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("300")}, InfiniteRequest{KeyUser: keyUser()})
	if err != nil {
		t.Fatalf("collection: %v", err)
	}
	if !reflect.DeepEqual(src.collectionsAsked, [][2]int{{300, keyUserID}}) {
		t.Fatalf("permission reads %v, want [[300 %d]]", src.collectionsAsked, keyUserID)
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{31}) || len(f.sql) != 1 {
		t.Fatalf("items %v, sql %d; want [31] from one page query", got, len(f.sql))
	}
	if strings.Contains(f.sql[0], `ci."addedById" = $`) || countArg(f.sqlArgs[0], keyUserID) != 0 {
		t.Fatalf("the owner's status carve-out was bound for a key user: %s %v", f.sql[0], f.sqlArgs[0])
	}
}

// `followed` reads the key user's follow list (getAllImagesIndex's currentUserId, `user?.id`), and the
// feed query names the user as its viewer beside `excludePoi` (feed-shadow.service.ts: `viewerId`
// from currentUserId). What is pinned is the query sent: the fake feed answers any query it was not
// given with a 400, the `feed-status` hand-back, which is not under test here.
func TestServeInfiniteKeyUserFeedQuery(t *testing.T) {
	f := newInfFixture(t)
	src := f.deps.Sources.(*fakeV1Sources)
	src.follows = map[int][]int{keyUserID: {5}}
	if _, _, _, err := serveInf(t, f, map[string]any{"followed": true, "disablePoi": true}, InfiniteRequest{KeyUser: keyUser()}); err != nil && fallback.Reason(err) != "feed-status" {
		t.Fatalf("followed: %v", err)
	}
	if !reflect.DeepEqual(src.followsAsked, []int{keyUserID}) {
		t.Fatalf("follow reads %v, want [%d]", src.followsAsked, keyUserID)
	}
	if len(f.feed.queries) != 1 || !strings.Contains(f.feed.queries[0], "userIds=5") ||
		!strings.Contains(f.feed.queries[0], "viewerId=4242") {
		t.Fatalf("feed queries %v, want one naming the follows (userIds=5) and the viewer (viewerId=4242)", f.feed.queries)
	}
}

// `publishedOnly` beside the key user's own `userId` is kept (`unhatted.userId !== user?.id` is false),
// so it routes the request to Postgres; beside another creator's it is withdrawn and the feed is asked
// (the fake feed's 400 for a query it was not given, `feed-status`, is not under test).
func TestServeInfiniteKeyUserPublishedOnly(t *testing.T) {
	for _, c := range []struct {
		name       string
		userID     string
		sql, feeds int
	}{
		{"own creator scope", "4242", 1, 0},
		{"another creator", "5", 0, 1},
	} {
		f := newInfFixture(t)
		f.rows = []RawImage{infRow(31, 702)}
		if _, _, err := serveInfWith(t, f, InfinitePorts{PublishedOnly: true},
			map[string]any{"userId": num(c.userID), "publishedOnly": true}, InfiniteRequest{KeyUser: keyUser()}); err != nil && fallback.Reason(err) != "feed-status" {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(f.sql) != c.sql || len(f.feed.queries) != c.feeds {
			t.Fatalf("%s: sql %d, feed %d; want %d, %d", c.name, len(f.sql), len(f.feed.queries), c.sql, c.feeds)
		}
	}
}

// A Hat Turf key on the main feed asks the turf flags and the event engine for a signed-in user
// (getHatTurfFeedEvent(user?.id)), a key user too: handed back as for a session.
func TestServeInfiniteKeyUserHatTurf(t *testing.T) {
	f := newInfFixture(t)
	_, _, err := serveInfWith(t, f, InfinitePorts{HatTurfIgnored: true}, map[string]any{"hideWornHats": true, "limit": num("3")},
		InfiniteRequest{KeyUser: keyUser()})
	if got := fallback.Reason(err); got != "infinite-hat-turf" || len(f.feed.queries) != 0 {
		t.Fatalf("reason %q, feed %v; want infinite-hat-turf before the feed", got, f.feed.queries)
	}
}

// An invariant guard (green before the change too: a key user then read as signed out): the gallery
// gates are the owner's (galleryOwnerId: the user only on a session or a full-access key), so a model
// restricted to its owner withholds its version from that owner's narrow-scope key.
func TestServeInfiniteKeyUserIsNoGalleryOwner(t *testing.T) {
	f := newInfFixture(t)
	f.models[50], f.poi[50] = "", true // owner-only, owned by user 1
	j, _, _, err := serveInf(t, f, map[string]any{"modelVersionId": num("60")}, InfiniteRequest{KeyUser: &Viewer{ID: 1}})
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(j); len(got) != 0 || len(f.sql) != 0 || len(f.feed.queries) != 0 {
		t.Fatalf("items %v, sql %d, feed %d; want the handler's empty page", got, len(f.sql), len(f.feed.queries))
	}
}

// An invariant guard (green before the change too: a key user then read as signed out): a hub is
// opened for the owner view only (resolveHubForFeed: `userId: asOwner === true ? currentUserId :
// undefined`, `isModerator` feedViewer's), so a key user's hub read names no viewer and only a Public
// hub opens. The control is the same user's session, whose read names them.
func TestServeInfiniteKeyUserHubIsNotTheOwners(t *testing.T) {
	for _, c := range []struct {
		name string
		req  InfiniteRequest
		want []hubAsk
	}{
		{"key user", InfiniteRequest{KeyUser: keyUser()}, []hubAsk{{21, 0, false}}},
		{"session control", InfiniteRequest{Viewer: keyUser()}, []hubAsk{{21, keyUserID, false}}},
	} {
		f := newInfFixture(t)
		hubs := &fakeHubs{hubs: map[int]*HubRow{}}
		f.deps.Hubs = hubs
		if _, _, err := serveInfWith(t, f, InfinitePorts{HubID: true}, map[string]any{"hubId": num("21")}, c.req); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if !reflect.DeepEqual(hubs.asked, c.want) {
			t.Fatalf("%s: hub reads %v, want %v", c.name, hubs.asked, c.want)
		}
	}
}
