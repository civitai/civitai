package sitesearch

import (
	"slices"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Every schema refusal ParseBody reports is a certain one (Refused), carrying the search-input-invalid
// reason; the reader's own scan failures are not.
func TestRefusedMarksSchemaRefusals(t *testing.T) {
	for _, c := range []struct {
		route Route
		body  string
	}{
		{RouteSearch, `{"q":5}`},
		{RouteSearch, `{"hitsPerPage":101}`},
		{RouteSearch, `{"cropLength":-1}`},
		{RouteSearch, `{"limit":9007199254740992}`},
		{RouteSearch, `{"sort":["a",1]}`},
		{RouteSearch, `{"filter":[["a",["b"]]]}`},
		{RouteSearch, `"q"`},
		{RouteMulti, `{"queries":[]}`},
		{RouteMulti, `{"queries":{}}`},
		{RouteFacet, `{"q":"t"}`},
	} {
		_, err := ParseBody(c.route, "tools_v2", []byte(c.body))
		if fallback.Reason(err) != "search-input-invalid" || !Refused(err) {
			t.Errorf("%s: %v (refused %v), want a certain search-input-invalid", c.body, err, Refused(err))
		}
	}
	if err := unproven("q", "q: string"); fallback.Reason(err) != "search-input-invalid" || Refused(err) {
		t.Errorf("unproven: %v refused %v, want the reason without the mark", err, Refused(err))
	}
	if _, err := ParseBody(RouteSearch, "tools_v2", []byte(`{"q":"t","q":"u"}`)); Refused(err) {
		t.Errorf("duplicate key: %v marked refused", err)
	}
}

// RawQueryTexts is siteSearchQueries over JSON.parse's value.
func TestRawQueryTexts(t *testing.T) {
	for _, c := range []struct {
		body string
		want []string
		ok   bool
	}{
		{`{"q":"cat","hitsPerPage":101}`, []string{"cat"}, true},
		{`{"q":5}`, nil, true},
		{`{"queries":[{"q":"a"},{"q":1},"x",null,[],{"q":"b\n"}]}`, []string{"a", "b\n"}, true},
		{`{"queries":{"q":"x"},"q":"top"}`, []string{"top"}, true},
		{`{"queries":[]}`, nil, true},
		{`[{"q":"x"}]`, nil, true},
		{`"q"`, nil, true},
		{` { "q" : "spaced" } `, []string{"spaced"}, true},
		{`{"q":"\u00e9"}`, []string{"é"}, true},
		{`{"q":"a","q":"b"}`, nil, false},
		{`{"q":"\ud83d\ude00"}`, nil, false},
		{`{"q":"😀"}`, []string{"😀"}, true},
		{`{"queries":[{"q":"\uDC00"}]}`, nil, false},
		{`{"q":"\\ud800"}`, []string{`\ud800`}, true},
	} {
		got, ok := RawQueryTexts([]byte(c.body))
		if ok != c.ok || !slices.Equal(got, c.want) {
			t.Errorf("%s: %q %v, want %q %v", c.body, got, ok, c.want, c.ok)
		}
	}
}

// rejectionOf passes a 4xx (but 401 and 403) whose body is a flat, name-keyed JSON object, written as
// JSON.stringify writes it again.
func TestRejectionOf(t *testing.T) {
	for _, c := range []struct {
		status int
		body   string
		want   string
		ok     bool
	}{
		{400, `{"message":"bad","code":"invalid_search_filter","type":"invalid_request","link":"https://x.test/e"}`, `{"message":"bad","code":"invalid_search_filter","type":"invalid_request","link":"https://x.test/e"}`, true},
		{404, " {\"message\" : \"gone\",\t\"b\":true,\"z\":null}\n", `{"message":"gone","b":true,"z":null}`, true},
		{400, `{"message":"a\/b \u00e9 \u0001 \"q\""}`, `{"message":"a/b é \u0001 \"q\""}`, true},
		{400, `{"n":1.50}`, "", false},
		{400, `{"n":1}`, "", false},
		{400, `{"m":"\ud800"}`, "", false},
		{499, `{}`, `{}`, true},
		{401, `{"message":"x"}`, "", false},
		{403, `{"message":"x"}`, "", false},
		{500, `{"message":"x"}`, "", false},
		{399, `{"message":"x"}`, "", false},
		{400, `["x"]`, "", false},
		{400, `"x"`, "", false},
		{400, `{"e":{"m":1}}`, "", false},
		{400, `{"e":[1]}`, "", false},
		{400, `{"a":1,"a":2}`, "", false},
		{400, `{"1":"x"}`, "", false},
		{400, `{"01":"x"}`, `{"01":"x"}`, true},
		{400, "{\"m\":\"\xff\"}", "", false},
		{400, `{"m":`, "", false},
	} {
		got, ok := rejectionOf(c.status, []byte(c.body))
		if ok != c.ok || (ok && (got.Status != c.status || string(got.Body) != c.want)) {
			t.Errorf("%d %s: %+v %v, want %s %v", c.status, c.body, got, ok, c.want, c.ok)
		}
	}
}
