package modelfeed

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http/httptest"
	"os"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// The five model.getAll input shapes ported behind their own switches: `supportsGeneration`
// (Ports.SupportsGeneration), `isFeatured` (Ports.IsFeatured), `availability` (Ports.Availability),
// `page`'s ZodError 400 (Ports.Page) and keys outside the schema (Ports.UnknownKeys). Off, each is
// the fallback it always was; on, the expectations below are transcribed from the Node code each
// names (src/server/services/model.service.ts unless said otherwise), and `page`'s answer is the
// app's own output (testdata/golden/model-getall-zod/responses.json).

var newInputPorts = Ports{SupportsGeneration: true, IsFeatured: true, Availability: true, Page: true, UnknownKeys: true}

// --- switches off: the old reasons ---

func TestGetAllInputsSwitchesOffFallBackAsBefore(t *testing.T) {
	olderPorts := Ports{IDs: true, Followed: true, HidePaid: true, NewCreators: true, PublishedRange: true, Query: true, Hidden: true, RecentlyAdded: true}
	for raw, want := range map[string]string{
		`{"json":{"supportsGeneration":true}}`:      "input-supportsGeneration",
		`{"json":{"supportsGeneration":"true"}}`:    "input-supportsGeneration",
		`{"json":{"isFeatured":true}}`:              "input-isFeatured",
		`{"json":{"availability":"Private"}}`:       "input-availability",
		`{"json":{"availability":"Public"}}`:        "input-availability",
		`{"json":{"page":2}}`:                       "input-page",
		`{"json":{"page":2,"sort":"NotASort"}}`:     "input-page",
		`{"json":{"limit":10,"someNewFilter":1}}`:   "input-unknown-key",
		`{"json":{"pending":true,"page":2}}`:        "input-pending", // the key list's order, as before
		`{"json":{"isFeatured":true,"page":2}}`:     "input-isFeatured",
		`{"json":{"supportsGeneration":1,"x":1}}`:   "input-supportsGeneration",
		`{"json":{"availability":"Private","x":1}}`: "input-availability",
	} {
		for _, p := range []Ports{{}, olderPorts} {
			if _, err := parseWith(t, raw, p); fallback.Reason(err) != want {
				t.Errorf("off %+v, %s: %v (%q), want %s", p, raw, err, fallback.Reason(err), want)
			}
			if exactAnswer(mustErr(t, raw, p)) {
				t.Errorf("off, %s: carries an answer", raw)
			}
			// Any `page` is the schema's 400 too (z.never()): FEED_GO_TRPC_ANSWER_MALFORMED's, Go's message.
			if got := refusedKey(mustErr(t, raw, p)) == "Invalid input: page"; got != (want == "input-page") {
				t.Errorf("off, %s: carries the malformed-answer 400 = %v", raw, got)
			}
		}
	}
	// Positive control: the same harness parses a shape it serves.
	if _, err := parseWith(t, `{"json":{"sort":"Highest Rated","isFeatured":false,"availability":""}}`, Ports{}); err != nil {
		t.Fatalf("control: %v", err)
	}
}

func mustErr(t *testing.T, raw string, p Ports) error {
	t.Helper()
	_, err := parseWith(t, raw, p)
	return err
}

// `page: z.never().optional()` (getAllModelsInputSchema, src/server/schema/model.schema.ts:157):
// any value present is Node's 400, a falsy one too, which this port used to read as absent and
// computed. With the switch off it is the input-page hand-back in every form.
func TestGetAllPageFalsyIsNoLongerComputed(t *testing.T) {
	for _, raw := range []string{
		`{"json":{"page":0}}`, `{"json":{"page":false}}`, `{"json":{"page":""}}`, `{"json":{"page":null}}`,
		`{"json":{"page":[]}}`,
	} {
		if _, err := parseWith(t, raw, Ports{}); fallback.Reason(err) != "input-page" {
			t.Errorf("%s: %v (%q), want input-page", raw, err, fallback.Reason(err))
		}
	}
	// An undefined page (superjson's meta) is absent: computed.
	if _, err := parseWith(t, `{"json":{"page":null},"meta":{"values":{"page":["undefined"]}}}`, Ports{}); err != nil {
		t.Fatalf("undefined page: %v", err)
	}
}

