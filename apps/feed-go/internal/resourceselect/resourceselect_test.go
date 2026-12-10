package resourceselect

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func raw(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestParse(t *testing.T) {
	ok := `"tab":"all","selectSource":"generation"`
	for in, reason := range map[string]string{
		`{` + ok + `}`:                                     "",
		`{` + ok + `,"cursor":40,"limit":100}`:             "",
		`{` + ok + `,"resources":[{"type":"LORA"}]}`:       "",
		`{` + ok + `,"lookup":{"modelId":5}}`:              "",
		`{` + ok + `,"excludedVersionIds":[1,2]}`:          "",
		`{` + ok + `,"direction":"forward","authed":true}`: "",
		`{` + ok + `,"restrictToIds":[3,4]}`:               "",
		`{` + ok + `,"restrictToIds":[1.5]}`:               "input-invalid",
		`{` + ok + `,"x":1}`:                               "input-unknown-key",
		`{` + ok + `,"resources":[{"type":"LORA","x":1}]}`: "input-unknown-key",
		`{` + ok + `,"lookup":{"modelId":5,"x":1}}`:        "input-unknown-key",
		`{"tab":"nope","selectSource":"generation"}`:       "input-invalid",
		`{"tab":"all"}`:                                    "input-invalid",
		`{` + ok + `,"cursor":1.5}`:                        "input-invalid",
		`{` + ok + `,"limit":0}`:                           "input-invalid",
		`{` + ok + `,"limit":101}`:                         "input-invalid",
		`{` + ok + `,"query":null}`:                        "input-invalid",
		`{` + ok + `,"resources":[{"type":"Nope"}]}`:       "input-invalid",
		`{` + ok + `,"filterTypes":["Nope"]}`:              "input-invalid",
		`{` + ok + `,"lookup":{}}`:                         "input-invalid",
		`{` + ok + `,"lookup":{"modelId":0}}`:              "input-invalid",
		`{` + ok + `,"canGenerate":"true"}`:                "input-invalid",
		`{` + ok + `,"filterSamplingMode":"lightning"}`:    "",
		`{` + ok + `,"filterSamplingMode":"nope"}`:         "input-invalid",
		// A lone surrogate (decoded here as U+FFFD; Node sends it on unchanged), in each searched string.
		`{` + ok + `,"query":"\ud800x"}`:                                     "input-invalid",
		`{` + ok + `,"tagName":"\udfff"}`:                                    "input-invalid",
		`{` + ok + `,"filterBaseModels":["\ud800"]}`:                         "input-invalid",
		`{` + ok + `,"resources":[{"type":"LORA","baseModels":["\ud800"]}]}`: "input-invalid",
		`{` + ok + `,"query":"plain"}`:                                       "",
	} {
		_, err := Parse(raw(t, in))
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q, want %q", in, got, reason)
		}
	}
	in, err := Parse(raw(t, `{`+ok+`}`))
	if err != nil || in.Sort != "relevance" || in.Limit != 20 || in.Cursor != nil || in.FilterTypes == nil {
		t.Errorf("defaults: %+v %v", in, err)
	}
}

// The filter's text is Node's for the shapes the golden does not reach: the quote escapes, an empty
// type list, a viewer on the auction picker.
func TestBuildFilterText(t *testing.T) {
	yes := true
	cases := []struct {
		in   Input
		user int
		want string
	}{
		{Input{Tab: "all", SelectSource: "auction"}, 7,
			`(availability != "Private" AND NOT cannotPromote = true AND NOT tags.name = "celebrity")`},
		{Input{Tab: "mine", SelectSource: "generation", TagName: `a"b\c`, CanGenerate: &yes}, 0,
			`(availability != "Private" AND canGenerateNext = true AND tags.name = "a\"b\\c" AND NOT tags.name = "celebrity")`},
		{Input{Tab: "mine", SelectSource: "generation", Resources: []Resource{{Type: "LORA"}, {Type: "VAE", BaseModels: []string{"x"}}}}, 9,
			`((availability != "Private" OR user.id = 9) AND (type = "LORA" OR (type = "VAE" AND versions.baseModel IN ["x"])) AND user.id = 9 AND NOT tags.name = "celebrity")`},
		// Documents indexed before versions.samplingMode carry only versions.turbo.
		{Input{Tab: "all", SelectSource: "auction", FilterTurbo: true, FilterSamplingMode: "turbo"}, 7,
			`(availability != "Private" AND NOT cannotPromote = true AND versions.turbo = true AND NOT tags.name = "celebrity")`},
		{Input{Tab: "all", SelectSource: "auction", FilterTurbo: true}, 7,
			`(availability != "Private" AND NOT cannotPromote = true AND versions.turbo = true AND NOT tags.name = "celebrity")`},
		{Input{Tab: "all", SelectSource: "auction", FilterSamplingMode: "turbo"}, 7,
			`(availability != "Private" AND NOT cannotPromote = true AND versions.turbo = true AND NOT tags.name = "celebrity")`},
		{Input{Tab: "all", SelectSource: "auction", FilterSamplingMode: "lightning"}, 7,
			`(availability != "Private" AND NOT cannotPromote = true AND versions.samplingMode = "lightning" AND NOT tags.name = "celebrity")`},
	}
	for _, c := range cases {
		got := buildFilter(filterInput{in: c.in, viewerID: c.user, coverageNext: true})
		if got == nil || *got != c.want {
			t.Errorf("%+v:\n got %v\nwant %s", c.in, got, c.want)
		}
	}
}

