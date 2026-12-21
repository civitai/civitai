package feed

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The `/api/v1/images` input ports (FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS, _SERVE_UNMAPPED_SORTS,
// _ANSWER_REPEATED_KEY, _ANSWER_INPUT_BOOL, _ANSWER_SORT, _ANSWER_BASE_MODELS): every query in
// testdata/golden/v1-images-input/schema.json is judged by the app's own imagesEndpointSchema over
// Next's req.query (gen-v1-images-input.mjs), and feed-go must read it the same way: the same 400
// body, byte for byte, or the same parsed input and nextPage query, or a fallback where it cannot
// prove either.

type v1InputGolden struct {
	NextCursor string `json:"nextCursor"`
	Cases      []struct {
		Query         string          `json:"query"`
		Status        json.RawMessage `json:"status"`
		Body          string          `json:"body"`
		Parsed        map[string]any  `json:"parsed"`
		NextPageQuery string          `json:"nextPageQuery"`
	} `json:"cases"`
}

// v1InputOutcome is feed-go's reading of one golden query: with every port on (`on`: "answer", the
// route's 400; "parsed"; or "fallback:<reason>"), the issue kinds the answer needs the switch of
// (`kinds`: R repeated key, B booleanString / nsfw, S sort, M baseModels), and with only the switches
// production runs with before these ports (`off`: the reason, or "parsed").
type v1InputOutcome struct{ on, kinds, off string }

var v1InputOutcomes = map[string]v1InputOutcome{
	"limit=10&limit=20":                                   {"answer", "R", "fallback:v1-input-duplicate"},
	"page=1&page=2":                                       {"answer", "R", "fallback:v1-input-duplicate"},
	"postId=1&postId=2":                                   {"answer", "R", "fallback:v1-input-duplicate"},
	"modelId=1&modelId=2":                                 {"answer", "R", "fallback:v1-input-duplicate"},
	"modelVersionId=1&modelVersionId=1":                   {"answer", "R", "fallback:v1-input-duplicate"},
	"imageId=1&imageId=2":                                 {"answer", "R", "fallback:v1-input-duplicate"},
	"username=a&username=b":                               {"answer", "R", "fallback:v1-input-duplicate"},
	"userId=1&userId=2":                                   {"answer", "R", "fallback:v1-input-duplicate"},
	"period=Day&period=Week":                              {"answer", "R", "fallback:v1-input-duplicate"},
	"sort=Newest&sort=Newest":                             {"answer", "R", "fallback:v1-input-duplicate"},
	"nsfw=true&nsfw=X":                                    {"answer", "R", "fallback:v1-input-duplicate"},
	"browsingLevel=1&browsingLevel=2":                     {"answer", "R", "fallback:v1-input-duplicate"},
	"cursor=1&cursor=2":                                   {"answer", "R", "fallback:v1-input-duplicate"},
	"type=image&type=video":                               {"answer", "R", "fallback:v1-input-duplicate"},
	"withMeta=true&withMeta=false":                        {"answer", "R", "fallback:v1-input-duplicate"},
	"requiringMeta=true&requiringMeta=true":               {"answer", "R", "fallback:v1-input-duplicate"},
	"flatMeta=1&flatMeta=0":                               {"answer", "R", "fallback:v1-input-duplicate"},
	"withTags=true&withTags=true":                         {"answer", "R", "fallback:v1-input-duplicate"},
	"limit=1&limit=2&limit=3":                             {"answer", "R", "fallback:v1-input-duplicate"},
	"withTags=1&limit=5&withTags=0&limit=6&sort=a&sort=b": {"answer", "R", "fallback:v1-input-duplicate"},
	"modelVersionId=7&modelVersionId=7&limit=20&nsfw=true&withMeta=true": {"answer", "R", "fallback:v1-input-duplicate"},
	"limit=1&limit=2&foo=bar": {"answer", "R", "fallback:v1-input-duplicate"},

	"withMeta=maybe":       {"answer", "B", "fallback:v1-input-bool"},
	"withTags=":            {"answer", "B", "fallback:v1-input-bool"},
	"requiringMeta=truthy": {"answer", "B", "fallback:v1-input-bool"},
	"flatMeta=2":           {"answer", "B", "fallback:v1-input-bool"},
	"withMeta=%20true":     {"answer", "B", "fallback:v1-input-bool"},
	// JS lowercases U+0130 to "i̇" (two code points), Go's strings.ToLower to "i": the app rejects it.
	"withMeta=d%C4%B0sabled":              {"answer", "B", "fallback:v1-input-bool"},
	"nsfw=maybe":                          {"answer", "B", "fallback:v1-input-bool"},
	"nsfw=":                               {"answer", "B", "fallback:v1-input-bool"},
	"nsfw=soft":                           {"answer", "B", "fallback:v1-input-bool"},
	"withMeta=TRUE&flatMeta=No&nsfw=Soft": {"parsed", "", "parsed"},

	"sort=Most+Downloaded": {"answer", "S", "fallback:v1-sort"},
	"sort=newest":          {"answer", "S", "fallback:v1-sort"},
	"sort=":                {"answer", "S", "fallback:v1-sort"},
	"sort=Random":          {"parsed", "", "fallback:v1-sort"},
	"sort=Recently+Added":  {"parsed", "", "fallback:v1-sort"},

	"baseModels=SDXL":                    {"answer", "M", "fallback:v1-base-models"},
	"baseModels=Pony,SDXL,Flux,SD%201.5": {"answer", "M", "fallback:v1-base-models"},
	"baseModels=Pony,":                   {"answer", "M", "fallback:v1-base-models"},
	"baseModels=%20Pony%20,SDXL%201.0":   {"parsed", "", "parsed"},
	// String.prototype.trim strips the no-break space (the app reads Pony); the ASCII trim here cannot
	// tell, so it stays the shape's fallback with every switch on.
	"baseModels=Pony%C2%A0":              {"fallback:v1-base-models", "", "fallback:v1-base-models"},
	"baseModels=SDXL&baseModels=Pony":    {"answer", "M", "fallback:v1-input-duplicate"},
	"baseModels=Pony&baseModels=%20Pony": {"answer", "M", "fallback:v1-input-duplicate"},

	"withMeta=maybe&limit=1&limit=2&sort=Most+Downloaded&baseModels=SDXL": {"answer", "RSMB", "fallback:v1-input-duplicate"},

	"tags=5&tags=7":         {"parsed", "", "fallback:v1-input-duplicate"},
	"tags=5&tags=5&limit=2": {"parsed", "", "fallback:v1-input-duplicate"},
	"tags=%205&tags=7":      {"parsed", "", "fallback:v1-input-duplicate"},
	// The app reads an empty element as tag 0 and a comma inside one element as NaN (its 400): neither
	// is ported, both stay the shape's own fallback.
	"tags=5&tags=":                        {"fallback:v1-tags", "", "fallback:v1-input-duplicate"},
	"tags=5,6&tags=7":                     {"fallback:v1-tags", "", "fallback:v1-input-duplicate"},
	"ids=3&ids=4":                         {"parsed", "", "fallback:v1-input-duplicate"},
	"ids=3&ids=0":                         {"fallback:v1-input-ids", "", "fallback:v1-input-duplicate"},
	"baseModels=Pony&baseModels=SDXL+1.0": {"parsed", "", "fallback:v1-input-duplicate"},
	"baseModels=Pony&baseModels=SDXL+1.0&tags=9&tags=8&sort=Newest": {"parsed", "", "fallback:v1-input-duplicate"},
}

// v1ProductionPorts are the switches production ran with before these ports.
var v1ProductionPorts = V1Ports{ImageID: true, ModelOnly: true, UnknownKeys: true, Tags: true, BaseModels: true, WithTags: true}

// v1AllInputPorts is v1ProductionPorts with every input port on, less the answer kinds `drop` names.
func v1AllInputPorts(drop string) V1Ports {
	p := v1ProductionPorts
	p.RepeatedFilters, p.UnmappedSorts = true, true
	p.AnswerRepeatedKey = !strings.Contains(drop, "R")
	p.AnswerInputBool = !strings.Contains(drop, "B")
	p.AnswerSort = !strings.Contains(drop, "S")
	p.AnswerBaseModels = !strings.Contains(drop, "M")
	return p
}

func loadV1InputGolden(t *testing.T) v1InputGolden {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/golden/v1-images-input/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var g v1InputGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Cases) < 50 {
		t.Fatalf("%d golden cases, want at least 50", len(g.Cases))
	}
	return g
}

