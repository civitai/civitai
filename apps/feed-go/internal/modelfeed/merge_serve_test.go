package modelfeed

import (
	"errors"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

type outcomes struct {
	mu   sync.Mutex
	got  []string
	legs []string
}

func (o *outcomes) observe(outcome, legs string, _ time.Duration) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.got = append(o.got, outcome)
	o.legs = append(o.legs, legs)
}

type on struct{}

func (on) On() bool { return true }

// mergeEnv is pinEnv with shape 5 wired: shape5 answers each shape-5 statement in turn (an error
// fails it), and today's pages answer the rest.
func mergeEnv(shape5 []any, today ...[]testRow) (*env, *outcomes, *int) {
	e := pinEnv(today...)
	obs := &outcomes{}
	sent := 0
	e.db.Routes = append([]testkit.Route{{Match: shape5Tag, Rows: func([]any) (*testkit.Rows, error) {
		sent++
		if sent > len(shape5) {
			return nil, errors.New("unexpected shape-5 statement")
		}
		next := shape5[sent-1]
		if err, ok := next.(error); ok {
			return nil, err
		}
		page := next.([]testRow)
		rows := make([][]any, len(page))
		for i, r := range page {
			rows[i] = r.values()
		}
		return testkit.NewRows(modelColumns, rows...), nil
	}}}, e.db.Routes...)
	e.deps.Tx, e.deps.MultiBaseMerge, e.deps.ObserveMultiBaseMerge = e.db, on{}, obs.observe
	return e, obs, &sent
}

func mergeInput(cursor string, types ...string) *Input {
	in := hotInput(2)
	in.BaseModels, in.Cursor, in.Types = []string{"Pony", "SDXL 1.0"}, cursor, types
	return in
}

func nextCursorOf(t *testing.T, a *Answer) any {
	t.Helper()
	for _, kv := range a.Value {
		if kv.Key == "nextCursor" {
			return kv.Val
		}
	}
	t.Fatal("no nextCursor")
	return nil
}

var timeout57014 = &pgconn.PgError{Code: "57014"}

// A served shape-5 page hands out a marked cursor, and a marked request cursor is accepted (Build
// refuses one still marked).
func TestServeMultiBaseMergeMarksCursor(t *testing.T) {
	e, obs, _ := mergeEnv([]any{[]testRow{{id: 10, owner: 9, cursor: "97|10"}, {id: 11, owner: 9, cursor: "95|11"}, {id: 12, owner: 9, cursor: "90|12"}}})
	ans, err := Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
	if err != nil {
		t.Fatal(err)
	}
	if ans.Uncacheable {
		t.Fatal("a served shape-5 page is marked uncacheable")
	}
	if got := nextCursorOf(t, ans); got != "s5:90|12" {
		t.Fatalf("nextCursor %v, want s5:90|12", got)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{10, 11}) {
		t.Fatalf("items %v, want [10 11]", got)
	}
	if !reflect.DeepEqual(obs.got, []string{"served"}) {
		t.Fatalf("outcomes %v", obs.got)
	}
}

// The flag off (the brake) ends a shape-5 scroll at once: no statement, no items, no nextCursor. An
// unmarked cursor runs today's shape even with the flag on. A type outside mergeTypes skips shape 5.
func TestServeMultiBaseMergeSkips(t *testing.T) {
	e, obs, sent := mergeEnv(nil)
	e.deps.MultiBaseMerge = nil
	ans, err := Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(t, ans); len(got) != 0 || len(e.queries) != 0 || *sent != 0 {
		t.Fatalf("flag off on a marked cursor: items %v after %d today / %d shape-5 statement(s), want none", got, len(e.queries), *sent)
	}
	if _, ok := nextCursorOf(t, ans).(superjson.Undefined); !ok {
		t.Fatalf("flag off on a marked cursor: nextCursor %v, want undefined", nextCursorOf(t, ans))
	}
	if !reflect.DeepEqual(obs.got, []string{"skipped_flag_off"}) {
		t.Fatalf("flag off on a marked cursor: outcomes %v", obs.got)
	}
	row := []testRow{{id: 10, owner: 9, cursor: "7|10"}}
	for _, c := range []struct {
		name, want string
		in         *Input
		flagOff    bool
	}{
		{"today's cursor", "skipped_cursor", mergeInput("99|3"), false},
		{"today's cursor, flag off", "skipped_flag_off", mergeInput("99|3"), true},
		{"a rare type", "skipped_rare", mergeInput("", "Poses"), false},
		{"a rare type beside an allowed one", "skipped_rare", mergeInput("", "Checkpoint", "Poses"), false},
	} {
		e, obs, sent := mergeEnv(nil, row, row, row)
		if c.flagOff {
			e.deps.MultiBaseMerge = nil
		}
		if _, err := Serve(t.Context(), e.deps, Request{Input: c.in}); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if *sent != 0 || len(obs.got) == 0 || obs.got[len(obs.got)-1] != c.want {
			t.Fatalf("%s: %d shape-5 statement(s), outcomes %v; want 0 and %s", c.name, *sent, obs.got, c.want)
		}
	}
}

