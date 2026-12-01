package v1models

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_MODELS_ANSWER_MALFORMED and _ANSWER_CURSOR: every query and cursor in
// testdata/golden/v1-models-malformed/status.json is judged by the app's own stack
// (gen-v1-models-malformed.mjs: modelsEndpointSchema over Next's req.query, getCursorClauses over the
// sort's ORDER BY). feed-go may answer a 400 only where the app's status is 400, and must answer the
// shapes the app refuses that production sends (the table below, each named with the reason it is
// handed back under today, which the answer keeps).

type malformedGolden struct {
	Queries []struct {
		Query  string          `json:"query"`
		Status json.RawMessage `json:"status"`
	} `json:"queries"`
	Cursors []struct {
		Sort, Cursor string
		Status       json.RawMessage `json:"status"`
	} `json:"cursors"`
}

func loadMalformedGolden(t *testing.T) malformedGolden {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/golden/v1-models-malformed/status.json")
	if err != nil {
		t.Fatal(err)
	}
	var g malformedGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Queries) < 100 || len(g.Cursors) < 25 {
		t.Fatalf("golden holds %d queries and %d cursors, want at least 100 and 25", len(g.Queries), len(g.Cursors))
	}
	return g
}

// productionPorts are the list switches production runs with (2026-12-01), plus AnswerMalformed.
func productionPorts(malformed bool) ListPorts {
	return ListPorts{AllowCommercialUse: true, PaidAccess: true, SupportsGeneration: true,
		AnswerInputEnum: true, AnswerSort: true, AnswerSortRecentlyAdded: true, AnswerInputBool: true,
		AnswerIDs: true, AnswerQuery: true, ServeQueryCursor: true, AnswerMalformed: malformed}
}

