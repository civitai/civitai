package sitesearch

import (
	"context"
	"testing"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// jsonObjectBytes is readJsonObjectBytes's check, case for case: only the brackets past the four JSON
// whitespace bytes are read, never the JSON or UTF-8 between them.
func TestJSONObjectBytes(t *testing.T) {
	cases := []struct {
		body string
		want bool
	}{
		{`{}`, true},
		{" \t\r\n{\"a\":1}\n ", true},
		{`{"a":`, false},
		{`{"a":}`, true},
		{"{\"a\":\"\xff\"}", true},
		{`{`, false},
		{`}`, false},
		{` { `, false},
		{``, false},
		{`   `, false},
		{`[]`, false},
		{`"{}"`, false},
		{"\xef\xbb\xbf{}", false},
		{"\f{}", false},
		{"{}\x00", false},
	}
	for _, c := range cases {
		if got := jsonObjectBytes([]byte(c.body)); got != c.want {
			t.Errorf("jsonObjectBytes(%q) = %v, want %v", c.body, got, c.want)
		}
	}
}

// Request.Passthrough is Node's passthrough decision: a multi-search none of whose indexes needs
// shaping for the viewer, an index search whose index does not, every facet search.
func TestRequestPassthrough(t *testing.T) {
	signedOut := ViewerOf(Session{})      // a capped viewer: articles, users, comics, bounties shape
	uncapped := Viewer{UserID: 3, Cap: 0} // nothing capped: only models and collections may shape
	cases := []struct {
		name  string
		route Route
		index string
		body  string
		v     Viewer
		want  bool
	}{
		{"search tools signed out", RouteSearch, ToolsIndex, `{"q":"t"}`, signedOut, true},
		{"search articles signed out", RouteSearch, ArticlesIndex, `{"q":"t"}`, signedOut, false},
		{"search articles uncapped", RouteSearch, ArticlesIndex, `{"q":"t"}`, uncapped, true},
		{"search models uncapped", RouteSearch, ModelsIndex, `{"q":"t"}`, uncapped, false},
		{"facet models", RouteFacet, ModelsIndex, `{"facetName":"type"}`, signedOut, true},
		{"multi tools only", RouteMulti, "", `{"queries":[{"indexUid":"tools_v2","q":""}]}`, signedOut, true},
		{"multi tools and articles signed out", RouteMulti, "", `{"queries":[{"indexUid":"tools_v2"},{"indexUid":"articles_v5"}]}`, signedOut, false},
		{"multi tools and articles uncapped", RouteMulti, "", `{"queries":[{"indexUid":"tools_v2"},{"indexUid":"articles_v5"}]}`, uncapped, true},
		{"multi with models", RouteMulti, "", `{"queries":[{"indexUid":"tools_v2"},{"indexUid":"models_v9"}]}`, uncapped, false},
	}
	for _, c := range cases {
		req, err := ParseBody(c.route, c.index, []byte(c.body))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := req.Passthrough(c.v); got != c.want {
			t.Errorf("%s: Passthrough %v, want %v", c.name, got, c.want)
		}
	}
}

// With Node's passthrough on, a request Node passes through is answered with the backend's bytes as
// they came (the whitespace around them, an invalid UTF-8 byte and a hit that is not an object
// included, as Node's res.end(raw) sends them); with it off, the same body is checked in full and
// handed back. A request Node shapes is shaped either way.
func TestComputeFollowsNodePassthrough(t *testing.T) {
	signedOut := ViewerOf(Session{})
	raw := " {\"hits\":[7,{\"id\":1,\"name\":\"\xff\"}],\"query\":\"t\"}\n"

	tools, err := ParseBody(RouteSearch, ToolsIndex, []byte(`{"q":"t"}`))
	if err != nil {
		t.Fatal(err)
	}
	up := &fakeUpstream{res: &Response{Status: 200, Body: []byte(raw)}}
	ans, err := Compute(context.Background(), up, tools, signedOut, true)
	if err != nil {
		t.Fatalf("passthrough on: %v", err)
	}
	if string(ans.Body) != raw {
		t.Errorf("passthrough on: %q, want the backend's bytes %q", ans.Body, raw)
	}
	if ans.Call.Path != "/indexes/tools_v2/search" {
		t.Errorf("passthrough on: call %q", ans.Call.Path)
	}
	if _, err := Compute(context.Background(), up, tools, signedOut, false); fallback.Reason(err) != "search-upstream-shape" {
		t.Errorf("passthrough off: %v, want search-upstream-shape", err)
	}

	// Not an object past the whitespace: handed back, as Node's check refuses it.
	for _, body := range []string{`[]`, ` {"hits":[] `, ``} {
		up := &fakeUpstream{res: &Response{Status: 200, Body: []byte(body)}}
		if _, err := Compute(context.Background(), up, tools, signedOut, true); fallback.Reason(err) != "search-upstream-shape" {
			t.Errorf("passthrough on, body %q: %v, want search-upstream-shape", body, err)
		}
	}
	// A non-200 is the status hand-back first, passthrough or not.
	up500 := &fakeUpstream{res: &Response{Status: 503, Body: []byte(`{}`)}}
	if _, err := Compute(context.Background(), up500, tools, signedOut, true); fallback.Reason(err) != "search-upstream-status" {
		t.Errorf("passthrough on, 503: %v, want search-upstream-status", err)
	}

	// A models search is shaped (sfwName removed) with Node's passthrough on: Node shapes it too.
	models, err := ParseBody(RouteSearch, ModelsIndex, []byte(`{"q":"cat"}`))
	if err != nil {
		t.Fatal(err)
	}
	upm := &fakeUpstream{res: &Response{Status: 200, Body: []byte(`{"hits":[{"id":1,"name":"R","sfwName":"S"}],"query":"cat"}`)}}
	ans, err = Compute(context.Background(), upm, models, signedOut, true)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"hits":[{"id":1,"name":"S"}],"query":"cat"}`; string(ans.Body) != want {
		t.Errorf("models with passthrough on: %s, want %s", ans.Body, want)
	}

	// A multi-search with a capped index is shaped; one of tools only passes through.
	multi, err := ParseBody(RouteMulti, "", []byte(`{"queries":[{"indexUid":"tools_v2"},{"indexUid":"articles_v5"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	upMulti := &fakeUpstream{res: &Response{Status: 200, Body: []byte(" " + `{"results":[{"indexUid":"tools_v2","hits":[]},{"indexUid":"articles_v5","hits":[{"id":2,"user":{"image":"a"}}]}]}`)}}
	ans, err = Compute(context.Background(), upMulti, multi, signedOut, true)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"results":[{"indexUid":"tools_v2","hits":[]},{"indexUid":"articles_v5","hits":[{"id":2,"user":{"image":null,"profilePicture":null}}]}]}`; string(ans.Body) != want {
		t.Errorf("capped multi with passthrough on: %s, want %s", ans.Body, want)
	}
	toolsOnly, err := ParseBody(RouteMulti, "", []byte(`{"queries":[{"indexUid":"tools_v2"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	rawMulti := `{"results":[{"indexUid":"tools_v2","hits":[{"id":3,"name":"x"}],"processingTimeMs":5.0}]}` + "\r\n"
	upTools := &fakeUpstream{res: &Response{Status: 200, Body: []byte(rawMulti)}}
	ans, err = Compute(context.Background(), upTools, toolsOnly, signedOut, true)
	if err != nil || string(ans.Body) != rawMulti {
		t.Errorf("tools multi with passthrough on: %q (%v), want %q", ans.Body, err, rawMulti)
	}
	ans, err = Compute(context.Background(), upTools, toolsOnly, signedOut, false)
	if want := rawMulti[:len(rawMulti)-2]; err != nil || string(ans.Body) != want {
		t.Errorf("tools multi with passthrough off: %q (%v), want %q (trimmed)", ans.Body, err, want)
	}
}

// The compute's phases on a sampled request: `search validate` (marked when it made only Node's
// passthrough check) and, on the full path, `search shape`, each with the bytes it worked on.
func TestComputePhaseSpans(t *testing.T) {
	signedOut := ViewerOf(Session{})
	tools, err := ParseBody(RouteSearch, ToolsIndex, []byte(`{"q":"t"}`))
	if err != nil {
		t.Fatal(err)
	}
	body := `{"hits":[],"query":"t"}`
	for _, passthrough := range []bool{false, true} {
		rec := tracetest.NewSpanRecorder()
		tp := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()), sdktrace.WithSpanProcessor(rec))
		ctx, root := tp.Tracer("test").Start(context.Background(), "serve site-search")
		up := &fakeUpstream{res: &Response{Status: 200, Body: []byte(body)}}
		if _, err := Compute(ctx, up, tools, signedOut, passthrough); err != nil {
			t.Fatal(err)
		}
		root.End()
		names := map[string]sdktrace.ReadOnlySpan{}
		for _, sp := range rec.Ended() {
			names[sp.Name()] = sp
		}
		v, ok := names["search validate"]
		if !ok {
			t.Fatalf("passthrough %v: no search validate span", passthrough)
		}
		a := attrsOf(v)
		if a["feed_go.response.bytes"].AsInt64() != int64(len(body)) || a["feed_go.search.passthrough"].AsBool() != passthrough {
			t.Errorf("passthrough %v: search validate attributes %v", passthrough, a)
		}
		_, shaped := names["search shape"]
		if shaped == passthrough {
			t.Errorf("passthrough %v: search shape span present %v", passthrough, shaped)
		}
		if shaped && attrsOf(names["search shape"])["feed_go.response.bytes"].AsInt64() != int64(len(body)) {
			t.Errorf("search shape attributes %v", attrsOf(names["search shape"]))
		}
	}
}
