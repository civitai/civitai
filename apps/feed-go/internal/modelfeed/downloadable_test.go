package modelfeed

import (
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// Download Available (Ports.Downloadable, FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE, DESIGN.md
// §15.2.25), transcribed from civitai#11689:
//
//	downloadable: booleanString().optional(),
//
// and in getModelsRaw, after the supportsGeneration clause and before isFeatured:
//
//	if (downloadable) {
//	  AND.push(EXISTS (SELECT 1 FROM "ModelVersion" dmv WHERE dmv."modelId" = m.id
//	    AND dmv.status = 'Published' AND dmv."usageControl" = 'Download'
//	    [AND dmv.availability = 'Public' when hidePrivateModels || publicVersionsOnly]));
//	}
//
// The search index request (searchModelIds) does not read it: the hits are held by the same clause.

// With the port off, a truthy value falls back whatever the other ports; false filters nothing, so it
// is parsed.
func TestDownloadableFallsBack(t *testing.T) {
	everyButDownloadable := Ports{IDs: true, Followed: true, HidePaid: true, NewCreators: true, PublishedRange: true,
		Query: true, Hidden: true, RecentlyAdded: true, SupportsGeneration: true, IsFeatured: true,
		Availability: true, Page: true, UnknownKeys: true, Pending: true, NullParity: true, PoiMinorOnly: true,
		Price: true}
	for _, raw := range []string{`{"json":{"downloadable":true}}`, `{"json":{"downloadable":"true"}}`, `{"json":{"downloadable":1}}`} {
		for _, p := range []Ports{{}, everyButDownloadable} {
			if _, err := parseWith(t, raw, p); fallback.Reason(err) != "input-downloadable" {
				t.Errorf("%+v %s: %v (%q), want input-downloadable", p, raw, err, fallback.Reason(err))
			}
		}
	}
	// Positive control: false filters nothing, so it is parsed.
	if _, err := parseWith(t, `{"json":{"downloadable":false}}`, Ports{}); err != nil {
		t.Fatalf("downloadable false: %v", err)
	}
}

// On, the value is read as booleanString reads it: a boolean, a z.stringbool string (either case), or a
// number (true only for 1). Absent is false.
func TestPortDownloadableParse(t *testing.T) {
	on := Ports{Downloadable: true}
	for raw, want := range map[string]bool{
		`{"json":{}}`:                       false,
		`{"json":{"downloadable":true}}`:    true,
		`{"json":{"downloadable":false}}`:   false,
		`{"json":{"downloadable":"true"}}`:  true,
		`{"json":{"downloadable":"TRUE"}}`:  true,
		`{"json":{"downloadable":"yes"}}`:   true,
		`{"json":{"downloadable":"on"}}`:    true,
		`{"json":{"downloadable":"1"}}`:     true,
		`{"json":{"downloadable":"false"}}`: false,
		`{"json":{"downloadable":"off"}}`:   false,
		`{"json":{"downloadable":"0"}}`:     false,
		`{"json":{"downloadable":1}}`:       true,
		`{"json":{"downloadable":1.0}}`:     true,
		`{"json":{"downloadable":2}}`:       false,
		`{"json":{"downloadable":0}}`:       false,
	} {
		in, err := parseWith(t, raw, on)
		if err != nil {
			t.Errorf("%s: %v (%q)", raw, err, fallback.Reason(err))
			continue
		}
		if in.Downloadable != want {
			t.Errorf("%s: Downloadable %v, want %v", raw, in.Downloadable, want)
		}
	}
}

// On, a value booleanString().optional() refuses is the schema's 400, handed back as input-invalid
// naming the key: null (optional admits only an absent key), a string outside z.stringbool, an array,
// an object.
func TestPortDownloadableRefused(t *testing.T) {
	on := Ports{Downloadable: true}
	for _, raw := range []string{
		`{"json":{"downloadable":null}}`,
		`{"json":{"downloadable":"maybe"}}`,
		`{"json":{"downloadable":""}}`,
		`{"json":{"downloadable":[]}}`,
		`{"json":{"downloadable":{}}}`,
	} {
		_, err := parseWith(t, raw, on)
		if fallback.Reason(err) != "input-invalid" || !strings.Contains(err.Error(), "downloadable") {
			t.Errorf("%s: %v (%q), want input-invalid naming downloadable", raw, err, fallback.Reason(err))
		}
	}
	// With null parity on, a null is the schema's own 400, answered first (§15.2.20).
	_, err := parseWith(t, `{"json":{"downloadable":null}}`, Ports{Downloadable: true, NullParity: true})
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.GetAllInputNull {
		t.Errorf("null downloadable with null parity: %v (answer %+v), want the GetAllInputNull answer", err, a)
	}
}

// The clause, normalized (norm), with and without the Public hold.
const (
	downloadableHead   = `EXISTS (SELECT 1 FROM "ModelVersion" dmv WHERE dmv."modelId" = m.id AND dmv.status = 'Published'::"ModelStatus" AND dmv."usageControl" = 'Download'::"ModelUsageControl"`
	downloadablePublic = downloadableHead + ` AND dmv.availability = 'Public'::"Availability")`
	downloadablePlain  = downloadableHead + `)`
	// supportsGenerationClause is the clause Node pushes just before downloadable; isFeatured's follows.
	supportsGenerationClause = `EXISTS (SELECT 1 FROM "GenerationCoverage" gc WHERE gc."modelId" = m."id" AND gc."coveredNext")`
	featuredClausePrefix     = `mm."modelId" = ANY($`
)

// The clause, its place and its binds: compared with the same query without it, the filter adds
// exactly the clause (held to Public exactly under HidePrivate), between the supportsGeneration clause
// and the isFeatured one, and binds nothing.
func TestBuildDownloadable(t *testing.T) {
	for _, c := range []struct {
		name        string
		hidePrivate bool
		clause      string
	}{
		{"private models hidden", true, downloadablePublic},
		{"private models shown", false, downloadablePlain},
	} {
		base := PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, HidePrivate: c.hidePrivate,
			SupportsGeneration: true, FeaturedModelIDs: []int{7, 8}, ExcludedUserIDs: []int{42}}
		plain := build(t, base)
		q := base
		q.Downloadable = true
		got := build(t, q)
		gotText, plainText := norm(got.Text), norm(plain.Text)
		inserted := c.clause + ` AND `
		if n := strings.Count(gotText, inserted); n != 1 || strings.Replace(gotText, inserted, "", 1) != plainText {
			t.Errorf("%s: want %q added once and nothing else:\n%s\nplain\n%s", c.name, inserted, gotText, plainText)
			continue
		}
		if !strings.Contains(gotText, supportsGenerationClause+` AND `+inserted+featuredClausePrefix) {
			t.Errorf("%s: the clause is not between supportsGeneration and isFeatured:\n%s", c.name, gotText)
		}
		if !reflect.DeepEqual(got.Args, plain.Args) {
			t.Errorf("%s: args %v, want the plain query's %v", c.name, got.Args, plain.Args)
		}
	}
	// Off, no usageControl test at all.
	if q := norm(build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1}).Text); strings.Contains(q, `"usageControl"`) {
		t.Errorf("no downloadable, yet a usageControl test:\n%s", q)
	}
}