// malformedWant is, per golden query the app refuses, the reason feed-go hands it back under with the
// switch off, and whether the switch answers it with this service's 400 ("" reason: the query is
// already answered, or parsed, either way). Every 400 in the golden is listed.
var malformedWant = map[string]struct {
	reason string
	answer bool
}{
	"browsingLevel=31":                            {"v1-models-browsingLevel", true},
	"browsingLevel=":                              {"v1-models-browsingLevel", true},
	"browsingLevel=1&browsingLevel=2":             {"v1-models-browsingLevel", true},
	"collectionId=18945921":                       {"v1-models-collectionId", true},
	"collectionTagId=3":                           {"v1-models-collectionTagId", true},
	"allowNoCredit=true":                          {"v1-models-allowNoCredit", true},
	"allowDerivatives=false":                      {"v1-models-allowDerivatives", true},
	"allowDifferentLicense=1":                     {"v1-models-allowDifferentLicense", true},
	"pending=true":                                {"v1-models-pending", true},
	"disablePoi=false":                            {"v1-models-disablePoi", true},
	"disableMinor=true":                           {"v1-models-disableMinor", true},
	"isFeatured=true":                             {"v1-models-isFeatured", true},
	"poiOnly=true":                                {"v1-models-poiOnly", true},
	"minorOnly=true":                              {"v1-models-minorOnly", true},
	"excludedModelIds=1":                          {"v1-models-excludedModelIds", true},
	"excludedUserIds=1&excludedUserIds=2":         {"v1-models-excludedUserIds", true},
	"excludedTagIds=5":                            {"v1-models-excludedTagIds", true},
	"excludedImageIds=":                           {"v1-models-excludedImageIds", true},
	"limit=1&limit=2":                             {"v1-models-input-number", true},
	"page=1&page=2":                               {"v1-models-input-number", true},
	"rating=1&rating=2":                           {"v1-models-rating", true},
	"cursor=1&cursor=2":                           {"v1-models-input-duplicate", true},
	"tag=assets&tag=tool":                         {"v1-models-input-duplicate", true},
	"tagname=a&tagname=b":                         {"v1-models-tagname", true},
	"user=a&user=b":                               {"v1-models-user", true},
	"username=a&username=b":                       {"v1-models-input-duplicate", true},
	"sort=Newest&sort=Newest":                     {"v1-models-input-duplicate", true},
	"period=Year&period=Month":                    {"v1-models-input-duplicate", true},
	"periodMode=stats&periodMode=stats":           {"v1-models-input-duplicate", true},
	"checkpointType=Trained&checkpointType=Merge": {"v1-models-checkpointType", true},
	"availability=Public&availability=Public":     {"v1-models-availability", true},
	"nsfw=true&nsfw=false":                        {"v1-models-input-duplicate", true},
	"hidePaid=true&hidePaid=true":                 {"v1-models-hidePaid", true},
	"onSale=1&onSale=0":                           {"v1-models-onSale", true},
	"limit=200":                                   {"v1-models-limit", true},
	"limit=101":                                   {"v1-models-limit", true},
	"limit=99999999999":                           {"v1-models-input-number", true},
	"limit=None":                                  {"v1-models-input-number", true},
	"limit=1%22":                                  {"v1-models-input-number", true},
	"limit=100%26types%3DLORA":                    {"v1-models-input-number", true},
	"limit=-5":                                    {"v1-models-input-number", true},
	"page=0":                                      {"v1-models-input-number", true},
	"page=00":                                     {"v1-models-input-number", true},
	"page=":                                       {"v1-models-input-number", true},
	"page=-1":                                     {"v1-models-input-number", true},
	"page=abc":                                    {"v1-models-input-number", true},
	"rating=Mature":                               {"v1-models-rating", true},
	"rating=all":                                  {"v1-models-rating", true},
	"checkpointType=BOGUS":                        {"v1-models-checkpointType", true},
	"checkpointType=":                             {"v1-models-checkpointType", true},
	"availability=Bogus":                          {"v1-models-availability", true},
	"availability=":                               {"v1-models-availability", true},
	"types=LoRA&types=Checkpoint":                 {"v1-models-input-enum-array", true},
	"types=Checkpoint&types=LoRA":                 {"v1-models-input-enum-array", true},
	"status=Published&status=Foo":                 {"v1-models-input-enum-array", true},
	"fileFormats=SafeTensor":                      {"v1-models-fileFormats", true},
	"fileFormats=Pt&fileFormats=Pt":               {"v1-models-fileFormats", true},
	"collectionItemStatus=ACCEPTED":               {"v1-models-collectionItemStatus", true},
	"collectionItemStatus=ACCEPTED&collectionItemStatus=FOO": {"v1-models-collectionItemStatus", true},
	"modelVersionIds=abc":        {"v1-models-modelVersionIds", true},
	"modelVersionIds=1,x":        {"v1-models-modelVersionIds", true},
	"hidePaid=maybe":             {"v1-models-hidePaid", true},
	"onSale=yes2":                {"v1-models-onSale", true},
	"needsReview=x":              {"v1-models-needsReview", true},
	"fromPlatform=nope":          {"v1-models-fromPlatform", true},
	"newCreators=2":              {"v1-models-newCreators", true},
	"browsingLevel=1&types=LoRA": {"v1-models-browsingLevel", true},
	"browsingLevel=31&limit=50&nsfw=true&sort=Newest": {"v1-models-browsingLevel", true},
	"browsingLevel=1&query=cat&page=2":                {"v1-models-browsingLevel", true},
	"browsingLevel=1&page=20&limit=100":               {"v1-models-browsingLevel", true},
	// Already answered with the app's own body (issues.go), which stands.
	// A signed-out caller naming favorites gets the handler's authedOnly 401, before its schema.
	"favorites=true&favorites=true": {"", false},
	"sort=Downloads":                {"", false},
	"period=week":                   {"", false},
	"ids=1,b":                       {"", false},
}

func TestMalformedQueriesAgainstTheApp(t *testing.T) {
	g := loadMalformedGolden(t)
	refused := 0
	for _, c := range g.Queries {
		appRefuses := string(c.Status) == "400"
		off, offErr := ParseListWith(c.Query, productionPorts(false))
		_, onErr := ParseListWith(c.Query, productionPorts(true))
		a, answered := nodeanswer.From(onErr)
		mine := answered && a.Kind == nodeanswer.V1ModelsMalformed
		if mine && !appRefuses {
			t.Errorf("%q: answered 400, the app accepts it", c.Query)
		}
		if !appRefuses {
			continue
		}
		refused++
		w, listed := malformedWant[c.Query]
		if !listed {
			t.Errorf("%q: the app refuses it; not in malformedWant", c.Query)
			continue
		}
		if mine != w.answer {
			t.Errorf("%q: answered=%v (%v), want %v", c.Query, mine, onErr, w.answer)
		}
		if !w.answer {
			continue
		}
		if off != nil || fallback.Reason(offErr) != w.reason {
			t.Errorf("%q: off %q, want the fallback %q", c.Query, fallback.Reason(offErr), w.reason)
		}
		if fallback.Reason(onErr) != w.reason {
			t.Errorf("%q: answer over %q, want over %q", c.Query, fallback.Reason(onErr), w.reason)
		}
		if a.Status != 400 || a.CacheControl != "" || a.Preflight {
			t.Errorf("%q: answer %+v, want a 400 under the wrapper's Cache-Control", c.Query, a)
		}
	}
	if refused != len(malformedWant) {
		t.Errorf("the golden refuses %d queries, malformedWant lists %d", refused, len(malformedWant))
	}
}