// --- parsing with the switches on ---

// `supportsGeneration: booleanString().optional()` (model.schema.ts:131): a boolean, a z.stringbool
// string or a number (true only for 1); null and anything else is the schema's 400.
func TestPortSupportsGenerationParse(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"json":{"supportsGeneration":true}}`:    true,
		`{"json":{"supportsGeneration":"yes"}}`:   true,
		`{"json":{"supportsGeneration":1}}`:       true,
		`{"json":{"supportsGeneration":2}}`:       false,
		`{"json":{"supportsGeneration":false}}`:   false,
		`{"json":{"supportsGeneration":"false"}}`: false,
		`{"json":{}}`: false,
	} {
		in, err := parseWith(t, raw, Ports{SupportsGeneration: true})
		if err != nil {
			t.Fatalf("on, %s: %v (%q)", raw, err, fallback.Reason(err))
		}
		if in.SupportsGeneration != want {
			t.Errorf("on, %s: SupportsGeneration %v, want %v", raw, in.SupportsGeneration, want)
		}
	}
	for _, raw := range []string{`{"json":{"supportsGeneration":null}}`, `{"json":{"supportsGeneration":"maybe"}}`, `{"json":{"supportsGeneration":[true]}}`} {
		if _, err := parseWith(t, raw, Ports{SupportsGeneration: true}); fallback.Reason(err) != "input-invalid" {
			t.Errorf("on, %s: %v, want input-invalid", raw, err)
		}
	}
}

// `isFeatured: z.boolean().optional()` (model.schema.ts:146): a JSON boolean only.
func TestPortIsFeaturedParse(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"json":{"isFeatured":true}}`:  true,
		`{"json":{"isFeatured":false}}`: false,
		`{"json":{}}`:                   false,
	} {
		in, err := parseWith(t, raw, Ports{IsFeatured: true})
		if err != nil || in.IsFeatured != want {
			t.Errorf("on, %s: %+v, %v; want IsFeatured %v", raw, in, err, want)
		}
	}
	for _, raw := range []string{`{"json":{"isFeatured":null}}`, `{"json":{"isFeatured":"true"}}`, `{"json":{"isFeatured":1}}`} {
		if _, err := parseWith(t, raw, Ports{IsFeatured: true}); fallback.Reason(err) != "input-invalid" {
			t.Errorf("on, %s: %v, want input-invalid", raw, err)
		}
	}
}

// `availability: z.enum(Availability).optional()` (model.schema.ts:143; the enum,
// packages/civitai-db-schema/src/enums.ts:852).
func TestPortAvailabilityParse(t *testing.T) {
	for _, v := range []string{"Public", "Unsearchable", "Private", "EarlyAccess"} {
		in, err := parseWith(t, `{"json":{"availability":"`+v+`"}}`, Ports{Availability: true})
		if err != nil || in.Availability != v {
			t.Errorf("on, %s: %+v, %v", v, in, err)
		}
	}
	for _, raw := range []string{`{"json":{"availability":null}}`, `{"json":{"availability":""}}`, `{"json":{"availability":"public"}}`, `{"json":{"availability":1}}`} {
		if _, err := parseWith(t, raw, Ports{Availability: true}); fallback.Reason(err) != "input-invalid" {
			t.Errorf("on, %s: %v, want input-invalid", raw, err)
		}
	}
}