func TestTransformHit(t *testing.T) {
	v, err := parseJS([]byte(`{"b":1,"7":"x","2":"y","nsfwLevel":[1,1,64,3],"tags":[{"id":3}],"publishedAt":"2024-01-02T03:04:05.006Z","images":[{"id":1,"tags":[{"id":4},5]},{"id":2}]}`))
	if err != nil {
		t.Fatal(err)
	}
	out, err := transformHit(v)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.Serialize(out)
	if err != nil {
		t.Fatal(err)
	}
	// Index keys first; nsfwLevel summed (1+1+64); missing dates appended as undefined; images' tags
	// mapped, a missing one appended as [].
	want := `{"json":{"2":"y","7":"x","b":1,"nsfwLevel":66,"tags":[3],"publishedAt":"2024-01-02T03:04:05.006Z","images":[{"id":1,"tags":[4,5]},{"id":2,"tags":[]}],"lastVersionAt":null,"earlyAccessDeadline":null},"meta":{"values":{"publishedAt":["Date"],"lastVersionAt":["undefined"],"earlyAccessDeadline":["undefined"]},"v":1}}`
	if string(b) != want {
		t.Errorf("\n got %s\nwant %s", b, want)
	}
	for _, bad := range []string{
		`{"tags":[]}`,                             // no nsfwLevel
		`{"nsfwLevel":[1]}`,                       // no tags
		`{"nsfwLevel":[1],"tags":[5]}`,            // a tag that is not an object
		`{"nsfwLevel":[1],"tags":[{"name":"x"}]}`, // a tag with no id
		`{"nsfwLevel":[1],"tags":[],"publishedAt":"2024-01-02"}`,
		`{"nsfwLevel":[1],"tags":[],"images":[{"tags":["x"]}]}`,
	} {
		v, err := parseJS([]byte(bad))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := transformHit(v); fallback.Reason(err) != "resource-select-hit" {
			t.Errorf("%s: %v, want resource-select-hit", bad, err)
		}
	}
}