// outcome reads err as a v1InputOutcome word: "parsed", "answer" (the input-invalid 400) or
// "fallback:<reason>" (no answer).
func v1Outcome(err error) string {
	if err == nil {
		return "parsed"
	}
	if a, ok := nodeanswer.From(err); ok && a.Kind == nodeanswer.V1ImagesInputInvalid {
		return "answer"
	}
	return "fallback:" + fallback.Reason(err)
}

// Red before the change: every query here was a fallback (v1-input-duplicate, v1-input-bool, v1-sort,
// v1-base-models) whatever the switches; none carried an answer, none of the repeated filters parsed.
func TestV1InputGoldens(t *testing.T) {
	g := loadV1InputGolden(t)
	seen := map[string]bool{}
	for _, c := range g.Cases {
		seen[c.Query] = true
		want, ok := v1InputOutcomes[c.Query]
		if !ok {
			t.Errorf("%s: no expected outcome", c.Query)
			continue
		}
		node400 := string(c.Status) == "400"
		// The table cannot contradict the app: never parse what it rejects, never answer what it accepts.
		if (node400 && want.on == "parsed") || (!node400 && want.on == "answer") {
			t.Errorf("%s: outcome %q contradicts the app's status %s", c.Query, want.on, c.Status)
		}
		in, err := ParseV1With(c.Query, v1AllInputPorts(""))
		if got := v1Outcome(err); got != want.on {
			t.Errorf("%s: %s, want %s (%v)", c.Query, got, want.on, err)
			continue
		}
		switch want.on {
		case "answer":
			a, _ := nodeanswer.From(err)
			if a.Status != 400 || a.CacheControl != "" || a.Preflight || string(a.Body) != c.Body {
				t.Errorf("%s: answer %d %q\n  body %s\nwant 400 with the wrapper's Cache-Control\n  body %s", c.Query, a.Status, a.CacheControl, a.Body, c.Body)
			}
		case "parsed":
			checkV1Parsed(t, c.Query, in, c.Parsed)
			if got := QSStringify(withParam(in.Query, "cursor", g.NextCursor)); got != c.NextPageQuery {
				t.Errorf("%s: nextPage query %q, want %q", c.Query, got, c.NextPageQuery)
			}
		}
	}
	for q := range v1InputOutcomes {
		if !seen[q] {
			t.Errorf("%s: expected outcome for a query the golden does not hold", q)
		}
	}
}