// zod's object schema strips a key it does not declare; one named after an Object.prototype member
// still falls back.
func TestPortUnknownKeys(t *testing.T) {
	in, err := parseWith(t, `{"json":{"limit":10,"someNewFilter":true,"authed":true}}`, Ports{UnknownKeys: true})
	if err != nil || in.Limit != 10 {
		t.Fatalf("on: %+v, %v", in, err)
	}
	for _, raw := range []string{`{"json":{"constructor":1}}`, `{"json":{"toString":"x"}}`, `{"json":{"__proto__":{}}}`} {
		if _, err := parseWith(t, raw, Ports{UnknownKeys: true}); fallback.Reason(err) != "input-unknown-key" {
			t.Errorf("on, %s: %v, want input-unknown-key", raw, err)
		}
	}
	// The unsupported keys still win, and a schema key is still validated.
	if _, err := parseWith(t, `{"json":{"x":1,"pending":true}}`, Ports{UnknownKeys: true}); fallback.Reason(err) != "input-pending" {
		t.Errorf("pending beside an unknown key: %v", err)
	}
	if _, err := parseWith(t, `{"json":{"x":1,"limit":101}}`, Ports{UnknownKeys: true}); fallback.Reason(err) != "input-invalid" {
		t.Errorf("bad limit beside an unknown key: %v", err)
	}
}

// --- `page`: the app's own 400s ---

type zodGolden struct {
	Cases []struct {
		Name        string `json:"name"`
		Input       string `json:"input"`
		Status      int    `json:"status"`
		Body        string `json:"body"`
		DevalueBody string `json:"devalueBody"`
	} `json:"cases"`
}

func loadZodGolden(t *testing.T) zodGolden {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/model-getall-zod/responses.json")
	if err != nil {
		t.Fatal(err)
	}
	var g zodGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Cases) < 14 {
		t.Fatalf("%d golden cases, want at least 14", len(g.Cases))
	}
	return g
}

// Every golden case the app answers with a single-issue ZodError is answered here with exactly its
// bytes (superjson and devalue); the two-issue case and the accepted ones are not answered. The
// golden is generated by testdata/golden/gen-getall-zod.mjs from the app's real schema and error
// formatter through @trpc/server's own handler.
func TestPortPageAnswersTheAppsZodError(t *testing.T) {
	answered, handedBack := 0, 0
	for _, c := range loadZodGolden(t).Cases {
		m, err := trpc.DecodeEnvelope([]byte(c.Input), trpc.DecodeOptions{})
		if err != nil {
			t.Fatalf("%s: decode: %v", c.Name, err)
		}
		_, perr := ParseWith(m, newInputPorts)
		a, ok := nodeanswer.From(perr)
		single := c.Status == 400 && strings.Count(c.Body, `\"code\": `) == 1
		switch {
		case single:
			if !ok || a.Kind != nodeanswer.GetAllInputPage || fallback.Reason(perr) != "input-page" {
				t.Errorf("%s: %v (%q), want the input-page answer", c.Name, perr, fallback.Reason(perr))
				continue
			}
			for _, devalue := range []bool{false, true} {
				want := c.Body
				if devalue {
					want = c.DevalueBody
				}
				rec := httptest.NewRecorder()
				trpc.WriteAppError(rec, "model.getAll", &trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}, devalue)
				if rec.Code != 400 || rec.Body.String() != want {
					t.Errorf("%s (devalue %v): %d\n  %s\nwant 400\n  %s", c.Name, devalue, rec.Code, rec.Body.String(), want)
				}
			}
			answered++
		case c.Status == 400:
			// Several issues: not the app's exact bytes, still its 400 (TRPCMalformed, Go's message).
			if exactAnswer(perr) || refusedKey(perr) != "Invalid input: page" || fallback.Reason(perr) != "input-page" {
				t.Errorf("%s (several issues): %v (answer %v), want the plain input-page", c.Name, perr, ok)
			}
			handedBack++
		default:
			if perr != nil {
				t.Errorf("%s: the app accepts it; got %v", c.Name, perr)
			}
		}
	}
	if answered != 11 || handedBack != 1 {
		t.Fatalf("answered %d, handed back %d; want 11 and 1", answered, handedBack)
	}
}

