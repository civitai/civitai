package modelfeed

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var updateFlagOffGolden = flag.Bool("update-flag-off-golden", false, "rewrite testdata/multi-base-merge/flag-off.json")

// flagOffCases are the inputs whose statement must not change while model-feed-multi-base-merge is
// off: every FROM path Build has, and the multi-pick Hot inputs shape 5 would take with it on.
func flagOffCases() map[string]PageQuery {
	no := false
	two := []string{"Flux.1 D", "Flux.1 Krea"}
	return map[string]PageQuery{
		"no-base-model-hot":         {Take: 101, Sort: SortHot, BrowsingLevel: 1},
		"one-base-model-hot":        {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: []string{"Pony"}},
		"multi-newest":              {Take: 101, Sort: SortNewest, BrowsingLevel: 1, BaseModels: two},
		"multi-highest-rated":       {Take: 101, Sort: SortHighestRated, BrowsingLevel: 1, BaseModels: two},
		"multi-hot":                 {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two},
		"multi-hot-cursor":          {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, Cursor: "1200|5001"},
		"multi-hot-pin-exclude":     {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, ExcludeModelIDs: []int{30, 10}},
		"multi-hot-pin-only":        {Take: 2, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, OnlyModelIDs: []int{30, 10}},
		"multi-hot-types":           {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, Types: []string{"Checkpoint"}},
		"multi-hot-repeated":        {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: []string{"A", "B", "A"}},
		"multi-hot-owner-viewer":    {Take: 101, Sort: SortHot, BrowsingLevel: 3, BaseModels: two, ViewerID: 5, DisablePoi: true, DisableMinor: true, ExcludedTagIDs: []int{7, 8}},
		"multi-hot-key-user":        {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, ViewerID: 5, KeyUser: true, DisablePoi: true},
		"multi-hot-moderator":       {Take: 101, Sort: SortHot, BrowsingLevel: 31, BaseModels: two, ViewerID: 9, IsModerator: true, Pending: true},
		"multi-hot-signed-in-level": {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, ViewerID: 5, Pending: true, AllowNoCredit: &no},
		"multi-hot-tags":            {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, TagIDs: []int{4}},
		"multi-hot-period":          {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, PeriodCutoff: time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)},
		"multi-hot-commercial":      {Take: 101, Sort: SortHot, BrowsingLevel: 1, BaseModels: two, AllowCommercialUse: []string{"Image"}, Archived: true},
	}
}

type goldenStmt struct {
	Text string `json:"text"`
	Args string `json:"args"`
}

// Captured from origin/main before shape 5 existed (go test -run TestFlagOffGolden
// -update-flag-off-golden at e6cccd6f2): with the flag off, Build must send today's statement, byte
// for byte. Do not regenerate it from a branch that changes Build; a diff here is a behaviour change.
func TestFlagOffGolden(t *testing.T) {
	path := filepath.Join("testdata", "multi-base-merge", "flag-off.json")
	got := map[string]goldenStmt{}
	for name, q := range flagOffCases() {
		stmt := build(t, q)
		got[name] = goldenStmt{Text: stmt.Text, Args: fmt.Sprintf("%#v", stmt.Args)}
	}
	if *updateFlagOffGolden {
		b, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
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
	if len(want) != len(got) {
		t.Fatalf("golden has %d cases, the test %d", len(want), len(got))
	}
	for name, w := range want {
		g, ok := got[name]
		if !ok {
			t.Errorf("%s: no such case", name)
			continue
		}
		if g.Text != w.Text {
			t.Errorf("%s: statement changed with the flag off\n got: %s\nwant: %s", name, norm(g.Text), norm(w.Text))
		}
		if g.Args != w.Args {
			t.Errorf("%s: args changed with the flag off\n got: %s\nwant: %s", name, g.Args, w.Args)
		}
	}
}