// checkV1Parsed compares the inputs feed-go reads with the app's parsed input (its JSON).
func checkV1Parsed(t *testing.T, q string, in *V1Input, parsed map[string]any) {
	t.Helper()
	ints := func(k string) []int {
		var out []int
		if vs, ok := parsed[k].([]any); ok {
			for _, v := range vs {
				out = append(out, int(v.(float64)))
			}
		}
		return out
	}
	strs := func(k string) []string {
		var out []string
		if vs, ok := parsed[k].([]any); ok {
			for _, v := range vs {
				out = append(out, v.(string))
			}
		}
		return out
	}
	if got, want := in.Tags, ints("tags"); !slices.Equal(got, want) {
		t.Errorf("%s: tags %v, want %v", q, got, want)
	}
	if got, want := in.IDs, ints("ids"); !slices.Equal(got, want) {
		t.Errorf("%s: ids %v, want %v", q, got, want)
	}
	if got, want := in.BaseModels, strs("baseModels"); !slices.Equal(got, want) {
		t.Errorf("%s: baseModels %v, want %v", q, got, want)
	}
	if got, want := in.Sort, parsed["sort"]; got != want {
		t.Errorf("%s: sort %q, want %v", q, got, want)
	}
	if got, want := float64(in.Limit), parsed["limit"]; got != want {
		t.Errorf("%s: limit %v, want %v", q, got, want)
	}
	if got, want := in.WithMeta, parsed["withMeta"]; got != want {
		t.Errorf("%s: withMeta %v, want %v", q, got, want)
	}
	if want, ok := parsed["flatMeta"]; ok != (in.FlatMeta != nil) || (ok && *in.FlatMeta != want) {
		t.Errorf("%s: flatMeta %v, want %v", q, in.FlatMeta, want)
	}
	if want, ok := parsed["nsfw"]; ok != (in.Nsfw != nil) || (ok && float64(*in.Nsfw) != want) {
		t.Errorf("%s: nsfw %v, want %v", q, in.Nsfw, want)
	}
}

