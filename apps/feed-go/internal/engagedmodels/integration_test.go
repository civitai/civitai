//go:build integration

package engagedmodels

// The two statements (EngagementSQL, ReviewSQL) against a real Postgres: the viewer's rows only, the
// input's models only, recommended reviews only, the enum read back as its text, a duplicate id bound
// twice, and an id outside the rows (0, a negative) bound and matching nothing. Ids live in
// 4_133_000..4_133_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture: viewer 4133901 engaged 4133001 (Favorite), 4133002 (Hide), 4133003 (Notify), 4133004
// (Mute, not asked for); recommended 4133001 under two versions and 4133005; reviewed 4133002 without
// recommending it. Viewer 4133902 engaged and recommended 4133001 (never in 4133901's answer).
func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "ModelEngagement" WHERE "userId" BETWEEN 4133000 AND 4133999;
		DELETE FROM "ResourceReview" WHERE id BETWEEN 4133000 AND 4133999;
		INSERT INTO "ModelEngagement" ("userId", "modelId", type) VALUES
		  (4133901, 4133001, 'Favorite'), (4133901, 4133002, 'Hide'), (4133901, 4133003, 'Notify'),
		  (4133901, 4133004, 'Mute'), (4133902, 4133001, 'Favorite');
		INSERT INTO "ResourceReview" (id, "modelId", "modelVersionId", rating, recommended, "userId") VALUES
		  (4133101, 4133001, 4133201, 5, true, 4133901),
		  (4133102, 4133001, 4133202, 5, true, 4133901),
		  (4133103, 4133005, 4133203, 5, true, 4133901),
		  (4133104, 4133002, 4133204, 1, false, 4133901),
		  (4133105, 4133001, 4133205, 5, true, 4133902);
	`)
	ctx := integtest.Ctx(t)
	ids := []int{4133003, 4133001, 4133002, 4133005, 4133001, 0, -7}
	got, err := Serve(ctx, &Deps{Replica: Unprepared(pool)}, 4133901, ids)
	if err != nil {
		t.Fatal(err)
	}
	// Row order is the plan's (the statements have no ORDER BY, as Node's), so compare as sets per key.
	sets := map[string]map[float64]int{}
	keys := make([]string, 0, len(got))
	for _, f := range got {
		keys = append(keys, f.Key)
		m := map[float64]int{}
		for _, v := range f.Val.([]any) {
			m[v.(float64)]++
		}
		sets[f.Key] = m
	}
	want := map[string]map[float64]int{
		"Favorite":    {4133001: 1},
		"Hide":        {4133002: 1},
		"Notify":      {4133003: 1},
		"Recommended": {4133001: 2, 4133005: 1},
	}
	if len(sets) != len(want) || keys[len(keys)-1] != "Recommended" {
		t.Fatalf("keys %v, want Favorite, Hide, Notify (any order) then Recommended", keys)
	}
	for k, w := range want {
		if len(sets[k]) != len(w) {
			t.Errorf("%s: %v, want %v", k, sets[k], w)
			continue
		}
		for id, n := range w {
			if sets[k][id] != n {
				t.Errorf("%s: %v, want %v", k, sets[k], w)
			}
		}
	}

	// Nothing engaged: Recommended alone, empty.
	got, err = Serve(ctx, &Deps{Replica: Unprepared(pool)}, 4133903, []int{4133001})
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil {
		t.Fatal(err)
	}
	if string(b.Bytes()) != `{"json":{"Recommended":[]}}` {
		t.Errorf("a viewer without rows: %s", b.Bytes())
	}
}
