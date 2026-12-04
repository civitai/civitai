package hydrate

import (
	"context"
	"reflect"
	"strconv"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// commentAuthorsSources is a Sources over the given packed cache entries (key:id → value, written with
// sorted keys) and a replica that answers nothing, recording what it is asked.
func commentAuthorsSources(t *testing.T, entries map[string]map[string]any) (*Sources, *testkit.DB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range entries {
		rdb.SetString(pageNS+k, packValue(t, v))
	}
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"id"}), nil
	}}}}
	return &Sources{Packed: &PackedReader{Redis: rdb, Prefix: pageNS}, Replica: db}, db
}

func key(prefix string, id int) string { return prefix + ":" + strconv.Itoa(id) }

// The comment's author: the picture with its server-owned metadata keys stripped (a new object, the
// rest in order), the equipped cosmetics that have a record and are not a sidebar background, in the
// cached order, each record's five keys in Node's order (a key the record lacks undefined), and a
// fresh array of fresh entries on every call around the shared `data` values.
func TestCommentAuthors(t *testing.T) {
	s, db := commentAuthorsSources(t, map[string]map[string]any{
		key(KeyProfilePictures, 2): {"id": 9102, "userId": 2, "metadata": map[string]any{"a": 1, "ruleId": "r", "storedEtag": "e", "z": 2}},
		key(KeyProfilePictures, 3): {"userId": 3, "notFound": true},
		key(KeyUserCosmetics, 2): {"userId": 2, "cosmetics": []any{
			map[string]any{"cosmeticId": 502, "data": nil},
			map[string]any{"cosmeticId": 501, "data": map[string]any{"v": 1}},
			map[string]any{"cosmeticId": 599},
			map[string]any{"cosmeticId": 503},
		}},
		key(KeyUserCosmetics, 3): {"userId": 3, "notFound": true},
		key(KeyCosmetics, 501):   {"id": 501, "name": "Gold", "type": "Badge", "data": map[string]any{}, "source": "Trophy", "flags": 0},
		key(KeyCosmetics, 502):   {"id": 502, "name": "Side", "type": "SidebarBackground", "data": nil, "source": "Purchase"},
		key(KeyCosmetics, 503):   {"id": 503, "name": "Plate", "type": "NamePlate", "data": nil},
		key(KeyCosmetics, 599):   {"id": 599, "notFound": true},
	})
	got, err := s.CommentAuthors(context.Background(), []int{2, 3, 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(db.Calls) != 0 {
		t.Errorf("replica reads %v, want none (every entry cached)", db.Calls)
	}
	if _, ok := got[3]; ok || len(got) != 1 {
		t.Fatalf("authors %v: want user 2 only (user 3 has neither)", got)
	}
	a := got[2]
	pic, _ := a.ProfilePicture().(superjson.Object)
	md, _ := pic.Get("metadata")
	if want := (superjson.Object{{Key: "a", Val: int64(1)}, {Key: "z", Val: int64(2)}}); !reflect.DeepEqual(md, want) {
		t.Errorf("picture metadata %v, want %v", md, want)
	}
	first, second := a.Cosmetics(), a.Cosmetics()
	if len(first) != 2 {
		t.Fatalf("cosmetics %v: want 501 and 503", first)
	}
	gold := first[0].(superjson.Object)
	cos, _ := gold.Get("cosmetic")
	keys := make([]string, 0, 5)
	for _, f := range cos.(superjson.Object) {
		keys = append(keys, f.Key)
	}
	if !reflect.DeepEqual(keys, []string{"id", "data", "type", "source", "name"}) {
		t.Errorf("cosmetic keys %v", keys)
	}
	plate, _ := first[1].(superjson.Object).Get("cosmetic")
	if src, _ := plate.(superjson.Object).Get("source"); src != (superjson.Undefined{}) {
		t.Errorf("a record without source: %v, want undefined", src)
	}
	if d, _ := first[1].(superjson.Object).Get("data"); d != (superjson.Undefined{}) {
		t.Errorf("an equipped entry without data: %v, want undefined", d)
	}
	// New arrays and entries per call, the same data instances inside (the empty one given its own).
	if &first[0] == &second[0] {
		t.Error("Cosmetics returned the same array twice")
	}
	d1, _ := cos.(superjson.Object).Get("data")
	cos2, _ := second[0].(superjson.Object).Get("cosmetic")
	d2, _ := cos2.(superjson.Object).Get("data")
	o1, o2 := d1.(superjson.Object), d2.(superjson.Object)
	if len(o1) != 0 || cap(o1) == 0 || cap(o2) == 0 || &o1[:1][0] != &o2[:1][0] {
		t.Errorf("the record's empty data is not one instance with an identity: %#v %#v", o1, o2)
	}
}

// A user-cosmetics miss is handed back (its lookup reads the primary); a cosmetic record the cache does
// not hold is read from the replica.
func TestCommentAuthorsMisses(t *testing.T) {
	s, _ := commentAuthorsSources(t, map[string]map[string]any{
		key(KeyProfilePictures, 2): {"userId": 2, "notFound": true},
	})
	if _, err := s.CommentAuthors(context.Background(), []int{2}); fallback.Reason(err) != "user-cosmetics-miss" {
		t.Errorf("user-cosmetics miss: %v", err)
	}
	s, db := commentAuthorsSources(t, map[string]map[string]any{
		key(KeyProfilePictures, 2): {"userId": 2, "notFound": true},
		key(KeyUserCosmetics, 2):   {"userId": 2, "cosmetics": []any{map[string]any{"cosmeticId": 501, "data": nil}}},
	})
	got, err := s.CommentAuthors(context.Background(), []int{2})
	if err != nil {
		t.Fatal(err)
	}
	if len(db.Calls) != 1 || len(got) != 0 {
		t.Errorf("cosmetic record miss: replica calls %v, authors %v; want one read finding nothing", db.Calls, got)
	}
}