// Each answer needs the switch of every issue kind it holds: with any one of them off, the query is
// a fallback with no answer; with only those on (and the repeated-filter port, which reads a repeated
// baseModels at all), it is the answer. Red before the change: never an answer.
func TestV1InputAnswerNeedsEachKindsSwitch(t *testing.T) {
	g := loadV1InputGolden(t)
	answers := 0
	for _, c := range g.Cases {
		want := v1InputOutcomes[c.Query]
		if want.on != "answer" {
			continue
		}
		answers++
		only := v1ProductionPorts
		only.RepeatedFilters = true
		only.AnswerRepeatedKey = strings.Contains(want.kinds, "R")
		only.AnswerInputBool = strings.Contains(want.kinds, "B")
		only.AnswerSort = strings.Contains(want.kinds, "S")
		only.AnswerBaseModels = strings.Contains(want.kinds, "M")
		if _, err := ParseV1With(c.Query, only); v1Outcome(err) != "answer" {
			t.Errorf("%s: with only %s on: %v, want the answer", c.Query, want.kinds, err)
		}
		for _, k := range want.kinds {
			if _, err := ParseV1With(c.Query, v1AllInputPorts(string(k))); err == nil || v1Outcome(err) == "answer" {
				t.Errorf("%s: with %c off: %v, want a fallback without an answer", c.Query, k, err)
			}
		}
	}
	if answers < 30 {
		t.Fatalf("%d answer cases, want at least 30", answers)
	}
}

// With the new switches off, every golden query reads as it did before them (the reason, or parsed).
// Invariant guard (green before the change too) except `withMeta=d%C4%B0sabled`: before, Go's
// strings.ToLower read it as `disabled` and served a page the app answers with its 400; it is now
// the v1-input-bool fallback (red before: parsed).
func TestV1InputSwitchesOffReadAsBefore(t *testing.T) {
	g := loadV1InputGolden(t)
	for _, c := range g.Cases {
		want := v1InputOutcomes[c.Query]
		_, err := ParseV1With(c.Query, v1ProductionPorts)
		if got := v1Outcome(err); got != want.off {
			t.Errorf("%s: %s, want %s", c.Query, got, want.off)
		}
		if _, err := ParseV1With(c.Query, V1Ports{}); v1Outcome(err) == "answer" {
			t.Errorf("%s: answered with every port off", c.Query)
		}
	}
}

// A repeated filter reads as the comma list of its elements (when each element is one plain part):
// the same feed and hydrate inputs, only nextPage keeps the repeated form (pinned above). Red before
// the change: v1-input-duplicate.
func TestV1RepeatedFiltersReadAsTheirList(t *testing.T) {
	for _, c := range [][2]string{
		{"tags=5&tags=7&tags=5", "tags=5,7,5"},
		{"ids=3&ids=4", "ids=3,4"},
		{"baseModels=Pony&baseModels=SDXL+1.0", "baseModels=Pony,SDXL+1.0"},
	} {
		rep, err := ParseV1With(c[0], v1AllInputPorts(""))
		if err != nil {
			t.Fatalf("%s: %v", c[0], err)
		}
		list, err := ParseV1With(c[1], v1AllInputPorts(""))
		if err != nil {
			t.Fatalf("%s: %v", c[1], err)
		}
		if !slices.Equal(rep.Tags, list.Tags) || !slices.Equal(rep.IDs, list.IDs) || !slices.Equal(rep.BaseModels, list.BaseModels) || rep.Legacy() != list.Legacy() {
			t.Errorf("%s reads as %v %v %v, %s as %v %v %v", c[0], rep.Tags, rep.IDs, rep.BaseModels, c[1], list.Tags, list.IDs, list.BaseModels)
		}
	}
	// Each filter keeps its own switch: a repeated tags with SERVE_TAGS off is its v1-tags fallback.
	p := v1AllInputPorts("")
	p.Tags = false
	if _, err := ParseV1With("tags=5&tags=7", p); fallback.Reason(err) != "v1-tags" {
		t.Errorf("repeated tags with SERVE_TAGS off: %v, want v1-tags", err)
	}
	// More than IMAGE_IDS_BATCH_MAX elements is the schema's 400 (not ported): v1-input-ids.
	if _, err := ParseV1With("ids=1"+strings.Repeat("&ids=1", imageIDsBatchMax), v1AllInputPorts("")); fallback.Reason(err) != "v1-input-ids" {
		t.Errorf("101 repeated ids: %v, want v1-input-ids", err)
	}
}

