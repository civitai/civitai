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
// (gen-v1-models-malformed.mjs: modelsEndpointSchema over Next's req.query and the handler's
// `{ error: ZodError }` write; getCursorClauses over the sort's ORDER BY and handleEndpointError's
// `{ message }`). feed-go may answer only where the app answers 400, and then with the app's body, byte
// for byte; and it must answer the shapes listed below, each named with the reason it is handed back
// under today (which the answer keeps).

type malformedGolden struct {
	Queries []struct {
		Query  string          `json:"query"`
		Status json.RawMessage `json:"status"`
		Body   string          `json:"body"`
	} `json:"queries"`
	Cursors []struct {
		Sort, Cursor, Body string
		Status             json.RawMessage `json:"status"`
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
	if len(g.Queries) < 120 || len(g.Cursors) < 30 {
		t.Fatalf("golden holds %d queries and %d cursors, want at least 120 and 30", len(g.Queries), len(g.Cursors))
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
// switch off, and whether the switch answers it. Every 400 in the golden is listed.
var malformedWant = map[string]struct {
	reason string
	answer bool
}{
	"browsingLevel=31":                             {"v1-models-browsingLevel", true},
	"browsingLevel=":                               {"v1-models-browsingLevel", true},
	"browsingLevel=1&browsingLevel=2":              {"v1-models-browsingLevel", true},
	"collectionId=18945921":                        {"v1-models-collectionId", true},
	"collectionTagId=3":                            {"v1-models-collectionTagId", true},
	"allowNoCredit=true":                           {"v1-models-allowNoCredit", true},
	"allowDerivatives=false":                       {"v1-models-allowDerivatives", true},
	"allowDifferentLicense=1":                      {"v1-models-allowDifferentLicense", true},
	"pending=true":                                 {"v1-models-pending", true},
	"disablePoi=false":                             {"v1-models-disablePoi", true},
	"disableMinor=true":                            {"v1-models-disableMinor", true},
	"isFeatured=true":                              {"v1-models-isFeatured", true},
	"poiOnly=true":                                 {"v1-models-poiOnly", true},
	"minorOnly=true":                               {"v1-models-minorOnly", true},
	"downloadDisabled=true":                        {"v1-models-downloadDisabled", true},
	"excludedModelIds=1":                           {"v1-models-excludedModelIds", true},
	"excludedUserIds=1&excludedUserIds=2":          {"v1-models-excludedUserIds", true},
	"excludedTagIds=5":                             {"v1-models-excludedTagIds", true},
	"excludedImageIds=":                            {"v1-models-excludedImageIds", true},
	"limit=1&limit=2":                              {"v1-models-input-number", true},
	"page=1&page=2":                                {"v1-models-input-number", true},
	"rating=1&rating=2":                            {"v1-models-rating", true},
	"cursor=1&cursor=2":                            {"v1-models-input-duplicate", true},
	"tag=assets&tag=tool":                          {"v1-models-input-duplicate", true},
	"tagname=a&tagname=b":                          {"v1-models-tagname", true},
	"user=a&user=b":                                {"v1-models-user", true},
	"username=a&username=b":                        {"v1-models-input-duplicate", true},
	"sort=Newest&sort=Newest":                      {"v1-models-input-duplicate", true},
	"period=Year&period=Month":                     {"v1-models-input-duplicate", true},
	"periodMode=stats&periodMode=stats":            {"v1-models-input-duplicate", true},
	"checkpointType=Trained&checkpointType=Merge":  {"v1-models-checkpointType", true},
	"availability=Public&availability=Public":      {"v1-models-availability", true},
	"nsfw=true&nsfw=false":                         {"v1-models-input-duplicate", true},
	"hidePaid=true&hidePaid=true":                  {"v1-models-hidePaid", true},
	"onSale=1&onSale=0":                            {"v1-models-onSale", true},
	"limit=200":                                    {"v1-models-limit", true},
	"limit=101":                                    {"v1-models-limit", true},
	"limit=99999999999":                            {"v1-models-input-number", true},
	"limit=None":                                   {"v1-models-input-number", true},
	"limit=1%22":                                   {"v1-models-input-number", true},
	"limit=100%26types%3DLORA":                     {"v1-models-input-number", true},
	"limit=-5":                                     {"v1-models-input-number", true},
	"page=0":                                       {"v1-models-input-number", true},
	"page=00":                                      {"v1-models-input-number", true},
	"page=":                                        {"v1-models-input-number", true},
	"page=-1":                                      {"v1-models-input-number", true},
	"page=abc":                                     {"v1-models-input-number", true},
	"rating=Mature":                                {"v1-models-rating", true},
	"rating=all":                                   {"v1-models-rating", true},
	"checkpointType=BOGUS":                         {"v1-models-checkpointType", true},
	"checkpointType=":                              {"v1-models-checkpointType", true},
	"availability=Bogus":                           {"v1-models-availability", true},
	"availability=":                                {"v1-models-availability", true},
	"types=LoRA&types=Checkpoint":                  {"v1-models-input-enum-array", true},
	"types=Checkpoint&types=LoRA":                  {"v1-models-input-enum-array", true},
	"status=Published&status=Foo":                  {"v1-models-input-enum-array", true},
	"types=Foo&types=LORA&types=Bar":               {"v1-models-input-enum-array", true},
	"status=Foo&status=Bar&status=Published":       {"v1-models-input-enum-array", true},
	"types=LORA&types=Foo&status=Foo&status=Draft": {"v1-models-input-enum-array", true},
	"fileFormats=SafeTensor":                       {"v1-models-fileFormats", true},
	"fileFormats=Pt&fileFormats=Pt":                {"v1-models-fileFormats", true},
	"collectionItemStatus=ACCEPTED":                {"v1-models-collectionItemStatus", true},
	"collectionItemStatus=ACCEPTED&collectionItemStatus=FOO": {"v1-models-collectionItemStatus", true},
	"modelVersionIds=abc": {"v1-models-modelVersionIds", true},
	"modelVersionIds=1,x": {"v1-models-modelVersionIds", true},
	"hidePaid=maybe":      {"v1-models-hidePaid", true},
	"onSale=yes2":         {"v1-models-onSale", true},
	"needsReview=x":       {"v1-models-needsReview", true},
	"fromPlatform=nope":   {"v1-models-fromPlatform", true},
	"newCreators=2":       {"v1-models-newCreators", true},
	"limit=1e3":           {"v1-models-input-number", true},
	"page=0x0":            {"v1-models-input-number", true},
	"rating=0b2":          {"v1-models-rating", true},
	"nsfw=true&browsingLevel=1&limit=200&sortBy=Newest":                                    {"v1-models-browsingLevel", true},
	"limit=200&browsingLevel=1":                                                            {"v1-models-browsingLevel", true},
	"excludedTagIds=1&excludedTagIds=x&ids=a,2,b&page=0":                                   {"v1-models-excludedTagIds", true},
	"types=LORA&types=Foo&browsingLevel=1":                                                 {"v1-models-browsingLevel", true},
	"hidePaid=maybe&onSale=1&period=Foo":                                                   {"v1-models-hidePaid", true},
	"modelVersionIds=1&modelVersionIds=x&fileFormats=Pt&fileFormats=GGUF&fileFormats=Nope": {"v1-models-modelVersionIds", true},
	"allowCommercialUse=Sell&allowCommercialUse=Nope&collectionId=3":                       {"v1-models-collectionId", true},
	"cursor=1&cursor=2&limit=1&limit=2&tag=a&tag=b":                                        {"v1-models-input-duplicate", true},
	"browsingLevel=1&types=LoRA":                                                           {"v1-models-browsingLevel", true},
	"browsingLevel=31&limit=50&nsfw=true&sort=Newest":                                      {"v1-models-browsingLevel", true},
	"browsingLevel=1&query=cat&page=2":                                                     {"v1-models-browsingLevel", true},
	"browsingLevel=1&page=20&limit=100":                                                    {"v1-models-browsingLevel", true},
	// Not answered: Number()'s Infinity (its issue names the value), and a boolean with whitespace
	// (whether stringbool trims is not read here). Each keeps its fallback.
	"limit=Infinity":                   {"v1-models-input-number", false},
	"rating=Infinity":                  {"v1-models-rating", false},
	"rating=-Infinity":                 {"v1-models-rating", false},
	"page=Infinity":                    {"v1-models-input-number", false},
	"hidePaid=%20true&browsingLevel=1": {"v1-models-hidePaid", false},
	// Already answered with the app's body (issues.go), which stands.
	"sort=Downloads": {"", false},
	"period=week":    {"", false},
	"ids=1,b":        {"", false},
	// A signed-out caller naming favorites gets the handler's authedOnly 401, before its schema.
	"favorites=true&favorites=true": {"", false},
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
		if w.reason == "" {
			continue
		}
		if off != nil || fallback.Reason(offErr) != w.reason {
			t.Errorf("%q: off %q, want the fallback %q", c.Query, fallback.Reason(offErr), w.reason)
		}
		if fallback.Reason(onErr) != w.reason {
			t.Errorf("%q: on %q, want %q", c.Query, fallback.Reason(onErr), w.reason)
		}
		if !mine {
			continue
		}
		if a.Status != 400 || a.CacheControl != "" || a.Preflight {
			t.Errorf("%q: answer %+v, want a 400 under the wrapper's Cache-Control", c.Query, a)
		}
		if string(a.Body) != c.Body {
			t.Errorf("%q: body\n %s\nthe app's\n %s", c.Query, a.Body, c.Body)
		}
	}
	if refused != len(malformedWant) {
		t.Errorf("the golden refuses %d queries, malformedWant lists %d", refused, len(malformedWant))
	}
}

// A literal body, so the golden's own encoding is not the only witness: browsingLevel's issue (the
// body civitai.com answered `browsingLevel=1` with, 2026-12-01).
func TestMalformedBodyLiteral(t *testing.T) {
	const want = `{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n` +
		`    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected number, received string\"\n  }\n]"}}`
	_, err := ParseListWith("browsingLevel=1", productionPorts(true))
	a, ok := nodeanswer.From(err)
	if !ok || a.Kind != nodeanswer.V1ModelsMalformed || string(a.Body) != want {
		t.Errorf("browsingLevel=1: %+v (%s), want body %s", a, a.Body, want)
	}
}

// What the switch leaves as it was: the authedOnly 401 the handler writes before its schema, a key
// named after an Object.prototype member, a value Number() reads outside ASCII, and queries the schema
// accepts but this port does not read.
func TestMalformedLeaves(t *testing.T) {
	for q, want := range map[string]struct {
		reason string
		kind   nodeanswer.Kind
	}{
		// The handler's 401 comes first: never this 400 (the parse stops at browsingLevel, handed back).
		"browsingLevel=1&favorites=true":    {"v1-models-browsingLevel", ""},
		"favorites=true&browsingLevel=1":    {"v1-models-authed-only", nodeanswer.V1ModelsAuthedOnly},
		"browsingLevel=1&constructor=x":     {"v1-models-browsingLevel", ""},
		"__proto__=x&limit=200":             {"v1-models-limit", ""},
		"hidePaid=true":                     {"v1-models-hidePaid", ""},
		"user=konflikti":                    {"v1-models-user", ""},
		"limit=1.5":                         {"v1-models-input-number", ""},
		"rating=5":                          {"v1-models-rating", ""},
		"limit=%EF%BC%92%EF%BC%90%EF%BC%90": {"v1-models-input-number", ""},
		"browsingLevel=1&ids=%E2%91%A0":     {"v1-models-browsingLevel", ""},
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

// The cursors: feed-go answers only where getCursorClauses throws its 400, and then with
// handleEndpointError's body, byte for byte. It answers every such golden cursor but `0-|abc`, whose
// first token is a date only the app's date parser reads (dayjsUTC does not), so the message is not
// decided here.
func TestCursorRefusedAgainstTheApp(t *testing.T) {
	g := loadMalformedGolden(t)
	undecided := map[string]bool{"0-|abc": true}
	for _, c := range g.Cursors {
		appRefuses := string(c.Status) == "400"
		_, _, err := RawQuery(&RawInput{Sort: c.Sort, Cursor: c.Cursor})
		a, answered := nodeanswer.From(err)
		mine := answered && a.Kind == nodeanswer.V1ModelsCursorRefused
		if mine && !appRefuses {
			t.Errorf("%s %q: answered, the app accepts it", c.Sort, c.Cursor)
		}
		if appRefuses && mine == undecided[c.Cursor] {
			t.Errorf("%s %q: answered=%v (%v)", c.Sort, c.Cursor, mine, err)
		}
		if !mine {
			if appRefuses && fallback.Reason(err) != "v1-models-cursor" {
				t.Errorf("%s %q: %v, want the v1-models-cursor fallback", c.Sort, c.Cursor, err)
			}
			continue
		}
		if fallback.Reason(err) != "v1-models-cursor" || a.Status != 400 || a.CacheControl != "no-store, max-age=0" {
			t.Errorf("%s %q: %+v over %q", c.Sort, c.Cursor, a, fallback.Reason(err))
		}
		if string(a.Body) != c.Body {
			t.Errorf("%s %q: body\n %s\nthe app's\n %s", c.Sort, c.Cursor, a.Body, c.Body)
		}
	}
}

// Literal cursor bodies (the first two as civitai.com answered them, 2026-12-01).
func TestCursorRefusedBodyLiteral(t *testing.T) {
	for _, c := range []struct{ sort, cursor, want string }{
		{SortNewest, "abc|5", `{"message":"Invalid cursor: unparseable numeric value \"abc\""}`},
		{SortNewest, "5|99999999999", `{"message":"Invalid cursor: numeric value out of range \"99999999999\""}`},
		{SortHighestRated, "5|6", `{"message":"Invalid cursor: expected 3 value(s) for this sort, received 2"}`},
		{SortHighestRated, `5|x"y|1`, `{"message":"Invalid cursor: unparseable numeric value \"x\"y\""}`},
	} {
		_, _, err := RawQuery(&RawInput{Sort: c.sort, Cursor: c.cursor})
		a, _ := nodeanswer.From(err)
		if string(a.Body) != c.want {
			t.Errorf("%s %q: %s, want %s", c.sort, c.cursor, a.Body, c.want)
		}
	}
}

// A cursor whose first throwing token is not printable ASCII, or whose date token the app's parser
// reads another way, stays the plain fallback.
func TestCursorUndecidedStaysFallback(t *testing.T) {
	for _, c := range []string{"0-|abc", "5|é", " 5|x"} {
		_, _, err := RawQuery(&RawInput{Sort: SortNewest, Cursor: c})
		if _, ok := nodeanswer.From(err); ok || fallback.Reason(err) != "v1-models-cursor" {
			t.Errorf("%q: %v, want the plain v1-models-cursor fallback", c, err)
		}
	}
}
