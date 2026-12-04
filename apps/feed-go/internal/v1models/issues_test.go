package v1models

import (
	"context"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The `/api/v1/models` input answers and ports (FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM, _ANSWER_SORT,
// _ANSWER_INPUT_BOOL, _ANSWER_IDS, _ANSWER_QUERY, _SERVE_QUERY_CURSOR): every query in
// testdata/golden/v1-models-input/schema.json is judged by the app's own modelsEndpointSchema over
// Next's req.query (gen-v1-models-input.mjs), and feed-go must read it the same way: the same 400
// body, byte for byte, or the same parsed input (and a text query's search offset), or a fallback
// where it cannot prove either.

type v1ModelsInputGolden struct {
	Cases []struct {
		Query      string          `json:"query"`
		Status     json.RawMessage `json:"status"`
		Body       string          `json:"body"`
		Parsed     map[string]any  `json:"parsed"`
		TextOffset *float64        `json:"textOffset"`
	} `json:"cases"`
}

// v1ModelsInputOutcome is feed-go's reading of one golden query: with every input switch on (`on`:
// "answer", the route's 400; "parsed"; or "fallback:<reason>"), the issue kinds the answer needs the
// switch of (`kinds`: E enum, S sort, B booleanString, I ids, Q query), and with the list switches
// production runs with before these (`off`: the reason, or "parsed").
type v1ModelsInputOutcome struct{ on, kinds, off string }

var v1ModelsInputOutcomes = map[string]v1ModelsInputOutcome{
	"period=Foo":       {"answer", "E", "fallback:v1-models-input-enum"},
	"period=day":       {"answer", "E", "fallback:v1-models-input-enum"},
	"period=":          {"answer", "E", "fallback:v1-models-input-enum"},
	"periodMode=x":     {"answer", "E", "fallback:v1-models-input-enum"},
	"periodMode=Stats": {"answer", "E", "fallback:v1-models-input-enum"},
	"types=Foo":        {"answer", "E", "fallback:v1-models-input-enum"},
	"types=lora":       {"answer", "E", "fallback:v1-models-input-enum"},
	"types=":           {"answer", "E", "fallback:v1-models-input-enum"},
	// A repeated types is the union's array arm, whose issue lists each bad element: not ported.
	"types=LORA&types=Foo":        {"fallback:v1-models-input-enum-array", "", "fallback:v1-models-input-enum"},
	"types=LORA&types=Checkpoint": {"parsed", "", "parsed"},
	"status=Foo":                  {"answer", "E", "fallback:v1-models-input-enum"},
	"status=published":            {"answer", "E", "fallback:v1-models-input-enum"},
	"allowCommercialUse=Foo":      {"answer", "E", "fallback:v1-models-input-enum"},
	"allowCommercialUse=Sell&allowCommercialUse=Foo&allowCommercialUse=Bar": {"answer", "E", "fallback:v1-models-input-enum"},
	"allowCommercialUse=":                         {"parsed", "", "parsed"},
	"allowCommercialUse=Sell&allowCommercialUse=": {"answer", "E", "fallback:v1-models-input-enum"},

	"sort=Foo":             {"answer", "S", "fallback:v1-models-sort"},
	"sort=newest":          {"answer", "S", "fallback:v1-models-sort"},
	"sort=":                {"answer", "S", "fallback:v1-models-sort"},
	"sort=Most+Downloaded": {"parsed", "", "parsed"},
	// The schema accepts it; getModelsRaw refuses it later (ServeList, ErrSortRecentlyAdded).
	"sort=Recently+Added": {"parsed", "", "fallback:v1-models-sort"},

	"nsfw=maybe":        {"answer", "B", "fallback:v1-models-input-bool"},
	"nsfw=":             {"answer", "B", "fallback:v1-models-input-bool"},
	"primaryFileOnly=x": {"answer", "B", "fallback:v1-models-input-bool"},
	"earlyAccess=2":     {"answer", "B", "fallback:v1-models-input-bool"},
	"archived=%20true":  {"answer", "B", "fallback:v1-models-input-bool"},
	// JS lowercases U+0130 to "i̇" (two code points), Go's strings.ToLower to "i": the app rejects it,
	// where this port read it as `disabled` (false) before.
	"nsfw=d%C4%B0sabled":       {"answer", "B", "fallback:v1-models-input-bool"},
	"nsfw=TRUE&archived=No":    {"parsed", "", "parsed"},
	"paidAccess=maybe":         {"answer", "B", "fallback:v1-models-input-bool"},
	"supportsGeneration=maybe": {"answer", "B", "fallback:v1-models-input-bool"},

	"ids=a":         {"answer", "I", "fallback:v1-models-ids"},
	"ids=1,a":       {"answer", "I", "fallback:v1-models-ids"},
	"ids=1&ids=a":   {"answer", "I", "fallback:v1-models-ids"},
	"ids=a,b,3":     {"answer", "I", "fallback:v1-models-ids"},
	"ids=%201%20,2": {"parsed", "", "parsed"},
	// Numbers Number() reads that are not plain digits (0 for an empty part, an exponent, hex, a
	// sign, a fraction, Infinity the schema refuses with its own issue), a repeated element Number()
	// trims, and a part holding non-ASCII text: not ported.
	"ids=1,,2":       {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=1e3":        {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=0x10":       {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=-1":         {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=1.5":        {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=Infinity":   {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=1&ids=%205": {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},
	"ids=abc%C3%A9":  {"fallback:v1-models-ids-number", "", "fallback:v1-models-ids"},

	"query=a&query=b": {"answer", "Q", "fallback:v1-models-query"},
	"query=&query=x":  {"answer", "Q", "fallback:v1-models-query"},

	"period=Foo&sort=Bar&nsfw=x&ids=a":     {"answer", "ESBI", "fallback:v1-models-input-enum"},
	"query=cat&query=dog&sort=Foo&types=x": {"answer", "QSE", "fallback:v1-models-query"},
	// Another key this port does not read cleanly: the first issue's own fallback.
	"sort=Foo&limit=1&limit=2": {"fallback:v1-models-sort", "", "fallback:v1-models-sort"},
	"sort=Foo&tagname=x":       {"fallback:v1-models-tagname", "", "fallback:v1-models-tagname"},
	// The schema's 400 comes before the paging guard's 429.
	"sort=Foo&page=11&limit=100": {"answer", "S", "fallback:v1-models-sort"},
	// A key named after an Object.prototype member: req.query is not read here as the app builds it.
	"sort=Foo&__proto__=x": {"fallback:v1-models-sort", "", "fallback:v1-models-sort"},

	"query=cat&cursor=abc":                      {"parsed", "", "fallback:v1-models-query"},
	"query=cat&cursor=-5":                       {"parsed", "", "fallback:v1-models-query"},
	"query=cat&cursor=12":                       {"parsed", "", "parsed"},
	"query=cat&cursor=1.5":                      {"fallback:v1-models-query-cursor", "", "fallback:v1-models-query"},
	"query=cat&cursor=1e2":                      {"fallback:v1-models-query-cursor", "", "fallback:v1-models-query"},
	"query=cat&cursor=2026-01-01T00:00:00.000Z": {"fallback:v1-models-query-cursor", "", "fallback:v1-models-query"},
}

// v1ModelsProductionPorts are the list switches production ran with before these ports.
var v1ModelsProductionPorts = ListPorts{AllowCommercialUse: true, PaidAccess: true, SupportsGeneration: true}

// v1ModelsAllInputPorts is v1ModelsProductionPorts with every input switch on, less the answer kinds
// `drop` names.
func v1ModelsAllInputPorts(drop string) ListPorts {
	p := v1ModelsProductionPorts
	p.AnswerInputEnum = !strings.Contains(drop, "E")
	p.AnswerSort = !strings.Contains(drop, "S")
	p.AnswerInputBool = !strings.Contains(drop, "B")
	p.AnswerIDs = !strings.Contains(drop, "I")
	p.AnswerQuery = !strings.Contains(drop, "Q")
	p.AnswerSortRecentlyAdded, p.ServeQueryCursor = true, true
	return p
}

func loadV1ModelsInputGolden(t *testing.T) v1ModelsInputGolden {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/golden/v1-models-input/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var g v1ModelsInputGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Cases) < 50 {
		t.Fatalf("%d golden cases, want at least 50", len(g.Cases))
	}
	return g
}

// v1ModelsOutcome reads err as a v1ModelsInputOutcome word.
func v1ModelsOutcome(err error) string {
	if err == nil {
		return "parsed"
	}
	if a, ok := nodeanswer.From(err); ok && a.Kind == nodeanswer.V1ModelsInputInvalid {
		return "answer"
	}
	return "fallback:" + fallback.Reason(err)
}

// Red before the change: every query here was a fallback (v1-models-input-enum, -sort, -input-bool,
// -ids, -query) whatever the switches, none carried an answer, and `nsfw=dİsabled` parsed.
func TestV1ModelsInputGoldens(t *testing.T) {
	g := loadV1ModelsInputGolden(t)
	seen := map[string]bool{}
	for _, c := range g.Cases {
		seen[c.Query] = true
		want, ok := v1ModelsInputOutcomes[c.Query]
		if !ok {
			t.Errorf("%s: no expected outcome", c.Query)
			continue
		}
		node400 := string(c.Status) == "400"
		// The table cannot contradict the app: never parse what it rejects, never answer what it accepts.
		if (node400 && (want.on == "parsed" || want.off == "parsed")) || (!node400 && want.on == "answer") {
			t.Errorf("%s: outcome %+v contradicts the app's status %s", c.Query, want, c.Status)
		}
		in, err := ParseListWith(c.Query, v1ModelsAllInputPorts(""))
		if got := v1ModelsOutcome(err); got != want.on {
			t.Errorf("%s: %s, want %s (%v)", c.Query, got, want.on, err)
		} else {
			switch want.on {
			case "answer":
				a, _ := nodeanswer.From(err)
				if a.Status != 400 || a.CacheControl != "" || a.Preflight || string(a.Body) != c.Body {
					t.Errorf("%s: answer %d %q\n  body %s\nwant 400 with the wrapper's Cache-Control\n  body %s", c.Query, a.Status, a.CacheControl, a.Body, c.Body)
				}
			case "parsed":
				checkV1ModelsParsed(t, c.Query, in, c.Parsed, c.TextOffset)
			}
		}
		_, err = ParseListWith(c.Query, v1ModelsProductionPorts)
		if got := v1ModelsOutcome(err); got != want.off {
			t.Errorf("%s: switches off: %s, want %s (%v)", c.Query, got, want.off, err)
		}
	}
	for q := range v1ModelsInputOutcomes {
		if !seen[q] {
			t.Errorf("%s: expected outcome for a query the golden does not hold", q)
		}
	}
}

// checkV1ModelsParsed compares the inputs feed-go reads with the app's parsed input (its JSON).
func checkV1ModelsParsed(t *testing.T, q string, in *ListInput, parsed map[string]any, textOffset *float64) {
	t.Helper()
	strs := func(k string) []string {
		var out []string
		if vs, ok := parsed[k].([]any); ok {
			for _, v := range vs {
				out = append(out, v.(string))
			}
		}
		return out
	}
	var ids []int
	if vs, ok := parsed["ids"].([]any); ok {
		ids = make([]int, 0, len(vs))
		for _, v := range vs {
			ids = append(ids, int(v.(float64)))
		}
	}
	if !slices.Equal(in.IDs, ids) || (in.IDs == nil) != (ids == nil) {
		t.Errorf("%s: ids %v, want %v", q, in.IDs, ids)
	}
	if got, want := in.Types, strs("types"); !slices.Equal(got, want) {
		t.Errorf("%s: types %v, want %v", q, got, want)
	}
	if got, want := in.AllowCommercialUse, strs("allowCommercialUse"); !slices.Equal(got, want) {
		t.Errorf("%s: allowCommercialUse %v, want %v", q, got, want)
	}
	if got, want := in.Sort, parsed["sort"]; got != want {
		t.Errorf("%s: sort %q, want %v", q, got, want)
	}
	if got, want := in.Text, parsed["query"]; (want == nil && got != "") || (want != nil && got != want) {
		t.Errorf("%s: query %q, want %v", q, got, want)
	}
	for k, got := range map[string]bool{"nsfw": in.Nsfw, "archived": in.Archived} {
		if want, _ := parsed[k].(bool); got != want {
			t.Errorf("%s: %s %v, want %v", q, k, got, want)
		}
	}
	if textOffset != nil && float64(in.TextOffset) != *textOffset {
		t.Errorf("%s: text offset %d, want %v", q, in.TextOffset, *textOffset)
	}
}

// Each answer needs the switch of every issue kind it holds: with any one of them off, the query is
// a fallback with no answer; with only those on, it is the answer. Red before the change: never an
// answer.
func TestV1ModelsInputAnswerNeedsEachKindsSwitch(t *testing.T) {
	g := loadV1ModelsInputGolden(t)
	answers := 0
	for _, c := range g.Cases {
		want := v1ModelsInputOutcomes[c.Query]
		if want.on != "answer" {
			continue
		}
		answers++
		only := v1ModelsProductionPorts
		only.AnswerInputEnum = strings.Contains(want.kinds, "E")
		only.AnswerSort = strings.Contains(want.kinds, "S")
		only.AnswerInputBool = strings.Contains(want.kinds, "B")
		only.AnswerIDs = strings.Contains(want.kinds, "I")
		only.AnswerQuery = strings.Contains(want.kinds, "Q")
		if _, err := ParseListWith(c.Query, only); v1ModelsOutcome(err) != "answer" {
			t.Errorf("%s: with only %s on: %v, want the answer", c.Query, want.kinds, err)
		}
		for _, k := range want.kinds {
			if _, err := ParseListWith(c.Query, v1ModelsAllInputPorts(string(k))); err == nil || v1ModelsOutcome(err) == "answer" {
				t.Errorf("%s: with %c off: %v, want a fallback without an answer", c.Query, k, err)
			}
		}
	}
	if answers < 25 {
		t.Fatalf("%d answer cases, want at least 25", answers)
	}
}

// The Config switches reach the parser: Deps.ParseList reads each answer port from its own switch, on
// a public request and a shadow sample alike. Red before the change: no switch answered.
func TestV1ModelsInputSwitchesReachParseList(t *testing.T) {
	for _, c := range []struct {
		query string
		set   func(*Config)
	}{
		{"period=Foo", func(c *Config) { c.AnswerInputEnum = true }},
		{"sort=Foo", func(c *Config) { c.AnswerSort = true }},
		{"nsfw=maybe", func(c *Config) { c.AnswerInputBool = true }},
		{"ids=a", func(c *Config) { c.AnswerIDs = true }},
		{"query=a&query=b", func(c *Config) { c.AnswerQuery = true }},
	} {
		for _, serving := range []bool{true, false} {
			d := &Deps{}
			if _, err := d.ParseList(c.query, serving); v1ModelsOutcome(err) == "answer" {
				t.Errorf("%s (serving %v): answered with every switch off", c.query, serving)
			}
			c.set(&d.Config)
			if !d.Config.AnswersInput() {
				t.Errorf("%s: AnswersInput is false with its switch on", c.query)
			}
			if _, err := d.ParseList(c.query, serving); v1ModelsOutcome(err) != "answer" {
				t.Errorf("%s (serving %v): %v, want the answer with its switch on", c.query, serving, err)
			}
		}
	}
	if (Config{}).AnswersInput() {
		t.Error("AnswersInput is true with every switch off")
	}
}

// FEED_GO_V1_MODELS_ANSWER_QUERY, the handler's own 400 to a text query with `page` (after the
// schema and the paging guard's 429), with the handler's `private, no-store` for a truthy nsfw. Off:
// `v1-models-query` as before. Red before the change: always the fallback.
func TestV1ModelsAnswerQueryPage(t *testing.T) {
	on := v1ModelsProductionPorts
	on.AnswerQuery = true
	for _, c := range []struct {
		query, cacheControl string
	}{
		{"query=cat&page=2", ""},
		{"page=1&query=cat&cursor=5", ""},
		{"query=cat&page=2&nsfw=true", "private, no-store"},
	} {
		_, err := ParseListWith(c.query, on)
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.V1ModelsQueryPage || a.Status != 400 || string(a.Body) != nodeanswer.QueryPageBody ||
			a.CacheControl != c.cacheControl || reason(err) != "v1-models-query" {
			t.Errorf("%s: %+v %v, want the query-page 400 with Cache-Control %q", c.query, a, err, c.cacheControl)
		}
		if _, err := ParseListWith(c.query, v1ModelsProductionPorts); reason(err) != "v1-models-query" {
			t.Errorf("%s off: %v, want v1-models-query", c.query, err)
		} else if _, ok := nodeanswer.From(err); ok {
			t.Errorf("%s off: carries an answer", c.query)
		}
	}
	// The paging guard's 429 comes first (`page * limit > 1000`).
	if _, err := ParseListWith("query=cat&page=11&limit=100", on); reason(err) != "v1-models-page-limit" {
		t.Errorf("page limit with a text query: %v, want v1-models-page-limit", err)
	}
	if !(Config{AnswerQuery: true}).AnswersInput() {
		t.Error("AnswerQuery does not count as an input answer")
	}
}

// FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED: `sort=Recently Added` without a text query is
// getModelsRaw's first statement, throwBadRequestError('Recently Added sort requires a collectionId'),
// which handleEndpointError writes as `{"message":…}` under noStore's Cache-Control (whatever nsfw
// set before it), before any lookup. With a text query the search runs first: not ported. Off:
// `v1-models-sort` as before. Red before the change: always the fallback.
func TestServeListRecentlyAdded(t *testing.T) {
	ctx := context.Background()
	for _, q := range []string{"sort=Recently+Added", "sort=Recently%20Added&nsfw=true&username=nobody&tag=x"} {
		w := newTestWorld()
		d := w.deps(t)
		d.Config.AnswerSortRecentlyAdded = true
		_, err := ServeList(ctx, d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models", Host: "site.example.test", Serving: true})
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.V1ModelsRecentlyAdded || a.Status != 400 ||
			string(a.Body) != `{"message":"Recently Added sort requires a collectionId"}` || a.CacheControl != "no-store, max-age=0" {
			t.Errorf("%s: %+v (%v), want the Recently Added 400", q, a, err)
		}
		if len(w.db.Calls) != 0 {
			t.Errorf("%s: %d statements, want none", q, len(w.db.Calls))
		}
		d = newTestWorld().deps(t)
		if _, err := ServeList(ctx, d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models", Host: "site.example.test", Serving: true}); reason(err) != "v1-models-sort" {
			t.Errorf("%s off: %v, want v1-models-sort", q, err)
		} else if _, ok := nodeanswer.From(err); ok {
			t.Errorf("%s off: carries an answer", q)
		}
	}
	d := newTestWorld().deps(t)
	d.Config.AnswerSortRecentlyAdded, d.Config.ServeQuery, d.Search = true, true, &fakeSearcher{}
	if _, err := ServeList(ctx, d, d.Sources, ListRequest{Query: "sort=Recently+Added&query=x", Path: "/api/v1/models", Host: "site.example.test", Serving: true}); reason(err) != "v1-models-sort-recently-added-query" {
		t.Errorf("with a text query: %v, want v1-models-sort-recently-added-query", err)
	}
	a, ok := nodeanswer.From(ErrSortRecentlyAdded())
	if !ok || a.Kind != nodeanswer.V1ModelsRecentlyAdded {
		t.Errorf("ErrSortRecentlyAdded: %+v", a)
	}
}

// primaryUsers is a primary database holding the given users (the username lookup's statement).
func primaryUsers(users map[string]int) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "User" WHERE username`, Rows: func(args []any) (*testkit.Rows, error) {
		if id, ok := users[args[0].(string)]; ok {
			return testkit.NewRows([]string{"id"}, []any{int64(id)}), nil
		}
		return testkit.NewRows([]string{"id"}), nil
	}}}}
}

// FEED_GO_V1_MODELS_SERVE_USERNAME_MISS: getModelsRaw reads the user by username on the replica, then
// on the primary (dbWrite), and throws throwNotFoundError('User not found') when neither has it,
// written by handleEndpointError as `{"message":"User not found"}` under noStore. A user only the
// primary has is listed. Off, or with no primary, the miss falls back as before; with a text query
// the 404 is not ported. Red before the change: every replica miss was `v1-models-username-miss`.
func TestServeListUsernameMiss(t *testing.T) {
	ctx := context.Background()
	list := func(d *Deps, q string) error {
		_, err := ServeList(ctx, d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models", Host: "site.example.test", Serving: true})
		return err
	}
	// Found on the primary only: listed, the statement filtered by that user.
	w := newTestWorld()
	d := w.deps(t)
	primary := primaryUsers(map[string]int{"artist_one": 1001})
	d.Primary, d.Config.ServeUsernameMiss = primary, true
	if err := list(d, "username=Artist%20One"); err != nil {
		t.Fatalf("a user on the primary: %v (%s)", err, reason(err))
	}
	if len(primary.Calls) != 1 {
		t.Errorf("primary read %d times, want 1", len(primary.Calls))
	}
	// The user the primary named filters the statement (a lost id would list every user's models).
	if sql := w.modelStatement(t); !strings.Contains(sql, `mm."userId" = $`) {
		t.Errorf("a user on the primary: no user clause in:\n%s", sql)
	}
	// On neither: the 404, after the tag lookup (getModelsRaw's order).
	w = newTestWorld()
	w.raw[feed.BlockedTagsKey] = `[]`
	w.tagIDs = map[string]int{"style": 11}
	d = w.deps(t)
	d.Primary, d.Config.ServeUsernameMiss = primaryUsers(nil), true
	for _, q := range []string{"username=nobody", "username=nobody&tag=style&nsfw=true"} {
		err := list(d, q)
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.V1ModelsUserNotFound || a.Status != 404 || string(a.Body) != `{"message":"User not found"}` ||
			a.CacheControl != "no-store, max-age=0" || reason(err) != "v1-models-username-miss" {
			t.Errorf("%s: %+v (%v), want the 404", q, a, err)
		}
	}
	if !slices.Equal(w.tagNames, []string{"style"}) {
		t.Errorf("tag lookups %v, want the one before the 404", w.tagNames)
	}
	// Off, and on with no primary: the fallback, no answer.
	for name, edit := range map[string]func(*Deps){
		"off":        func(d *Deps) { d.Primary = primaryUsers(nil) },
		"no primary": func(d *Deps) { d.Config.ServeUsernameMiss = true },
	} {
		d := newTestWorld().deps(t)
		edit(d)
		err := list(d, "username=nobody")
		if _, ok := nodeanswer.From(err); ok || reason(err) != "v1-models-username-miss" {
			t.Errorf("%s: %v, want v1-models-username-miss without an answer", name, err)
		}
	}
	// A text query: the search runs before getModelsRaw, which may search again: the 404 is not
	// ported; a user the primary has is still listed.
	d = newTestWorld().deps(t)
	d.Primary, d.Config.ServeUsernameMiss, d.Config.ServeQuery, d.Search = primaryUsers(nil), true, true, &fakeSearcher{}
	if err := list(d, "username=nobody&query=x"); reason(err) != "v1-models-username-miss-query" {
		t.Errorf("with a text query: %v, want v1-models-username-miss-query", err)
	}
	a, ok := nodeanswer.From(ErrUserNotFound())
	if !ok || a.Kind != nodeanswer.V1ModelsUserNotFound {
		t.Errorf("ErrUserNotFound: %+v", a)
	}
}
