package feed

import (
	"errors"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// getAllImages reads the version's curated showcase for a prioritizedUserIds request with a
// modelVersionId (getCarouselShowcaseIds, src/server/services/image.service.ts) and, curated, serves
// that list in its order. Not ported: the guard hands a curated version (ShowcaseCurated), an
// uncached entry (ShowcaseUnknown) or a stale one (ShowcaseStale) to Node (DESIGN.md §16.9); a failed
// read is TestServeInfinitePrioritizedShowcaseReadFailure's.
func TestServeInfinitePrioritizedCuratedShowcase(t *testing.T) {
	for _, c := range []struct {
		name     string
		showcase hydrate.Showcase
		want     string
	}{
		{"curated", hydrate.ShowcaseCurated, "prioritized-curated-showcase"},
		{"not cached", hydrate.ShowcaseUnknown, "prioritized-showcase-miss"},
		{"stale", hydrate.ShowcaseStale, "prioritized-showcase-stale"},
	} {
		f := newCarouselFixture(t)
		src := f.deps.Sources.(*fakeV1Sources)
		src.showcase = c.showcase
		_, _, _, err := serveInf(t, f, carouselInput(), InfiniteRequest{})
		if got := fallback.Reason(err); got != c.want {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.want)
		}
		if !reflect.DeepEqual(src.showcaseAsked, [][]int{{60}}) {
			t.Errorf("%s: showcase reads %v, want [[60]]", c.name, src.showcaseAsked)
		}
		if len(f.sql) != 0 {
			t.Errorf("%s: %d page queries before falling back", c.name, len(f.sql))
		}
	}

	// Uncurated: the Postgres page, as before the guard.
	f := newCarouselFixture(t)
	f.rows = []RawImage{infRow(31, 700), infRow(30, 700)}
	j, _, _, err := serveInf(t, f, carouselInput(), InfiniteRequest{})
	if err != nil {
		t.Fatalf("uncurated: %v (%s)", err, fallback.Reason(err))
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{31, 30}) {
		t.Errorf("uncurated: ids %v, want [31 30]", got)
	}
	if src := f.deps.Sources.(*fakeV1Sources); !reflect.DeepEqual(src.showcaseAsked, [][]int{{60}}) {
		t.Errorf("uncurated: showcase reads %v, want [[60]]", src.showcaseAsked)
	}

	// No version: Node reads no showcase (`prioritizedUserIds?.length && modelVersionId`), so neither
	// does this port, curated or not.
	f = newCarouselFixture(t)
	src := f.deps.Sources.(*fakeV1Sources)
	src.showcase = hydrate.ShowcaseCurated
	m := carouselInput()
	delete(m, "modelVersionId")
	m["modelId"] = num("50")
	if _, _, _, err := serveInf(t, f, m, InfiniteRequest{}); fallback.Reason(err) == "prioritized-curated-showcase" {
		t.Fatalf("a model alone fell back on the showcase: %v", err)
	}
	if len(src.showcaseAsked) != 0 {
		t.Errorf("a model alone: showcase reads %v, want none", src.showcaseAsked)
	}

	// Without prioritizedUserIds the version gallery is not the carousel: no read.
	f = newCarouselFixture(t)
	src = f.deps.Sources.(*fakeV1Sources)
	src.showcase = hydrate.ShowcaseCurated
	m = carouselInput()
	delete(m, "prioritizedUserIds")
	_, _, _, _ = serveInf(t, f, m, InfiniteRequest{})
	if len(src.showcaseAsked) != 0 {
		t.Errorf("no prioritizedUserIds: showcase reads %v, want none", src.showcaseAsked)
	}
}

// With the miss computation on, a carousel version with no showcase entry is looked up on the
// replica (hydrate.Sources.VersionShowcase, getVersionShowcaseCache's lookup): no row and the
// carousel is the Postgres page; a row falls back as curated; a failed lookup falls back as
// prioritized-showcase-miss-failed.
func TestServeInfinitePrioritizedShowcaseMissComputed(t *testing.T) {
	for _, c := range []struct {
		name    string
		curated bool
		fail    error
		want    string
	}{
		{"no row", false, nil, ""},
		{"a row", true, nil, "prioritized-curated-showcase"},
		{"the lookup fails", false, errors.New("replica down"), "prioritized-showcase-miss-failed"},
	} {
		var bound [][]int
		db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ModelVersionShowcaseItem" WHERE "modelVersionId" = ANY($1::int[])`,
			Rows: func(args []any) (*testkit.Rows, error) {
				ids, _ := args[0].([]int)
				bound = append(bound, ids)
				if c.fail != nil {
					return nil, c.fail
				}
				if c.curated {
					return testkit.NewRows([]string{"?column?"}, []any{int32(1)}), nil
				}
				return testkit.NewRows([]string{"?column?"}), nil
			}}}}
		f := newCarouselFixture(t)
		f.rows = []RawImage{infRow(31, 700), infRow(30, 700)}
		src := f.deps.Sources.(*fakeV1Sources)
		// The cache holds no entry for version 60.
		src.showcaseFrom = &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: db, Compute: &hydrate.MissCompute{}}
		j, _, _, err := serveInf(t, f, carouselInput(), InfiniteRequest{})
		if got := fallback.Reason(err); got != c.want {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.want)
		}
		if c.want == "" {
			if got := itemIDs(j); !reflect.DeepEqual(got, []float64{31, 30}) {
				t.Errorf("%s: ids %v, want [31 30]", c.name, got)
			}
		} else if len(f.sql) != 0 {
			t.Errorf("%s: %d page queries before falling back", c.name, len(f.sql))
		}
		if !reflect.DeepEqual(bound, [][]int{{60}}) {
			t.Errorf("%s: lookups bound %v, want [[60]]", c.name, bound)
		}
	}

	// Without the computation the same miss still falls back.
	f := newCarouselFixture(t)
	f.deps.Sources.(*fakeV1Sources).showcaseFrom = &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: testkit.NewRedis()}}
	if _, _, _, err := serveInf(t, f, carouselInput(), InfiniteRequest{}); fallback.Reason(err) != "prioritized-showcase-miss" {
		t.Errorf("no computation: reason %q (%v), want prioritized-showcase-miss", fallback.Reason(err), err)
	}
}