// Shape 5 failing on a marked cursor ends the feed: with nothing served, no items and nextCursor
// undefined, never the request's cursor (the /models loader refetches a page with a cursor, and a
// 503, at once for as long as it is in view), and no shared cache keeps it. The second case is a
// request whose first loop page was all filtered out (its cursor set, no items): the old cursor must
// not survive it.
func TestServeMultiBaseMergeCursorLost(t *testing.T) {
	for _, c := range []struct {
		name   string
		shape5 []any
	}{
		{"first page", []any{timeout57014}},
		{"after a page with nothing kept", []any{[]testRow{{id: 50, owner: 9, cursor: "97|50"}, {id: 51, owner: 9, cursor: "96|51"}, {id: 52, owner: 9, cursor: "95|52"}}, timeout57014}},
	} {
		e, obs, _ := mergeEnv(c.shape5)
		ans, err := Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
		if err != nil || len(e.queries) != 0 {
			t.Fatalf("%s: err %v after %d today statement(s), want an answer after 0", c.name, err, len(e.queries))
		}
		if got := itemIDs(t, ans); len(got) != 0 {
			t.Fatalf("%s: items %v, want none", c.name, got)
		}
		if next, ok := nextCursorOf(t, ans).(superjson.Undefined); !ok {
			t.Fatalf("%s: nextCursor %v, want undefined (the end of the feed)", c.name, next)
		}
		if obs.got[len(obs.got)-1] != "timeout" || !ans.Uncacheable {
			t.Fatalf("%s: outcomes %v, uncacheable %v; want timeout, true", c.name, obs.got, ans.Uncacheable)
		}
	}
	// Items already served stand, with the cursor after them: one more request, which ends the feed if
	// it fails too.
	e, _, _ := mergeEnv([]any{[]testRow{{id: 10, owner: 9, cursor: "97|10"}, {id: 50, owner: 9, cursor: "96|50"}, {id: 51, owner: 9, cursor: "95|51"}}, timeout57014})
	ans, err := Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{10}) || nextCursorOf(t, ans) != "s5:95|51" || !ans.Uncacheable {
		t.Fatalf("items %v, nextCursor %v; want [10] and s5:95|51", got, nextCursorOf(t, ans))
	}
	// Page 1's pinned items count as served: the loop's own pages all filtered out, then lost, keep
	// the pins and the cursor after the filtered page.
	pins := []testRow{{id: 3, owner: 9, cursor: "9|3"}, {id: 1, owner: 9, cursor: "8|1"}}
	e, _, _ = mergeEnv([]any{[]testRow{{id: 50, owner: 9, cursor: "97|50"}, {id: 51, owner: 9, cursor: "96|51"}, {id: 52, owner: 9, cursor: "95|52"}}, timeout57014}, pins)
	if ans, err = Serve(t.Context(), e.deps, Request{Input: mergeInput("")}); err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(t, ans); len(got) == 0 || nextCursorOf(t, ans) != "s5:95|52" {
		t.Fatalf("page 1 with pins: items %v, nextCursor %v; want the pins and s5:95|52", got, nextCursorOf(t, ans))
	}
}
