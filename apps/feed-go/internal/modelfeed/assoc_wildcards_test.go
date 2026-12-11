package modelfeed

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// fakeWildcardSets answers VisibleSystemWildcardVersions from visible, recording each call as
// "<ids> sfw=<sfwOnly>".
type fakeWildcardSets struct {
	visible map[int]bool
	err     error
	calls   []string
}

func (f *fakeWildcardSets) VisibleSystemWildcardVersions(_ context.Context, ids []int, sfwOnly bool) (map[int]bool, error) {
	f.calls = append(f.calls, fmt.Sprintf("%v sfw=%v", ids, sfwOnly))
	if f.err != nil {
		return nil, f.err
	}
	out := map[int]bool{}
	for _, id := range ids {
		if f.visible[id] {
			out[id] = true
		}
	}
	return out, nil
}

// wildcardCard is a shown card of model type typ whose version is versionID.
func wildcardCard(typ string, versionID int) *assocCard {
	return &assocCard{it: &feedItem{row: &modelRow{Type: typ}, versionID: versionID}}
}

func flagOf(on bool, err error) func(context.Context) (bool, error) {
	return func(context.Context) (bool, error) { return on, err }
}

// resolveWildcards: with the flag on, one read over the shown Wildcards versions (each once, in card
// order) with the request's sfwOnly, and a card generates exactly when its version is visible; with
// it off, nothing is read and none generates; a card that was marked as generating is reset.
func TestResolveWildcards(t *testing.T) {
	cards := func() []*assocCard {
		return []*assocCard{wildcardCard("Wildcards", 61), wildcardCard("Wildcards", 62), wildcardCard("Wildcards", 61)}
	}
	for _, c := range []struct {
		name      string
		flag      bool
		green     bool
		visible   map[int]bool
		want      []bool
		wantCalls []string
	}{
		{"flag on", true, false, map[int]bool{61: true}, []bool{true, false, true}, []string{"[61 62] sfw=false"}},
		{"flag on, green", true, true, map[int]bool{62: true}, []bool{false, true, false}, []string{"[61 62] sfw=true"}},
		{"flag off", false, false, map[int]bool{61: true, 62: true}, []bool{false, false, false}, nil},
	} {
		sets := &fakeWildcardSets{visible: c.visible}
		cs := cards()
		for _, card := range cs {
			card.canGenerate = true // a stale true is never kept
		}
		err := resolveWildcards(context.Background(), &AssocDeps{WildcardSets: sets}, cs, AssocRequest{Wildcards: flagOf(c.flag, nil), Green: c.green})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		got := make([]bool, len(cs))
		for i, card := range cs {
			got[i] = card.canGenerate
		}
		if !reflect.DeepEqual(got, c.want) || !reflect.DeepEqual(sets.calls, c.wantCalls) {
			t.Errorf("%s: canGenerate %v, calls %v; want %v, %v", c.name, got, sets.calls, c.want, c.wantCalls)
		}
	}
}

// What resolveWildcards cannot decide is the `model-assoc-wildcards` hand-back: no flag reader, no set
// reader, a failed flag read (Node then answers the flag's static availability). A failed set read is
// returned as it is (Node's read throws). No Wildcards card reads nothing, whatever is configured.
func TestResolveWildcardsHandBacks(t *testing.T) {
	cards := []*assocCard{wildcardCard("Wildcards", 61)}
	sets := &fakeWildcardSets{}
	for _, c := range []struct {
		name string
		deps *AssocDeps
		req  AssocRequest
	}{
		{"no flag reader", &AssocDeps{WildcardSets: sets}, AssocRequest{}},
		{"no set reader", &AssocDeps{}, AssocRequest{Wildcards: flagOf(true, nil)}},
		{"flag read failed", &AssocDeps{WildcardSets: sets}, AssocRequest{Wildcards: flagOf(false, errors.New("flipt down"))}},
	} {
		err := resolveWildcards(context.Background(), c.deps, cards, c.req)
		if got := fallback.Reason(err); got != "model-assoc-wildcards" {
			t.Errorf("%s: %q (%v), want model-assoc-wildcards", c.name, got, err)
		}
	}
	if len(sets.calls) != 0 {
		t.Errorf("a hand-back read the sets: %v", sets.calls)
	}
	boom := errors.New("replica down")
	err := resolveWildcards(context.Background(), &AssocDeps{WildcardSets: &fakeWildcardSets{err: boom}}, cards, AssocRequest{Wildcards: flagOf(true, nil)})
	if !errors.Is(err, boom) || fallback.Reason(err) != "" {
		t.Errorf("set read failed: %v, want the read's own error", err)
	}
	if err := resolveWildcards(context.Background(), &AssocDeps{}, nil, AssocRequest{}); err != nil {
		t.Errorf("no Wildcards card: %v, want nil", err)
	}
}

// resolveCanGenerate routes a Wildcards card to its own gate only: its standard gate (base model,
// coverage) is never read for it, and the gate rules are not read when only Wildcards cards could
// generate.
func TestResolveCanGenerateWildcardsSkipStandardGate(t *testing.T) {
	cards := []*assocCard{wildcardCard("Wildcards", 61)}
	sets := &fakeWildcardSets{visible: map[int]bool{61: true}}
	d := &AssocDeps{Deps: &Deps{}, WildcardSets: sets} // Gates nil: a read would be gate-rules-unconfigured
	if err := resolveCanGenerate(context.Background(), d, cards, nil, AssocRequest{Wildcards: flagOf(true, nil)}); err != nil {
		t.Fatal(err)
	}
	if !cards[0].canGenerate {
		t.Error("a visible Wildcards version does not generate")
	}
}

// The statement: Node's findMany filter, the version ids bound as one int4 array, `nsfw = false` only
// with sfwOnly. A null version id is skipped.
func TestReplicaWildcardSetsStatement(t *testing.T) {
	var sqls []string
	var binds []any
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "WildcardSet"`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		sqls = append(sqls, sql)
		binds = append(binds, args...)
		return testkit.NewRows([]string{"modelVersionId"}, []any{61}, []any{nil}), nil
	}}}}
	src := &ReplicaWildcardSets{DB: db}
	for _, sfw := range []bool{false, true} {
		got, err := src.VisibleSystemWildcardVersions(context.Background(), []int{61, 62}, sfw)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, map[int]bool{61: true}) {
			t.Errorf("sfw %v: %v, want only 61", sfw, got)
		}
	}
	norm := func(s string) string { return strings.Join(strings.Fields(s), " ") }
	want := `SELECT "modelVersionId" FROM "WildcardSet" WHERE "kind" = 'System'::"WildcardSetKind" AND "modelVersionId" = ANY($1::int[]) AND "isInvalidated" = false AND "usable" = true`
	if len(sqls) != 2 || norm(sqls[0]) != want || norm(sqls[1]) != want+` AND "nsfw" = false` {
		t.Errorf("statements:\n%q\nwant\n%q\nand the same with the nsfw term", sqls, want)
	}
	if !reflect.DeepEqual(binds, []any{[]int{61, 62}, []int{61, 62}}) {
		t.Errorf("binds %v", binds)
	}
	boom := errors.New("down")
	if _, err := (&ReplicaWildcardSets{DB: &testkit.DB{Routes: []testkit.Route{{Match: `FROM "WildcardSet"`, Rows: func([]any) (*testkit.Rows, error) { return nil, boom }}}}}).VisibleSystemWildcardVersions(context.Background(), []int{1}, false); !errors.Is(err, boom) {
		t.Errorf("a failed read: %v", err)
	}
}