func TestParseJSRefuses(t *testing.T) {
	for _, bad := range []string{`{"a":1,"a":2}`, `{"__proto__":1}`, `{"a":"\ud800"}`, `{"a":-0}`, `{"a":1e400}`, "{\"a\":\"x\u2028\"}", `{"a":1} 2`} {
		if _, err := parseJS([]byte(bad)); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

type stubSearch struct {
	resp  string
	err   error
	calls int
}

func (s *stubSearch) SearchRaw(context.Context, string, []byte) ([]byte, error) {
	s.calls++
	return []byte(s.resp), s.err
}

func TestServeHandsBack(t *testing.T) {
	official := func(context.Context) ([]hydrate.OfficialModel, error) {
		return []hydrate.OfficialModel{{ID: 1, Type: "Checkpoint"}}, nil
	}
	cp := []Resource{{Type: "Checkpoint", BaseModels: []string{}}}
	zero := 0
	cases := []struct {
		name   string
		deps   Deps
		in     Input
		reason string
		calls  int
	}{
		{"coverage", Deps{Search: &stubSearch{}, Official: official, CoverageNext: true}, Input{Tab: "all"}, "resource-select-coverage", 0},
		{"featured tab", Deps{Search: &stubSearch{}, Official: official}, Input{Tab: "featured"}, "resource-select-tab", 0},
		{"recent tab off the generator", Deps{Search: &stubSearch{}, Official: official}, Input{Tab: "recent", SelectSource: "addResource"}, "resource-select-tab", 0},
		{"pinned first page", Deps{Search: &stubSearch{}, Official: official}, Input{Tab: "all", Resources: cp}, "resource-select-official-pin", 0},
		{"pinned, cursor 0", Deps{Search: &stubSearch{}, Official: official}, Input{Tab: "all", Resources: cp, Cursor: &zero}, "resource-select-official-pin", 0},
		{"official cache fails", Deps{Search: &stubSearch{}, Official: func(context.Context) ([]hydrate.OfficialModel, error) {
			return nil, fallback.New("official-models-miss-failed")
		}}, Input{Tab: "all"}, "official-models-miss-failed", 0},
		{"search fails", Deps{Search: &stubSearch{err: errors.New("down")}}, Input{Tab: "mine"}, "resource-select-search", 1},
		{"not a search answer", Deps{Search: &stubSearch{resp: `[]`}}, Input{Tab: "mine"}, "resource-select-search", 1},
		{"unreadable answer", Deps{Search: &stubSearch{resp: `{"hits":[],"hits":[]}`}}, Input{Tab: "mine"}, "resource-select-value", 1},
		{"no search", Deps{}, Input{Tab: "official"}, "resource-select-unconfigured", 0},
	}
	for _, c := range cases {
		if c.in.SelectSource == "" {
			c.in.SelectSource = "generation"
		}
		c.in.Limit = 20
		_, err := Serve(context.Background(), &c.deps, Request{Input: c.in, ViewerID: 7})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if s, ok := c.deps.Search.(*stubSearch); ok && s.calls != c.calls {
			t.Errorf("%s: %d searches, want %d", c.name, s.calls, c.calls)
		}
	}
	// The pin applies only where the official list has a requested type: a LORA picker is served.
	s := &stubSearch{resp: `{"hits":[]}`}
	v, err := Serve(context.Background(), &Deps{Search: s, Official: official}, Request{Input: Input{Tab: "all", SelectSource: "generation", Limit: 20, Resources: []Resource{{Type: "LORA"}}}})
	if err != nil || s.calls != 1 {
		t.Fatalf("LORA picker: %v, %d searches", err, s.calls)
	}
	if next, _ := get(v, "nextCursor"); next != (superjson.Undefined{}) {
		t.Errorf("an empty page's nextCursor %v, want undefined", next)
	}
}

// The liked tab reads the viewer's first Model bookmark collection and its items (nulls dropped) into
// the filter's id list; signed out it restricts to nothing; with no collection (Node would create one)
// it is handed back. The recent tab on the generator takes the history ids the client sent.
func TestTabIDs(t *testing.T) {
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Collection"`, Rows: func(args []any) (*testkit.Rows, error) {
			r := testkit.NewRows([]string{"id", "type"})
			if args[0] == 7 {
				r.Data = [][]any{{50, "Article"}, {51, "Model"}, {52, "Model"}}
			}
			return r, nil
		}},
		{Match: `FROM "CollectionItem"`, Rows: func(args []any) (*testkit.Rows, error) {
			if args[0] != 51 {
				return nil, errors.New("read the wrong collection")
			}
			return testkit.NewRows([]string{"modelId"}, []any{3}, []any{nil}, []any{1}), nil
		}},
	}}
	cases := []struct {
		in     Input
		viewer int
		want   []int
		reason string
	}{
		{Input{Tab: "liked", SelectSource: "generation"}, 7, []int{3, 1}, ""},
		{Input{Tab: "liked", SelectSource: "generation"}, 0, []int{}, ""},
		{Input{Tab: "liked", SelectSource: "generation"}, 8, nil, "resource-select-bookmarks-missing"},
		{Input{Tab: "recent", SelectSource: "generation", RestrictToIDs: []int{9, 8}}, 7, []int{9, 8}, ""},
		{Input{Tab: "recent", SelectSource: "generation"}, 7, []int{}, ""},
		{Input{Tab: "recent", SelectSource: "training"}, 0, []int{}, ""},
		{Input{Tab: "mine", SelectSource: "generation"}, 7, nil, ""},
	}
	for _, c := range cases {
		got, err := resolveTabIDs(context.Background(), &Deps{Replica: db}, c.in, c.viewer)
		if fallback.Reason(err) != c.reason || !slices.Equal(got, c.want) || (got == nil) != (c.want == nil) {
			t.Errorf("%+v viewer %d: %v %v, want %v %q", c.in, c.viewer, got, err, c.want, c.reason)
		}
	}
	f := buildFilter(filterInput{in: Input{Tab: "liked", SelectSource: "generation"}, tabIDs: []int{}})
	if f == nil || !strings.Contains(*f, "id IN []") {
		t.Errorf("an empty list must restrict to nothing: %v", f)
	}
}