// `page` beside anything this route cannot prove valid is the plain hand-back: a null elsewhere
// (several members refuse it where ParseWith reads absent), a schema key ParseWith does not validate,
// a key named after an Object.prototype member, a value ParseWith refuses, an unported shape.
func TestPortPageHandsBackWhenNotTheOnlyIssue(t *testing.T) {
	for _, raw := range []string{
		`{"json":{"page":2,"tag":null}}`,
		`{"json":{"page":2,"pending":true}}`,
		`{"json":{"page":2,"rating":"x"}}`,
		`{"json":{"page":2,"status":"Draft"}}`,
		`{"json":{"page":2,"constructor":1}}`,
		`{"json":{"page":2,"limit":101}}`,
		`{"json":{"page":2,"limit":"5"}}`,
		`{"json":{"page":2,"sort":"Recently Added"}}`,
		`{"json":{"page":2,"hidePaid":true}}`,
		`{"json":{"page":2,"browsingLevel":"x"}}`,
	} {
		_, err := parseWith(t, raw, newInputPorts)
		if ok := exactAnswer(err); ok || refusedKey(err) != "Invalid input: page" || fallback.Reason(err) != "input-page" {
			t.Errorf("%s: %v (answer %v), want the plain input-page", raw, err, ok)
		}
	}
}

// --- the page query ---

// `if (availability) … = ${availability}::"Availability"` (model.service.ts:1151-1158), in place of
// the non-moderator's `!= 'Private'` (:1159-1162), for a moderator too; then `supportsGeneration`'s
// coverage EXISTS (:1164-1172; coveredForUserSql for `{ next: true, member: true }`,
// src/server/services/generation/coverage-source.ts:112-118, is the bare `coveredNext` column) and
// `isFeatured`'s id list (:1174-1182), before the collection semi-join.
func TestBuildAvailabilitySupportsGenerationFeatured(t *testing.T) {
	stmt := build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, Availability: "Unsearchable",
		SupportsGeneration: true, FeaturedModelIDs: []int{11, 7, 11}, CollectionID: 41})
	got := norm(stmt.Text)
	frags := []string{
		`mm."status" = 'Published'::"ModelStatus"`,
		`mm."availability" = $1::text::"Availability"`,
		`EXISTS (SELECT 1 FROM "GenerationCoverage" gc WHERE gc."modelId" = m."id" AND gc."coveredNext")`,
		`mm."modelId" = ANY($2::int8[])`,
		`SELECT 1 FROM "CollectionItem" ci`,
	}
	last := -1
	for _, f := range frags {
		i := strings.Index(got, f)
		if i < 0 {
			t.Fatalf("missing %s in\n%s", f, got)
		}
		if i < last {
			t.Fatalf("%s out of getModelsRaw's order in\n%s", f, got)
		}
		last = i
	}
	if strings.Contains(got, `!= 'Private'`) {
		t.Fatalf("availability present keeps the default clause:\n%s", got)
	}
	if !reflect.DeepEqual(stmt.Args[:3], []any{"Unsearchable", []int64{11, 7, 11}, 41}) {
		t.Fatalf("args %#v", stmt.Args)
	}
	mod := build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, IsModerator: true, Availability: "Private"})
	if !strings.Contains(norm(mod.Text), `mm."availability" = $1::text::"Availability"`) || mod.Args[0] != "Private" {
		t.Fatalf("moderator: %v\n%s", mod.Args, norm(mod.Text))
	}
	plain := norm(build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1}).Text)
	if !strings.Contains(plain, `mm."availability" != 'Private'::"Availability"`) || strings.Contains(plain, "GenerationCoverage") || strings.Contains(plain, "int8[]") {
		t.Fatalf("none of the three: %s", plain)
	}
}

// --- serving ---

type fakeFeatured struct {
	ids   []int
	err   error
	calls int
}

func (f *fakeFeatured) ModelIDs(context.Context) ([]int, error) {
	f.calls++
	return append([]int(nil), f.ids...), f.err
}

func inputWith(t *testing.T, extra string) *Input {
	t.Helper()
	in, err := parseWith(t, `{"json":{"limit":2,"browsingLevel":1`+extra+`}}`, newInputPorts)
	if err != nil {
		t.Fatalf("parse: %v (%q)", err, fallback.Reason(err))
	}
	return in
}

