package modelfeed

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

var placeholderRun = regexp.MustCompile(`\$\d+`)

var printMergeSQL = flag.Bool("print-multi-base-merge-sql", false, "rewrite testdata/multi-base-merge/measure.json")

func mergeBases(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("B%02d", i)
	}
	return out
}

// Shape 5 is chosen only for multi-pick Hot with none of the inputs it leaves to today's shape.
func TestMultiBaseMergeLegs(t *testing.T) {
	base := func() PageQuery {
		return PageQuery{Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: []string{"A", "B"}}
	}
	chosen := map[string]func(*PageQuery){
		"two bases":         func(*PageQuery) {},
		"types":             func(q *PageQuery) { q.Types = []string{"Checkpoint", "Checkpoint"} },
		"the pin exclusion": func(q *PageQuery) { q.ExcludeModelIDs = []int{30} },
		"50 bases":          func(q *PageQuery) { q.BaseModels = mergeBases(50) },
		"a cursor":          func(q *PageQuery) { q.Cursor = "12|5" },
		"excluded tags":     func(q *PageQuery) { q.ExcludedTagIDs = []int{4}; q.ViewerID = 9 },
	}
	for name, edit := range chosen {
		q := base()
		edit(&q)
		if q.mergeLegs() == nil {
			t.Errorf("%s: today's shape, want shape 5", name)
		}
	}
	refused := map[string]func(*PageQuery){
		"Newest":              func(q *PageQuery) { q.Sort = SortNewest },
		"one base":            func(q *PageQuery) { q.BaseModels = []string{"A"} },
		"one base, repeated":  func(q *PageQuery) { q.BaseModels = []string{"A", "A"} },
		"51 bases":            func(q *PageQuery) { q.BaseModels = mergeBases(51) },
		"the pin page (only)": func(q *PageQuery) { q.OnlyModelIDs = []int{30} },
		"collection":          func(q *PageQuery) { q.CollectionID = 1 },
		"published range":     func(q *PageQuery) { q.HasPublishedGte, q.HasPublishedLt = true, true },
		"ids":                 func(q *PageQuery) { q.IDs = []int{1} },
		"search":              func(q *PageQuery) { q.SearchIDs = []int{1} },
		"creator":             func(q *PageQuery) { q.TargetUserID = 1 },
		"followed":            func(q *PageQuery) { q.Followed = true },
		"new creators":        func(q *PageQuery) { q.NewCreators = true },
		"tags":                func(q *PageQuery) { q.TagIDs = []int{1} },
		"file formats":        func(q *PageQuery) { q.FileFormats = []string{"GGUF"} },
		"period":              func(q *PageQuery) { q.PeriodCutoff = time.Unix(1, 0) },
		"hidden":              func(q *PageQuery) { q.Hidden = true },
	}
	for name, edit := range refused {
		q := base()
		edit(&q)
		if legs := q.mergeLegs(); legs != nil {
			t.Errorf("%s: shape 5 (%v), want today's shape", name, legs)
		}
	}
	q := base()
	q.BaseModels = []string{"A", "B", "A", "C", "B"}
	if got := q.mergeLegs(); !reflect.DeepEqual(got, []string{"A", "B", "C"}) {
		t.Fatalf("legs %v, want the distinct bases in first-seen order", got)
	}
	stmt, err := q.BuildMultiBaseMerge(q.mergeLegs())
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(stmt.Text, `FROM "ModelBaseModelMetric" x`); n != 3 {
		t.Fatalf("%d legs for 3 distinct bases", n)
	}
}

// Each leg's keyset is getCursorClauses' text over the slice, behind the hotScore prefix, and every
// leg carries the same one.
func TestMultiBaseMergeLegCursor(t *testing.T) {
	q := PageQuery{Take: 5, Sort: SortHot, BrowsingLevel: 1, BaseModels: []string{"A", "B"}, Cursor: "12|5001", ExcludeModelIDs: []int{7}}
	stmt, err := q.BuildMultiBaseMerge(q.mergeLegs())
	if err != nil {
		t.Fatal(err)
	}
	b := &builder{}
	cur, err := b.cursorClauses(parseSortString(orderBy(SortHot, "x")), q.Cursor)
	if err != nil {
		t.Fatal(err)
	}
	// Placeholders read as `$`: shape 5 binds the same values at other numbers.
	got := norm(stmt.Text)
	want := placeholderRun.ReplaceAllString(`x."hotScore" <= $0 AND (`+cur.strict+` OR `+cur.equality+`)`, "$$")
	if n := strings.Count(placeholderRun.ReplaceAllString(got, "$$"), want); n != 2 {
		t.Fatalf("the leg cursor %q appears %d times, want once per leg (2):\n%s", want, n, got)
	}
	if !strings.Contains(got, `x."modelId" <> ALL(`) || strings.Count(got, `x."modelId" <> ALL(`) != 2 {
		t.Fatalf("the pin exclusion is not in both legs:\n%s", got)
	}
	if !strings.HasPrefix(stmt.Text, shape5Tag) {
		t.Fatal("no shape-5 tag")
	}
	if !strings.Contains(got, `CONCAT(c."hotScore", '|', c."modelId")::text as "cursorId"`) || !strings.Contains(got, `ORDER BY c."hotScore" DESC, c."modelId" LIMIT`) {
		t.Fatalf("the page is not ordered and keyed by the slice's hotScore:\n%s", got)
	}
}

// measureCases are the §5 closing-condition statements: (a) Flux+Krea Checkpoint, (b) 44 bases
// Checkpoint, and the information-only cases, as a signed-out viewer at level 1 with the official pin
// excluded (the pin ids are placeholders; the measurement binds production's).
func measureCases() map[string]PageQuery {
	q := func(bases []string, types ...string) PageQuery {
		return PageQuery{Take: 100, Sort: SortHot, BrowsingLevel: 1, DisablePoi: true, DisableMinor: true, BaseModels: bases,
			Types: types, ExcludeModelIDs: []int{1}}
	}
	return map[string]PageQuery{
		"a-flux-krea-checkpoint": q(measureFluxKrea, "Checkpoint"),
		"b-44-checkpoint":        q(mergeBases(44), "Checkpoint"),
		"info-44-all-types":      q(mergeBases(44)),
		"info-44-poses":          q(mergeBases(44), "Poses"),
	}
}

// measureFluxKrea stands for the 16 Flux+Krea base models; the measurement binds the real names.
var measureFluxKrea = mergeBases(16)

// The SQL the measurement runs is the SQL shape 5 sends: written with -print-multi-base-merge-sql,
// then pinned, so a builder change shows up here before it reaches a measurement.
func TestMultiBaseMergeMeasureSQL(t *testing.T) {
	path := filepath.Join("testdata", "multi-base-merge", "measure.json")
	got := map[string]goldenStmt{}
	for name, q := range measureCases() {
		stmt, err := q.BuildMultiBaseMerge(q.mergeLegs())
		if err != nil {
			t.Fatal(err)
		}
		args, err := json.Marshal(stmt.Args)
		if err != nil {
			t.Fatal(err)
		}
		got[name] = goldenStmt{Text: stmt.Text, Args: string(args)}
	}
	if *printMergeSQL {
		b, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(b, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
		return
	}
	b, err := os.ReadFile(path) //nolint:gosec // G304: path is this test's testdata fixture
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]goldenStmt{}
	if err := json.Unmarshal(b, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("shape 5's statement differs from testdata/multi-base-merge/measure.json: rerun with -print-multi-base-merge-sql and re-measure")
	}
}
