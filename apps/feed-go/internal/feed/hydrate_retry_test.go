package feed

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// shortHydratePause shortens HydrateRetryPause for a test.
func shortHydratePause(t *testing.T) {
	t.Helper()
	prev := HydrateRetryPause
	HydrateRetryPause = time.Millisecond
	t.Cleanup(func() { HydrateRetryPause = prev })
}

// hydrateSequence is a feed page (ids 2117030, 2117010, cursor 1700|20) whose hydrate answers each of
// answers in turn, and the outcomes the retry reported.
func hydrateSequence(t *testing.T, ctx context.Context, answers ...func() ([]Image, error)) ([]Image, Cursor, []string, int, error) {
	t.Helper()
	feed := &fakeFeed{answers: map[string]feedsvc.Answer{
		"levels=1&versionIds=9&sort=newest&limit=8": {Status: 200, IDs: []int{2117030, 2117010}, NextCursor: "1700|20"},
	}}
	calls := 0
	src := &indexSource{
		feed: feed,
		base: feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, Sort: SortNewest},
		hydrate: func(context.Context, []int, []int) ([]Image, error) {
			a := answers[min(calls, len(answers)-1)]
			calls++
			return a()
		},
	}
	var outcomes []string
	ctx = WithHydrateRetry(ctx, func(o string) { outcomes = append(outcomes, o) })
	images, next, err := src.Page(ctx, Cursor{}, 8)
	return images, next, outcomes, calls, err
}

func none() ([]Image, error)  { return nil, nil }
func found() ([]Image, error) { return []Image{{ID: 2117010}}, nil }

// Off (no WithHydrateRetry), an empty hydrate is the feed-hydrate-empty fallback, as before: one read.
// An invariant guard: base answered the same.
func TestIndexSourceEmptyHydrateWithoutRetryFallsBack(t *testing.T) {
	calls := 0
	src := &indexSource{
		feed: &fakeFeed{answers: map[string]feedsvc.Answer{
			"levels=1&versionIds=9&sort=newest&limit=8": {Status: 200, IDs: []int{2117030}, NextCursor: "1700|20"},
		}},
		base:    feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, Sort: SortNewest},
		hydrate: func(context.Context, []int, []int) ([]Image, error) { calls++; return nil, nil },
	}
	if _, _, err := src.Page(context.Background(), Cursor{}, 8); fallback.Reason(err) != "feed-hydrate-empty" || calls != 1 {
		t.Fatalf("err %v, hydrate reads %d; want feed-hydrate-empty after one read", err, calls)
	}
}

// With the retry: a second read that finds rows serves them (rescued); a second empty read is the
// empty page with the feed's cursor (still_empty), Node's hydrate:empty answer; a failed second read is
// the request's error.
func TestIndexSourceEmptyHydrateRetry(t *testing.T) {
	shortHydratePause(t)

	images, next, outcomes, calls, err := hydrateSequence(t, context.Background(), none, found)
	if err != nil || len(images) != 1 || images[0].ID != 2117010 || next.S != "feed:1700:20" || calls != 2 || len(outcomes) != 1 || outcomes[0] != HydrateRescued {
		t.Fatalf("rescued: images %v next %+v err %v calls %d outcomes %v", images, next, err, calls, outcomes)
	}

	images, next, outcomes, calls, err = hydrateSequence(t, context.Background(), none, none)
	if err != nil || len(images) != 0 || next.S != "feed:1700:20" || calls != 2 || len(outcomes) != 1 || outcomes[0] != HydrateStillEmpty {
		t.Fatalf("still empty: images %v next %+v err %v calls %d outcomes %v; want an empty page keeping the feed's cursor", images, next, err, calls, outcomes)
	}

	boom := errors.New("replica down")
	_, _, outcomes, calls, err = hydrateSequence(t, context.Background(), none, func() ([]Image, error) { return nil, boom })
	if !errors.Is(err, boom) || calls != 2 || len(outcomes) != 1 || outcomes[0] != HydrateRetryError {
		t.Fatalf("second read failed: err %v calls %d outcomes %v", err, calls, outcomes)
	}

	// A first read that finds rows never retries.
	_, _, outcomes, calls, err = hydrateSequence(t, context.Background(), found)
	if err != nil || calls != 1 || len(outcomes) != 0 {
		t.Fatalf("rows at once: err %v calls %d outcomes %v; want one read and no retry", err, calls, outcomes)
	}
}

// The request ending during the pause is its own error, counted as error, with no second read.
func TestIndexSourceEmptyHydrateRetryCanceledDuringPause(t *testing.T) {
	prev := HydrateRetryPause
	HydrateRetryPause = time.Hour
	t.Cleanup(func() { HydrateRetryPause = prev })
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	src := &indexSource{
		feed: &fakeFeed{answers: map[string]feedsvc.Answer{
			"levels=1&versionIds=9&sort=newest&limit=8": {Status: 200, IDs: []int{2117030}},
		}},
		base: feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, Sort: SortNewest},
		hydrate: func(context.Context, []int, []int) ([]Image, error) {
			calls++
			cancel()
			return nil, nil
		},
	}
	var outcomes []string
	ctx = WithHydrateRetry(ctx, func(o string) { outcomes = append(outcomes, o) })
	if _, _, err := src.Page(ctx, Cursor{}, 8); !errors.Is(err, context.Canceled) || calls != 1 || len(outcomes) != 1 || outcomes[0] != HydrateRetryError {
		t.Fatalf("err %v calls %d outcomes %v; want canceled after one read, counted error", err, calls, outcomes)
	}
}

// At most one retry per request: a second empty hydrate in the same request falls back as before
// (skipped), with no pause and no second read; so does one whose deadline leaves too little.
func TestIndexSourceEmptyHydrateRetryOncePerRequest(t *testing.T) {
	shortHydratePause(t)
	feed := &fakeFeed{answers: map[string]feedsvc.Answer{
		"levels=1&versionIds=9&sort=newest&limit=8": {Status: 200, IDs: []int{2117030}, NextCursor: "1700|20"},
	}}
	calls := 0
	src := &indexSource{feed: feed, base: feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, Sort: SortNewest},
		hydrate: func(context.Context, []int, []int) ([]Image, error) { calls++; return nil, nil }}
	var outcomes []string
	ctx := WithHydrateRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) })
	if _, _, err := src.Page(ctx, Cursor{}, 8); err != nil || calls != 2 {
		t.Fatalf("first: err %v reads %d; want the empty page after two reads", err, calls)
	}
	if _, _, err := src.Page(ctx, Cursor{}, 8); fallback.Reason(err) != "feed-hydrate-empty" || calls != 3 {
		t.Fatalf("second: err %v reads %d; want feed-hydrate-empty after one read", err, calls)
	}
	if len(outcomes) != 2 || outcomes[0] != HydrateStillEmpty || outcomes[1] != HydrateRetrySkipped {
		t.Fatalf("outcomes %v, want [still_empty skipped]", outcomes)
	}

	outcomes, calls = nil, 0
	dctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond) // < the pause + 500 ms
	defer cancel()
	dctx = WithHydrateRetry(dctx, func(o string) { outcomes = append(outcomes, o) })
	if _, _, err := src.Page(dctx, Cursor{}, 8); fallback.Reason(err) != "feed-hydrate-empty" || calls != 1 || len(outcomes) != 1 || outcomes[0] != HydrateRetrySkipped {
		t.Fatalf("near the deadline: err %v reads %d outcomes %v; want feed-hydrate-empty, skipped", err, calls, outcomes)
	}
}