// `Private` lists only to the listed creator themself and moderators (model.service.ts:1152-1156);
// anyone else is Node's throwAuthorizationError (a 401), handed back, after the creator lookup
// (an unknown creator stays model-username-miss) and before any page read.
func TestServeAvailabilityPrivate(t *testing.T) {
	for _, c := range []struct {
		name   string
		extra  string
		viewer *Viewer
		want   string // "" = served, the availability bound as bound
		bound  string
	}{
		{"owner", `,"availability":"Private","username":"owner_one"`, &Viewer{ID: 9, Username: "owner_one"}, "", "Private"},
		{"moderator", `,"availability":"Private"`, &Viewer{ID: 3, IsModerator: true}, "", "Private"},
		{"another viewer", `,"availability":"Private","username":"owner_one"`, &Viewer{ID: 8}, "model-availability-private", ""},
		{"own name absent", `,"availability":"Private"`, &Viewer{ID: 9}, "model-availability-private", ""},
		{"signed out", `,"availability":"Private","username":"owner_one"`, nil, "model-availability-private", ""},
		{"unknown creator", `,"availability":"Private","username":"nobody"`, &Viewer{ID: 8}, "model-username-miss", ""},
		{"public, signed out", `,"availability":"Public"`, nil, "", "Public"},
		{"early access, another viewer", `,"availability":"EarlyAccess","username":"owner_one"`, &Viewer{ID: 8}, "", "EarlyAccess"},
	} {
		e, _ := searchEnv(nil, []testRow{{id: 1, owner: 9, cursor: "a"}})
		e.sources.users["owner_one"] = 9
		_, err := serve(t, e, inputWith(t, c.extra), c.viewer)
		if fallback.Reason(err) != c.want || (c.want == "" && err != nil) {
			t.Errorf("%s: %v (%q), want %q", c.name, err, fallback.Reason(err), c.want)
			continue
		}
		if c.want != "" {
			if len(e.queries) != 0 {
				t.Errorf("%s: %d page queries before the refusal", c.name, len(e.queries))
			}
			continue
		}
		if len(e.queries) != 1 {
			t.Fatalf("%s: %d page queries", c.name, len(e.queries))
		}
		if got := boundAt(t, e.queries[0], e.args[0], `"availability" = \$(\d+)::text::"Availability"`); got != c.bound {
			t.Errorf("%s: availability bound %#v, want %q", c.name, got, c.bound)
		}
		if strings.Contains(e.queries[0], `!= 'Private'`) {
			t.Errorf("%s: the default clause stayed: %s", c.name, norm(e.queries[0]))
		}
	}
}