// A failed read of the version's showcase entry, or (with the computation, no entry) of its lag flag,
// is a read failure, never a curation or a miss: prioritized-showcase-miss-failed, nothing looked up
// on the replica. A flag that is set stays the miss.
func TestServeInfinitePrioritizedShowcaseReadFailure(t *testing.T) {
	failing := func(key string) *testkit.Redis {
		r := testkit.NewRedis()
		r.KeyErr = func(k string) error {
			if k == key {
				return testkit.ErrDown
			}
			return nil
		}
		return r
	}
	flagged := testkit.NewRedis()
	flagged.SetString("lag-helper:modelVersion:60", []byte("1"))
	for _, c := range []struct {
		name string
		r    *testkit.Redis
		want string
	}{
		{"the showcase GET fails", failing(hydrate.KeyVersionShowcase + ":60"), "prioritized-showcase-miss-failed"},
		{"the lag flag read fails", failing("lag-helper:modelVersion:60"), "prioritized-showcase-miss-failed"},
		{"the lag flag set", flagged, "prioritized-showcase-miss"},
	} {
		var bound [][]int
		db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ModelVersionShowcaseItem" WHERE "modelVersionId" = ANY($1::int[])`,
			Rows: func(args []any) (*testkit.Rows, error) {
				ids, _ := args[0].([]int)
				bound = append(bound, ids)
				return testkit.NewRows([]string{"?column?"}), nil
			}}}}
		f := newCarouselFixture(t)
		f.rows = []RawImage{infRow(31, 700), infRow(30, 700)}
		f.deps.Sources.(*fakeV1Sources).showcaseFrom = &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: c.r}, Replica: db, Compute: &hydrate.MissCompute{}}
		if _, _, _, err := serveInf(t, f, carouselInput(), InfiniteRequest{}); fallback.Reason(err) != c.want {
			t.Errorf("%s: reason %q (%v), want %q", c.name, fallback.Reason(err), err, c.want)
		}
		if len(bound) != 0 {
			t.Errorf("%s: lookups bound %v, want none", c.name, bound)
		}
	}
}