// runImageSearch's assertFeedOffsetCursor (src/server/services/image-search.service.ts) throws
// throwBadRequestError with the cursor in its text, which handleEndpointError answers as
// `{"message":…}` under noStore's Cache-Control, on the feed path. Transcribed from that source (the
// function is not exported): `Invalid cursor: not a feed offset "<cursor>"` for a cursor that is no
// feed cursor and no `<offset>[|<anything>]`, `Invalid cursor: out of range "<cursor>"` for an offset
// below 0 or past int4. A cursor in the schema's Date spelling (keysetCursorSchema turns it into a
// Date, which the message prints as toISOString) and one that is not printable ASCII keep the
// v1-cursor fallback. Red before the change: no answer.
func TestServeV1CursorCarriesNodes400(t *testing.T) {
	for _, c := range []struct{ query, body string }{
		{"cursor=abc", `{"message":"Invalid cursor: not a feed offset \"abc\""}`},
		{"cursor=1%7C2%7C3", `{"message":"Invalid cursor: not a feed offset \"1|2|3\""}`},
		// JSON.stringify of the message (node, 2026-11-29): the quote and the backslash each escaped once.
		{"cursor=a%22b%5Cc", `{"message":"Invalid cursor: not a feed offset \"a\"b\\c\""}`},
		{"cursor=-5", `{"message":"Invalid cursor: out of range \"-5\""}`},
		{"cursor=-5%7Cx", `{"message":"Invalid cursor: out of range \"-5|x\""}`},
		{"cursor=2147483648", `{"message":"Invalid cursor: out of range \"2147483648\""}`},
		{"cursor=99999999999999999999999", `{"message":"Invalid cursor: out of range \"99999999999999999999999\""}`},
		{"cursor=2024-01-01T00:00:00.000Z", ""},
		{"cursor=caf%C3%A9", ""},
		{"cursor=a%09b", ""},
	} {
		f := newV1Fixture(nil)
		_, err := serveV1(t, f, c.query, nil)
		if fallback.Reason(err) != "v1-cursor" {
			t.Errorf("%s: reason %q, want v1-cursor", c.query, fallback.Reason(err))
			continue
		}
		a, ok := nodeanswer.From(err)
		if c.body == "" {
			if ok {
				t.Errorf("%s: answer %s, want none", c.query, a.Body)
			}
			continue
		}
		if !ok || a.Kind != nodeanswer.V1ImagesCursor || a.Status != 400 || a.CacheControl != "no-store, max-age=0" || string(a.Body) != c.body {
			t.Errorf("%s: answer %+v (body %s), want %s", c.query, a, a.Body, c.body)
		}
	}
	// Controls: an offset in range and the feed's own cursor are no 400.
	for _, cur := range []string{"0", "2147483647", "5|anything", "-0"} {
		if err := AssertFeedOffsetCursor(cur); err != nil {
			t.Errorf("cursor %q: %v, want none", cur, err)
		}
	}
}

// FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS: `Random` and `Recently Added` reach the feed mapper, which
// refuses them in its own order (a skip before the sort is an empty page; otherwise the sort's
// BAD_REQUEST, answerWithoutFeed's text); on the legacy path they fall back. Off, v1-sort. Red
// before the change: v1-sort with the switch on too.
func TestServeV1UnmappedSorts(t *testing.T) {
	on := v1ProductionPorts
	on.UnmappedSorts = true
	for _, c := range []struct{ query, reason, body string }{
		{"sort=Random", "feed-refused", `{"message":"Sort \"Random\" is not supported"}`},
		{"sort=Recently+Added&limit=3", "feed-refused", `{"message":"Sort \"Recently Added\" is not supported"}`},
		{"ids=3&sort=Random", "v1-sort-legacy", ""},
	} {
		f := newV1Fixture(nil)
		f.deps.Ports = on
		_, err := serveV1(t, f, c.query, nil)
		if fallback.Reason(err) != c.reason {
			t.Errorf("%s: reason %q, want %s", c.query, fallback.Reason(err), c.reason)
			continue
		}
		a, ok := nodeanswer.From(err)
		if c.body == "" {
			if ok {
				t.Errorf("%s: answer %s, want none", c.query, a.Body)
			}
			continue
		}
		if !ok || a.Kind != nodeanswer.V1ImagesFeedRefused || string(a.Body) != c.body {
			t.Errorf("%s: answer %+v (body %s), want %s", c.query, a, a.Body, c.body)
		}
	}
	// The mapper skips requiringMeta before it reads the sort: an empty page, as the app answers.
	f := newV1Fixture(nil)
	f.deps.Ports = on
	if body, err := serveV1(t, f, "requiringMeta=true&sort=Random", nil); err != nil || body != `{"items":[],"metadata":{}}` {
		t.Errorf("requiringMeta with Random: %q, %v, want the empty page", body, err)
	}
	// ImageSort is exactly the served sorts plus the two unmapped ones: a sort the app adds is a schema
	// change (schemas.json) and must be placed here, not assumed refused by the feed mapper.
	all := make([]string, 0, len(v1IssueTexts.imageSorts))
	for v := range v1IssueTexts.imageSorts {
		all = append(all, v)
	}
	slices.Sort(all)
	if want := []string{"Hot", "Most Collected", "Most Comments", "Most Played", "Most Reactions", "Newest", "Oldest", "Random", "Recently Added"}; !slices.Equal(all, want) {
		t.Errorf("ImageSort %v, want %v", all, want)
	}
	// Most Played is served on image.getInfinite only: this route hands it to Node with every switch on.
	if _, err := ParseV1With("sort=Most+Played&types=audio", v1AllInputPorts("")); v1Outcome(err) != "fallback:v1-sort" {
		t.Errorf("sort=Most Played, every switch on: %v, want the v1-sort fallback", err)
	}
	// Hot is declared ahead of the app's enum and its order served by nothing here: it falls back with
	// every input switch on (Node answers it), never this build's copy of the schema's 400. Only
	// V1Ports.HotAsReactions reads it, as Most Reactions for the caller to decide on the flag
	// (TestParseV1HotAsReactions in internal/server).
	if _, err := ParseV1With("sort=Hot", v1AllInputPorts("")); v1Outcome(err) != "fallback:v1-sort" {
		t.Errorf("sort=Hot, every switch on: %v, want the v1-sort fallback", err)
	}
	if v1Sorts[SortHot] || v1UnmappedSorts[SortHot] || knownSorts[SortHot] {
		t.Errorf("Hot is in a served or unmapped sort list: it must only fall back")
	}
	// A sort the schema takes and the switch does not name falls back, with every switch on.
	v1IssueTexts.imageSorts["Feed-Go Test Sort"] = true
	defer delete(v1IssueTexts.imageSorts, "Feed-Go Test Sort")
	if _, err := ParseV1With("sort=Feed-Go+Test+Sort", v1AllInputPorts("")); v1Outcome(err) != "fallback:v1-sort" {
		t.Errorf("an ImageSort not named: %v, want the v1-sort fallback", err)
	}
	if _, err := ParseV1With("sort=Random", v1ProductionPorts); fallback.Reason(err) != "v1-sort" {
		t.Errorf("off: %v, want v1-sort", err)
	}
}