// boundAt is the argument bound at the placeholder pattern's one capture group in sql.
func boundAt(t *testing.T, sql string, args []any, pattern string) any {
	t.Helper()
	m := regexp.MustCompile(pattern).FindStringSubmatch(sql)
	if m == nil {
		t.Fatalf("no %s in %s", pattern, norm(sql))
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n < 1 || n > len(args) {
		t.Fatalf("placeholder %q of %d args", m[1], len(args))
	}
	return args[n-1]
}

// `isFeatured`: the featured ids bound on every page (getModelsRaw reads them on each call), read once
// per request here; an empty list is Node's `Prisma.join([])` throw (a 500), handed back; a read
// failure is the reader's fallback; no reader is featured-models-unconfigured.
func TestServeIsFeatured(t *testing.T) {
	f := &fakeFeatured{ids: []int{11, 7}}
	e, _ := searchEnv(nil,
		[]testRow{{id: 1, owner: 9, cursor: "a"}, {id: 2, owner: 9, cursor: "b"}, {id: 3, owner: 9, cursor: "7|6|3"}},
		[]testRow{{id: 4, owner: 9, cursor: "c"}})
	e.deps.Featured = f
	if _, err := serve(t, e, inputWith(t, `,"isFeatured":true`), nil); err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	if f.calls != 1 || len(e.queries) != 2 {
		t.Fatalf("%d featured reads, %d pages; want 1 and 2", f.calls, len(e.queries))
	}
	for i, q := range e.queries {
		if got := boundAt(t, q, e.args[i], `mm\."modelId" = ANY\(\$(\d+)::int8\[\]\)`); !reflect.DeepEqual(got, []int64{11, 7}) {
			t.Errorf("page %d: featured ids bound %#v, want [11 7]", i+1, got)
		}
	}
	for _, c := range []struct {
		f    FeaturedModels
		want string
	}{
		{&fakeFeatured{ids: []int{}}, "featured-models-empty"},
		{&fakeFeatured{err: fallback.New("featured-models-stale")}, "featured-models-stale"},
		{nil, "featured-models-unconfigured"},
	} {
		e, _ := searchEnv(nil, []testRow{{id: 1, owner: 9, cursor: "a"}})
		e.deps.Featured = c.f
		if _, err := serve(t, e, inputWith(t, `,"isFeatured":true`), nil); fallback.Reason(err) != c.want || len(e.queries) != 0 {
			t.Errorf("%T: %v (%q), %d queries; want %s and none", c.f, err, fallback.Reason(err), len(e.queries), c.want)
		}
	}
}

// `supportsGeneration` signed out and signed in alike: the coverage EXISTS, no extra read.
func TestServeSupportsGeneration(t *testing.T) {
	e, _ := searchEnv(nil, []testRow{{id: 1, owner: 9, cursor: "a"}})
	if _, err := serve(t, e, inputWith(t, `,"supportsGeneration":true`), &Viewer{ID: 7}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(norm(e.queries[0]), `AND EXISTS (SELECT 1 FROM "GenerationCoverage" gc WHERE gc."modelId" = m."id" AND gc."coveredNext")`) {
		t.Fatalf("%s", norm(e.queries[0]))
	}
}

// --- the featured list's cache entry ---

// getFeaturedModels' fetchThroughCache entry as msgpackr's module-level pack writes it (bytes
// generated with node: pack({data: [{modelId: 11, modelVersionId: 110, position: 1, baseModel:
// 'SDXL 1.0', type: 'Checkpoint'}, {modelId: 7, …}, {modelId: 11, …}], cachedAt: 1780000000000})),
// fresh for CacheTTL.sm (180 s): `Date.now() - ttl * 1000 > cachedAt` is expired.
func TestParseFeaturedModels(t *testing.T) {
	entry := mustHex(t, "de0002a46461746193de0005a76d6f64656c49640bae6d6f64656c56657273696f6e49646ea8706f736974696f6e01a9626173654d6f64656ca85344584c20312e30a474797065aa436865636b706f696e74de0005a76d6f64656c496407ae6d6f64656c56657273696f6e496446a8706f736974696f6e02a9626173654d6f64656ca4506f6e79a474797065a44c4f5241de0005a76d6f64656c49640bae6d6f64656c56657273696f6e49646fa8706f736974696f6e03a9626173654d6f64656ca85344584c20312e30a474797065aa436865636b706f696e74a86361636865644174cb4279e70448800000")
	cachedAt := time.UnixMilli(1780000000000)
	ids, err := parseFeaturedModels(entry, cachedAt.Add(180*time.Second))
	if err != nil || !reflect.DeepEqual(ids, []int{11, 7, 11}) {
		t.Fatalf("fresh at the ttl: %v, %v; want [11 7 11]", ids, err)
	}
	if _, err := parseFeaturedModels(entry, cachedAt.Add(180*time.Second+time.Millisecond)); fallback.Reason(err) != "featured-models-stale" {
		t.Fatalf("a millisecond past the ttl: %v", err)
	}
	for hexed, want := range map[string]string{
		"de0002a46461746190a86361636865644174cb4279e70448800000":                                         "", // data: []
		"de0002a464617461c0a86361636865644174cb4279e70448800000":                                         "featured-models-stale",
		"de0002a46461746191de0001a76d6f64656c4964cb3ff8000000000000a86361636865644174cb4279e70448800000": "featured-models-stale",
		"c0": "featured-models-miss",
	} {
		ids, err := parseFeaturedModels(mustHex(t, hexed), cachedAt)
		if fallback.Reason(err) != want || (want == "" && (err != nil || len(ids) != 0)) {
			t.Errorf("%s: %v, %v; want %q", hexed, ids, err, want)
		}
	}
	var nilReader *PackedFeaturedModels
	if _, err := nilReader.ModelIDs(context.Background()); fallback.Reason(err) != "featured-models-unconfigured" {
		t.Fatalf("no client: %v", err)
	}
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