// InfinitePorts.ShowcaseMiss (FEED_GO_INFINITE_SERVE_SHOWCASE_MISS): the carousel's showcase misses
// Node's fetch looks up are decided as it decides them. getAllImages reads the version's showcase
// through getCarouselShowcaseIds (src/server/services/image.service.ts:2934-2943), which reads
// getVersionShowcases -> getVersionShowcaseCache().fetch (src/server/services/version-showcase.service.ts:224-228,
// 340-341), the same fetch the v1 model routes read through withCuratedShowcases. That fetch:
//   - looks a bust's debounce marker up like any miss and does not write it back
//     (packages/civitai-redis/src/cached-array.ts:573-577: debounced, dontCache, cacheMisses);
//   - looks the missed versions up with getDbWithoutLagBatch('modelVersion', ids)
//     (version-showcase.service.ts:101-102), the primary when one carries its lag flag
//     (src/server/db/db-lag-helpers.ts:105-108);
//   - and the lookup's rows are the version's ModelVersionShowcaseItem rows that are not removed
//     (version-showcase.service.ts:106-112). None, curatedSiteFor is false and getCarouselShowcaseIds
//     answers null (version-showcase.service.ts:342), so the carousel is the Postgres page as the
//     query returns it (image.service.ts:2967-2983: carousel 'live'); a row is a curated carousel,
//     not ported (prioritized-curated-showcase).
//
// Node catches a failed read and serves the live page (version-showcase.service.ts:355-358); this port
// cannot tell that from a curation it would have read, so a failed lookup stays
// prioritized-showcase-miss-failed. Off, both misses are prioritized-showcase-miss, as before the port.
func TestServeInfinitePrioritizedShowcaseMissReadThrough(t *testing.T) {
	const key = hydrate.KeyVersionShowcase + ":60"
	debounceMarker := jspack.Pack(jspack.O("modelVersionId", 60, "debounce", true))
	type world struct{ debounced, flagged bool }
	debounced, flagged := world{debounced: true}, world{flagged: true}
	errLookup := errors.New("lookup failed")
	for _, c := range []struct {
		name       string
		w          world
		on         bool
		primary    bool  // a primary is configured
		row        bool  // the database holds a showcase row for version 60
		fail       error // the lookup fails
		want       string
		replica    [][]int // the lookups bound on the replica
		onPrimary  [][]int // the lookups bound on the primary
		wantServed []float64
	}{
		{"debounce marker, switch off", debounced, false, true, false, nil, "prioritized-showcase-miss", nil, nil, nil},
		{"debounce marker: the replica decides, no row", debounced, true, true, false, nil, "", [][]int{{60}}, nil, []float64{83, 47}},
		{"debounce marker: a row is curated", debounced, true, true, true, nil, "prioritized-curated-showcase", [][]int{{60}}, nil, nil},
		{"debounce marker: the lookup fails", debounced, true, true, false, errLookup, "prioritized-showcase-miss-failed", [][]int{{60}}, nil, nil},
		{"lag-flagged, switch off", flagged, false, true, false, nil, "prioritized-showcase-miss", nil, nil, nil},
		{"lag-flagged: the primary decides, no row", flagged, true, true, false, nil, "", nil, [][]int{{60}}, []float64{83, 47}},
		{"lag-flagged: a row on the primary is curated", flagged, true, true, true, nil, "prioritized-curated-showcase", nil, [][]int{{60}}, nil},
		{"lag-flagged: the primary lookup fails", flagged, true, true, false, errLookup, "prioritized-showcase-miss-failed", nil, [][]int{{60}}, nil},
		{"lag-flagged, no primary", flagged, true, false, false, nil, "prioritized-showcase-miss", nil, nil, nil},
	} {
		var replicaBound, primaryBound [][]int
		lookup := func(bound *[][]int) *testkit.DB {
			return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ModelVersionShowcaseItem" WHERE "modelVersionId" = ANY($1::int[])`,
				Rows: func(args []any) (*testkit.Rows, error) {
					ids, _ := args[0].([]int)
					*bound = append(*bound, ids)
					if c.fail != nil {
						return nil, c.fail
					}
					if c.row {
						return testkit.NewRows([]string{"?column?"}, []any{int32(1)}), nil
					}
					return testkit.NewRows([]string{"?column?"}), nil
				}}}}
		}
		r := testkit.NewRedis()
		if c.w.debounced {
			r.SetString(key, debounceMarker)
		}
		if c.w.flagged {
			r.SetString("lag-helper:modelVersion:60", []byte("1"))
		}
		compute := &hydrate.MissCompute{}
		if c.primary {
			compute.Primary = lookup(&primaryBound)
		}
		f := newCarouselFixture(t)
		f.rows = []RawImage{infRow(83, 711), infRow(47, 712)}
		f.deps.Ports.ShowcaseMiss = c.on
		src := f.deps.Sources.(*fakeV1Sources)
		src.showcaseFrom = &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: r}, Replica: lookup(&replicaBound), Compute: compute}
		j, _, _, err := serveInf(t, f, carouselInput(), InfiniteRequest{})
		if got := fallback.Reason(err); got != c.want {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.want)
		}
		if c.want == "" {
			if got := itemIDs(j); !reflect.DeepEqual(got, c.wantServed) {
				t.Errorf("%s: ids %v, want %v", c.name, got, c.wantServed)
			}
		} else if len(f.sql) != 0 {
			t.Errorf("%s: %d page queries before falling back", c.name, len(f.sql))
		}
		if !reflect.DeepEqual(replicaBound, c.replica) || !reflect.DeepEqual(primaryBound, c.onPrimary) {
			t.Errorf("%s: replica lookups %v, primary lookups %v; want %v, %v", c.name, replicaBound, primaryBound, c.replica, c.onPrimary)
		}
		// The switch picks which read runs, never both.
		wantPlain, wantThrough := [][]int{{60}}, [][]int(nil)
		if c.on {
			wantPlain, wantThrough = nil, [][]int{{60}}
		}
		if !reflect.DeepEqual(src.showcaseAsked, wantPlain) || !reflect.DeepEqual(src.readThroughAsked, wantThrough) {
			t.Errorf("%s: plain reads %v, read-through reads %v; want %v, %v", c.name, src.showcaseAsked, src.readThroughAsked, wantPlain, wantThrough)
		}
		// Node's fetch writes nothing for a debounced id (dontCache), and this port writes nothing at all.
		if c.w.debounced {
			if v, _ := r.String(key); string(v) != string(debounceMarker) {
				t.Errorf("%s: the debounce marker was overwritten", c.name)
			}
		} else if r.Has(key) {
			t.Errorf("%s: a showcase entry was written", c.name)
		}
	}
}
