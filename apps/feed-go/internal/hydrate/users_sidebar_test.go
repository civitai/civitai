package hydrate

import (
	"context"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// equippedIDs is each wire entry's cosmeticId, in order.
func equippedIDs(t *testing.T, list []any) []int64 {
	t.Helper()
	ids := make([]int64, 0, len(list))
	for _, item := range list {
		o, ok := item.(superjson.Object)
		if !ok {
			t.Fatalf("entry %#v is not an object", item)
		}
		id, _ := o.Get("cosmeticId")
		ids = append(ids, id.(int64))
	}
	return ids
}

// getCosmeticsForUsers (src/server/services/user.service.ts) drops an equipped entry whose record is a
// SidebarBackground (`.filter((y) => y.cosmetic?.type !== CosmeticType.SidebarBackground)`): only the
// profile page draws one. An entry with no record at all stays (its `cosmetic` is undefined), and a
// user who wears only a sidebar background gets an empty array.
func TestJoinUserCosmeticsDropsSidebarBackground(t *testing.T) {
	records := map[int]superjson.Object{
		301: {{Key: "id", Val: int64(301)}, {Key: "type", Val: "Badge"}},
		303: {{Key: "id", Val: int64(303)}, {Key: "type", Val: "SidebarBackground"}},
		304: {{Key: "id", Val: int64(304)}, {Key: "type", Val: "NamePlate"}},
	}
	got := joinUserCosmetics(map[int][]equippedCosmetic{
		1: {{cosmeticID: 301}, {cosmeticID: 303}, {cosmeticID: 399}, {cosmeticID: 304}},
		2: {{cosmeticID: 303}},
	}, records)
	if ids := equippedIDs(t, got[1]); !reflect.DeepEqual(ids, []int64{301, 399, 304}) {
		t.Errorf("user 1 cosmetics %v, want [301 399 304]", ids)
	}
	if c, _ := got[1][1].(superjson.Object).Get("cosmetic"); c != (superjson.Undefined{}) {
		t.Errorf("unrecorded 399's cosmetic %#v, want undefined", c)
	}
	list, ok := got[2]
	if !ok || list == nil || len(list) != 0 {
		t.Errorf("user 2 cosmetics %#v (present %v), want an empty array", list, ok)
	}
}

// The same rule through a model page (model.getAll's user.cosmetics): the owner's equipped sidebar
// background is not in the page's user cosmetics.
func TestModelPageUserCosmeticsLeaveOutSidebarBackground(t *testing.T) {
	f := fullModelFixture(t)
	f.put(t, KeyUserCosmetics, 1001, map[string]any{"cosmetics": []any{
		map[string]any{"cosmeticId": 303, "data": nil},
		map[string]any{"cosmeticId": 301, "data": nil},
	}})
	f.put(t, KeyCosmetics, 303, map[string]any{"id": 303, "name": "Aurora", "type": "SidebarBackground", "data": map[string]any{"url": "s"}, "source": "Claim"})
	p, err := f.sources().ModelPage(context.Background(), modelPageRequest())
	if err != nil {
		t.Fatalf("ModelPage: %v", err)
	}
	if ids := equippedIDs(t, p.UserCosmetics[1001]); !reflect.DeepEqual(ids, []int64{301}) {
		t.Errorf("owner cosmetics %v, want [301] (the sidebar background left out)", ids)
	}
}