// The input reaches the page query (Serve → servePage → PageQuery), held to Public versions exactly when
// private models are hidden (an `ids` list, even an empty one, or a creator shows them).
func TestServeDownloadableReachesQuery(t *testing.T) {
	for _, c := range []struct {
		name   string
		edit   func(*Input)
		clause string
	}{
		{"private models hidden", func(*Input) {}, downloadablePublic},
		{"ids present: private models shown", func(in *Input) { in.HasIDs = true }, downloadablePlain},
		{"creator page: private models shown", func(in *Input) { in.Username = "artist" }, downloadablePlain},
	} {
		e := newEnv([]testRow{})
		e.sources.users["artist"] = 9
		in := baseInput()
		in.Downloadable = true
		c.edit(in)
		if _, err := serve(t, e, in, nil); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(e.queries) != 1 {
			t.Fatalf("%s: %d page queries, want 1", c.name, len(e.queries))
		}
		if q := norm(e.queries[0]); strings.Count(q, c.clause) != 1 {
			t.Errorf("%s: want %q once in\n%s", c.name, c.clause, q)
		}
	}
	// Not set, no clause.
	e := newEnv([]testRow{})
	if _, err := serve(t, e, baseInput(), nil); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(e.queries[0], `"usageControl"`) {
		t.Errorf("no downloadable, yet a usageControl test:\n%s", norm(e.queries[0]))
	}
}

