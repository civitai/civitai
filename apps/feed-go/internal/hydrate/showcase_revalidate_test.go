package hydrate

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// ShowcaseStateRevalidating (the v1 models routes with FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS) answers
// a stale uncurated entry as Node's reader that wins the revalidate lock does: the lookup a miss gets
// (packages/civitai-redis/src/cached-array.ts:581-582, :620-627), one query over the missed and the
// stale versions. A cached row wins before anything is read; an unknown miss (a flagged miss with no
// primary) wins over stale; a flagged stale version is not looked up and stays ShowcaseStale; a
// failed flag read is the read's error. ShowcaseStateReadThrough over the same reads is unchanged.
func TestShowcaseStateRevalidating(t *testing.T) {
	const ns = "ns:"
	r := testkit.NewRedis()
	r.SetString(ns+KeyVersionShowcase+":7701", showcaseEntry(7701))                                       // fresh uncurated
	r.SetString(ns+KeyVersionShowcase+":7702", showcaseAged(7702, 2*time.Hour))                           // stale uncurated
	r.SetString(ns+KeyVersionShowcase+":7703", showcaseAged(7703, 2*time.Hour))                           // stale; a row on the replica
	r.SetString(ns+KeyVersionShowcase+":7704", showcaseAged(7704, 2*time.Hour))                           // stale, lag-flagged
	r.SetString(ns+KeyVersionShowcase+":7705", showcaseAged(7705, 3*time.Hour, showcaseRow(9701, "com"))) // stale curated
	r.SetString(ns+KeyVersionShowcase+":7708", showcaseAged(7708, 2*time.Hour))                           // stale, its flag read fails
	r.SetString(ns+"lag-helper:modelVersion:7704", []byte("1"))
	r.SetString(ns+"lag-helper:modelVersion:7707", []byte("1")) // 7706 and 7707 have no key
	r.KeyErr = func(key string) error {
		if key == ns+"lag-helper:modelVersion:7708" {
			return errors.New("shard down")
		}
		return nil
	}
	ids := []int{7701, 7702, 7703, 7704, 7705, 7706, 7707, 7708}
	computed := func(n int) map[string]int { return map[string]int{"version-showcase/computed": n} }
	for _, c := range []struct {
		name          string
		ids           []int
		primary       bool
		want, through Showcase
		replica       [][]int
		obs           map[string]int
		errText       string
	}{
		{"stale alone, no row", []int{7702}, false, ShowcaseUncurated, ShowcaseStale, [][]int{{7702}}, computed(1), ""},
		{"stale beside fresh, no row", []int{7701, 7702}, false, ShowcaseUncurated, ShowcaseStale, [][]int{{7702}}, computed(1), ""},
		{"stale, a row", []int{7703}, false, ShowcaseCurated, ShowcaseStale, [][]int{{7703}}, computed(1), ""},
		{"stale and a miss: one query, the miss first", []int{7702, 7706}, false, ShowcaseUncurated, ShowcaseStale, [][]int{{7706, 7702}}, computed(2), ""},
		{"a repeated stale id is bound once", []int{7702, 7701, 7702}, false, ShowcaseUncurated, ShowcaseStale, [][]int{{7702}}, computed(1), ""},
		{"stale and lag-flagged: not looked up", []int{7704}, true, ShowcaseStale, ShowcaseStale, nil, map[string]int{}, ""},
		{"one flagged among the stale: not looked up", []int{7702, 7704}, true, ShowcaseStale, ShowcaseStale, nil, map[string]int{}, ""},
		{"stale and curated: no query", []int{7705}, false, ShowcaseCurated, ShowcaseCurated, nil, map[string]int{}, ""},
		{"a cached row beside stale: no query", []int{7702, 7705}, false, ShowcaseCurated, ShowcaseCurated, nil, map[string]int{}, ""},
		{"unknown (flagged miss, no primary) over stale", []int{7702, 7707}, false, ShowcaseUnknown, ShowcaseUnknown, nil, map[string]int{}, ""},
		{"a failed flag read of a stale version", []int{7708}, false, ShowcaseCurated, ShowcaseStale, nil, map[string]int{}, "version showcase lag flag read: shard down"},
	} {
		p := &PackedReader{Redis: r, Prefix: ns, Now: func() time.Time { return showcaseNow }}
		b := NewBatch()
		read := p.QueueShowcases(b, ids)
		b.Exec(context.Background())
		rep, prim := &showcaseReplica{curated: map[int]bool{7703: true}}, &showcaseReplica{}
		obs := &observed{}
		compute := &MissCompute{Observe: obs.observe}
		if c.primary {
			compute.Primary = prim.db()
		}
		src := &Sources{Packed: p, Replica: rep.db(), Compute: compute}
		got, err := src.ShowcaseStateRevalidating(context.Background(), read, c.ids)
		gotErr := ""
		if err != nil {
			gotErr = err.Error()
		}
		if got != c.want || gotErr != c.errText {
			t.Errorf("%s: %v (%q), want %v (%q)", c.name, got, gotErr, c.want, c.errText)
		}
		if !reflect.DeepEqual(rep.bound, c.replica) || len(prim.bound) != 0 {
			t.Errorf("%s: replica bound %v, primary %v; want %v, none", c.name, rep.bound, prim.bound, c.replica)
		}
		if g := obs.get(); !reflect.DeepEqual(g, c.obs) {
			t.Errorf("%s: observed %v, want %v", c.name, g, c.obs)
		}
		// The carousel's read-through over the same reads: a stale entry stays stale.
		src2 := &Sources{Packed: p, Replica: (&showcaseReplica{curated: map[int]bool{7703: true}}).db(), Compute: &MissCompute{}}
		if got, _ := src2.ShowcaseStateReadThrough(context.Background(), read, c.ids); got != c.through {
			t.Errorf("%s: read-through %v, want %v", c.name, got, c.through)
		}
	}
}