// The body names the first refused key in query order; literal.
func TestMalformedBody(t *testing.T) {
	for q, want := range map[string]string{
		"browsingLevel=31":                     `{"error":"Invalid query parameter: browsingLevel"}`,
		"limit=50&collectionId=3&pending=true": `{"error":"Invalid query parameter: collectionId"}`,
		"tag=a&tag=b&browsingLevel=1":          `{"error":"Invalid query parameter: tag"}`,
		"types=LORA&types=Lora&sort=Newest":    `{"error":"Invalid query parameter: types"}`,
		"limit=200":                            `{"error":"Invalid query parameter: limit"}`,
	} {
		_, err := ParseListWith(q, productionPorts(true))
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.V1ModelsMalformed || string(a.Body) != want {
			t.Errorf("%q: %+v %v, want body %s", q, a, err, want)
		}
	}
}

// What the switch leaves as it was: the authedOnly 401 the handler writes before its schema, a key
// named after an Object.prototype member, and a query the schema accepts but this port does not read.
func TestMalformedLeaves(t *testing.T) {
	for q, want := range map[string]struct {
		reason string
		kind   nodeanswer.Kind
	}{
		"browsingLevel=1&favorites=true":    {"v1-models-authed-only", nodeanswer.V1ModelsAuthedOnly},
		"favorites=true&browsingLevel=1":    {"v1-models-authed-only", nodeanswer.V1ModelsAuthedOnly},
		"browsingLevel=1&constructor=x":     {"v1-models-browsingLevel", ""},
		"__proto__=x&limit=200":             {"v1-models-limit", ""},
		"hidePaid=true":                     {"v1-models-hidePaid", ""},
		"user=konflikti":                    {"v1-models-user", ""},
		"limit=1.5":                         {"v1-models-input-number", ""},
		"rating=5":                          {"v1-models-rating", ""},
		"hidePaid=%20true":                  {"v1-models-hidePaid", ""},
		"limit=%EF%BC%92%EF%BC%90%EF%BC%90": {"v1-models-input-number", ""},
	} {
		_, err := ParseListWith(q, productionPorts(true))
		a, _ := nodeanswer.From(err)
		if fallback.Reason(err) != want.reason || a.Kind != want.kind {
			t.Errorf("%q: %q kind %q, want %q kind %q", q, fallback.Reason(err), a.Kind, want.reason, want.kind)
		}
	}
}

// Off, nothing is marked: every golden query keeps the error it had.
func TestMalformedOff(t *testing.T) {
	g := loadMalformedGolden(t)
	for _, c := range g.Queries {
		_, err := ParseListWith(c.Query, productionPorts(false))
		if a, ok := nodeanswer.From(err); ok && a.Kind == nodeanswer.V1ModelsMalformed {
			t.Errorf("%q: marked with the switch off", c.Query)
		}
	}
}

// The cursors: feed-go answers 400 only where getCursorClauses throws its 400, and answers every such
// cursor but the ones a date token decides (none in the golden: a date token decides only when no other
// token is refused).
func TestCursorRefusedAgainstTheApp(t *testing.T) {
	g := loadMalformedGolden(t)
	for _, c := range g.Cursors {
		appRefuses := string(c.Status) == "400"
		_, _, err := RawQuery(&RawInput{Sort: c.Sort, Cursor: c.Cursor})
		a, answered := nodeanswer.From(err)
		mine := answered && a.Kind == nodeanswer.V1ModelsCursorRefused
		if mine != appRefuses {
			t.Errorf("%s %q: answered=%v (%v), app refuses=%v", c.Sort, c.Cursor, mine, err, appRefuses)
		}
		if mine && (fallback.Reason(err) != "v1-models-cursor" || a.Status != 400 ||
			string(a.Body) != `{"message":"Invalid cursor: the cursor does not fit this sort"}` ||
			a.CacheControl != "no-store, max-age=0") {
			t.Errorf("%s %q: %+v over %q", c.Sort, c.Cursor, a, fallback.Reason(err))
		}
	}
}

// A cursor whose only doubtful token is a date this port does not read (`0-` reads as a date in the
// app) stays the plain fallback.
func TestCursorUndecidedStaysFallback(t *testing.T) {
	for _, c := range []string{"0-|5", " 5|6"} {
		_, _, err := RawQuery(&RawInput{Sort: SortNewest, Cursor: c})
		if _, ok := nodeanswer.From(err); ok || fallback.Reason(err) != "v1-models-cursor" {
			t.Errorf("%q: %v, want the plain v1-models-cursor fallback", c, err)
		}
	}
}