// The search path: the index request is the one without the filter (getModelsRaw's search reads only
// the query, the level and take), and the page query holds the hits AND the clause.
func TestServeDownloadableTextSearch(t *testing.T) {
	e, s := searchEnv([]int{913, 422}, []testRow{{id: 4, owner: 9, cursor: "a"}})
	in, err := parseWith(t, `{"json":{"query":"cat girl","limit":2,"browsingLevel":31,"downloadable":true}}`,
		Ports{Query: true, Downloadable: true})
	if err != nil {
		t.Fatalf("parse: %v (%q)", err, fallback.Reason(err))
	}
	if _, err := serve(t, e, in, nil); err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	wantReq := v1models.SearchRequest{Index: "models_v9", Query: "cat girl", Limit: 2, Filter: []string{"nsfwLevel IN [1,2,4,8,16]"}}
	if len(s.reqs) != 1 || !reflect.DeepEqual(s.reqs[0], wantReq) {
		t.Fatalf("search requests %#v, want [%#v]", s.reqs, wantReq)
	}
	q := norm(e.queries[0])
	if !strings.Contains(q, `WHERE mm."modelId" = ANY($1::int4[]) AND`) || strings.Count(q, downloadablePublic) != 1 {
		t.Fatalf("page query: want the hits and the downloadable clause:\n%s", q)
	}
}

// Invariant guard against drift (true at this port): the Node text this port transcribes is still the
// app's. The schema line is pinned whole; getModelsRaw names `downloadable` exactly twice (the
// destructuring and its `if`), so a new read of it (the search filter, the cursor) fails here; the
// block's text, whitespace normalized, is pinned whole (the Public-hold condition included); and the
// SQL of each arm read out of it must equal the clause TestBuildDownloadable holds Build to.
func TestDownloadableNodeSourcePinned(t *testing.T) {
	schemaB, err := os.ReadFile("../../../../src/server/schema/model.schema.ts")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(schemaB), "\n  downloadable: booleanString().optional(),\n") {
		t.Error("model.schema.ts no longer has the line `  downloadable: booleanString().optional(),`")
	}
	svcB, err := os.ReadFile("../../../../src/server/services/model.service.ts")
	if err != nil {
		t.Fatal(err)
	}
	svc := string(svcB)
	start := strings.Index(svc, "export const getModelsRaw = async (")
	if start < 0 {
		t.Fatal("model.service.ts no longer declares getModelsRaw")
	}
	end := strings.Index(svc[start+1:], "\nexport ")
	if end < 0 {
		t.Fatal("getModelsRaw's end not found")
	}
	body := svc[start : start+1+end]
	if n := len(regexp.MustCompile(`\bdownloadable\b`).FindAllString(body, -1)); n != 2 {
		t.Errorf("getModelsRaw names `downloadable` %d times, want 2 (the destructuring and `if (downloadable)`)", n)
	}
	const head = "\n  if (downloadable) {\n"
	i := strings.Index(body, head)
	if i < 0 {
		t.Fatal("getModelsRaw no longer has `if (downloadable) {`")
	}
	block, _, found := strings.Cut(body[i:], "\n  }\n")
	if !found {
		t.Fatal("getModelsRaw's `if (downloadable)` block does not end")
	}
	const want = "if (downloadable) { // Paid versions count: Hide Paid is the filter for those. AND.push( Prisma.sql`EXISTS (" +
		` SELECT 1 FROM "ModelVersion" dmv WHERE dmv."modelId" = m.id AND dmv.status = 'Published'::"ModelStatus" AND dmv."usageControl" = 'Download'::"ModelUsageControl" ` +
		"${ hidePrivateModels || publicVersionsOnly ? Prisma.sql`AND dmv.availability = 'Public'::\"Availability\"` : Prisma.empty } )` );"
	if got := strings.TrimSpace(wsRun.ReplaceAllString(block, " ")); got != want {
		t.Errorf("getModelsRaw's downloadable block is now\n%s\nwant\n%s", got, want)
	}
	// Node's SQL for each arm, read out of the template (its text before `${`, the Public hold's text,
	// the closing `)`), is the clause TestBuildDownloadable holds Build to.
	_, tmpl, ok1 := strings.Cut(block, "Prisma.sql`")
	prefix, rest, ok2 := strings.Cut(tmpl, "${")
	_, hold, ok3 := strings.Cut(rest, "? Prisma.sql`")
	hold, _, ok4 := strings.Cut(hold, "`")
	if !ok1 || !ok2 || !ok3 || !ok4 {
		t.Fatalf("the downloadable block's template is not `Prisma.sql` with a `? Prisma.sql` hold:\n%s", block)
	}
	if got := norm(prefix + " " + hold + " )"); got != downloadablePublic {
		t.Errorf("Node's Public arm is\n%s\nBuild's\n%s", got, downloadablePublic)
	}
	if got := norm(prefix + " )"); got != downloadablePlain {
		t.Errorf("Node's plain arm is\n%s\nBuild's\n%s", got, downloadablePlain)
	}
}
