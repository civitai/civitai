package feed

import (
	"context"
	"encoding/json"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// inputPortsOn is every port of this file on.
var inputPortsOn = InfinitePorts{
	NotPublished: true, Scheduled: true, JumpTo: true, IncludeBaseModel: true, Hidden: true, ImageID: true, UnknownKey: true,
}

// Off (the default) each input falls back as before the port, as `input-<key>`; and a port lifts only
// its own key: with every other one on, the key still falls back.
func TestInputPortsOffFallBackAsBefore(t *testing.T) {
	for _, c := range []struct {
		input, reason string
		off           func(*InfinitePorts)
	}{
		{`{"notPublished":true,"userId":5}`, "input-notPublished", func(p *InfinitePorts) { p.NotPublished = false }},
		{`{"scheduled":true,"userId":5}`, "input-scheduled", func(p *InfinitePorts) { p.Scheduled = false }},
		{`{"jumpTo":"2024-02","userId":5}`, "input-jumpTo", func(p *InfinitePorts) { p.JumpTo = false }},
		{`{"includeBaseModel":true}`, "input-includeBaseModel", func(p *InfinitePorts) { p.IncludeBaseModel = false }},
		{`{"hidden":true}`, "input-hidden", func(p *InfinitePorts) { p.Hidden = false }},
		{`{"imageId":7}`, "input-imageId", func(p *InfinitePorts) { p.ImageID = false }},
		{`{"deleted":true}`, "input-unknown-key", func(p *InfinitePorts) { p.UnknownKey = false }},
	} {
		if _, err := ParseInfinite(parseObj(t, c.input)); fallback.Reason(err) != c.reason {
			t.Errorf("%s with every port off: %v, want %s", c.input, err, c.reason)
		}
		ports := inputPortsOn
		c.off(&ports)
		if _, err := ParseInfiniteWith(parseObj(t, c.input), ports); fallback.Reason(err) != c.reason {
			t.Errorf("%s with only its own port off: %v, want %s", c.input, err, c.reason)
		}
		if _, err := ParseInfiniteWith(parseObj(t, c.input), inputPortsOn); err != nil {
			t.Errorf("%s with its port on: %v, want it read", c.input, err)
		}
	}
	// A falsy value of a key that falls back on truthiness was, and stays, no filter.
	for _, input := range []string{`{"notPublished":false}`, `{"scheduled":""}`, `{"hidden":false}`, `{"includeBaseModel":null}`, `{"jumpTo":""}`} {
		if _, err := ParseInfinite(parseObj(t, input)); err != nil {
			t.Errorf("%s off: %v, want no fallback as before", input, err)
		}
	}
}

// `notPublished` and `scheduled` are z.coerce.boolean(): Boolean(value) of whatever is sent.
func TestParseCoercedVisibility(t *testing.T) {
	for raw, want := range map[string]bool{
		`true`: true, `false`: false, `"false"`: true, `"0"`: true, `""`: false, `0`: false, `-0`: false,
		`0.0`: false, `1`: true, `-2.5`: true, `null`: false, `[]`: true, `{}`: true,
	} {
		for _, key := range []string{"notPublished", "scheduled"} {
			in, err := ParseInfiniteWith(parseObj(t, `{"`+key+`":`+raw+`}`), inputPortsOn)
			if err != nil {
				t.Fatalf("%s: %s: %v", key, raw, err)
			}
			got := in.NotPublished
			if key == "scheduled" {
				got = in.Scheduled
			}
			if got != want {
				t.Errorf("%s: %s -> %v, want %v", key, raw, got, want)
			}
		}
	}
}

// The schema's own types for the other ported keys: a value it rejects is its BAD_REQUEST.
func TestParseInputPortValues(t *testing.T) {
	in, err := ParseInfiniteWith(parseObj(t, `{"jumpTo":"2024-02","includeBaseModel":true,"hidden":true,"imageId":7}`), inputPortsOn)
	if err != nil {
		t.Fatal(err)
	}
	if in.JumpTo != "2024-02" || !in.IncludeBaseModel || !in.Hidden || in.ImageID != 7 {
		t.Fatalf("read: %+v", in)
	}
	in, err = ParseInfiniteWith(parseObj(t, `{"includeBaseModel":false,"hidden":false,"imageId":-3}`), inputPortsOn)
	if err != nil || in.IncludeBaseModel || in.Hidden || in.ImageID != -3 {
		t.Fatalf("false / a negative id: %+v, %v", in, err)
	}
	for input, reason := range map[string]string{
		`{"jumpTo":"2024-13"}`:        "input-invalid",
		`{"jumpTo":"2024-1"}`:         "input-invalid",
		`{"jumpTo":null}`:             "input-invalid",
		`{"jumpTo":202402}`:           "input-invalid",
		`{"includeBaseModel":"true"}`: "input-invalid",
		`{"includeBaseModel":null}`:   "input-invalid",
		`{"hidden":1}`:                "input-invalid",
		`{"hidden":null}`:             "input-invalid",
		`{"imageId":"7"}`:             "input-invalid",
		`{"imageId":null}`:            "input-invalid",
		`{"imageId":1.5}`:             "input-imageId",
		`{"imageId":2147483648}`:      "input-imageId",
		`{"hidden":true,"hubId":4}`:   "input-invalid", // the schema's superRefine: a hub beside a Postgres-path input
		`{"imageId":7,"hubId":4}`:     "input-invalid",
	} {
		ports := inputPortsOn
		ports.HubID = true
		if _, err := ParseInfiniteWith(parseObj(t, input), ports); fallback.Reason(err) != reason {
			t.Errorf("%s: %v, want %s", input, err, reason)
		}
	}
}

// With the unknown-key port on, a key outside the schema reads as absent, as zod strips it; the
// schema's own keys are still read.
func TestParseUnknownKeyStripped(t *testing.T) {
	in, err := ParseInfiniteWith(parseObj(t, `{"deleted":true,"nsfw":true,"imageIds":[1,2],"includeMeta":true,"id":9,"limit":2}`), InfinitePorts{UnknownKey: true})
	if err != nil {
		t.Fatal(err)
	}
	if in.Limit != 2 {
		t.Fatalf("limit = %d, want 2", in.Limit)
	}
	// Only unknown keys: an unported schema key still falls back.
	if _, err := ParseInfiniteWith(parseObj(t, `{"deleted":true,"reviewId":4}`), InfinitePorts{UnknownKey: true}); fallback.Reason(err) != "input-reviewId" {
		t.Fatalf("reviewId beside an unknown key: %v, want input-reviewId", err)
	}
	// The gallery still falls back on it.
	if _, err := Parse(parseObj(t, `{"deleted":true}`)); fallback.Reason(err) != "input-unknown-key" {
		t.Fatalf("gallery: %v", err)
	}
}

// The unknown-key port strips only the keys production sends (deleted, id, imageIds, includeMeta,
// nsfw: the owner's allowlist): any other key outside the schema is still the `input-unknown-key`
// hand-back, so a key the app adds before this service knows it is never answered as absent.
func TestUnknownKeyPortAllowlistOnly(t *testing.T) {
	for _, input := range []string{
		`{"brandNewKey":true}`,
		`{"deleted":true,"brandNewKey":1}`,
		`{"Deleted":true}`,
		`{"imageids":[1]}`,
	} {
		if _, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{UnknownKey: true}); fallback.Reason(err) != "input-unknown-key" {
			t.Errorf("%s with the port on: %v, want input-unknown-key", input, err)
		}
	}
	for _, input := range []string{`{"deleted":true}`, `{"id":9}`, `{"imageIds":[1,2]}`, `{"includeMeta":true}`, `{"nsfw":"true"}`} {
		if _, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{UnknownKey: true}); err != nil {
			t.Errorf("%s with the port on: %v, want it read as absent", input, err)
		}
	}
}

// strippedUnknownKeys are outside getInfiniteImagesSchema: one the schema gains must be parsed, not
// stripped.
func TestStrippedUnknownKeysAreStrippedByZod(t *testing.T) {
	for _, k := range strippedUnknownKeys {
		if imagesSchema.Has(k) {
			t.Errorf("%s is a getInfiniteImagesSchema key now: parse it (or classify it) instead of stripping it", k)
		}
	}
}

// requiresImageDbPath, isViewerScopedImageFeed and isScopedImageFeed read the new inputs.
func TestInputPortsRouting(t *testing.T) {
	for _, c := range []struct {
		name                   string
		in                     InfiniteInput
		dbPath, viewer, scoped bool
	}{
		{"hidden", InfiniteInput{Hidden: true}, true, true, false},
		{"imageId", InfiniteInput{ImageID: 7}, true, false, true},
		{"notPublished", InfiniteInput{NotPublished: true, UserID: 5}, false, true, true},
		{"scheduled", InfiniteInput{Scheduled: true}, false, true, false},
		{"jumpTo", InfiniteInput{JumpTo: "2024-02", UserID: 5}, false, false, true},
		{"includeBaseModel", InfiniteInput{IncludeBaseModel: true}, false, false, false},
	} {
		if got := c.in.dbPath(); got != c.dbPath {
			t.Errorf("%s: dbPath %v, want %v", c.name, got, c.dbPath)
		}
		if got := c.in.ViewerScoped(); got != c.viewer {
			t.Errorf("%s: ViewerScoped %v, want %v", c.name, got, c.viewer)
		}
		if got := c.in.scopedFeed(); got != c.scoped {
			t.Errorf("%s: scopedFeed %v, want %v", c.name, got, c.scoped)
		}
	}
}

// getAllImagesUncaptured's publish clause: `notPublished` only for a moderator or the viewer's own
// creator scope; `scheduled` for a signed-in viewer without `publishedOnly`; pending, none.
func TestPublishClause(t *testing.T) {
	const (
		strict      = `(p."publishedAt" < now())`
		unpublished = `(p."publishedAt" IS NULL)`
	)
	scheduledRE := regexp.MustCompile(`\(p\."publishedAt" < now\(\) OR \(p\."userId" = \$(\d+) AND p\."publishedAt" > now\(\)\)\)`)
	for _, c := range []struct {
		name               string
		q                  ImagesQuery
		strict, unpub, sch bool
	}{
		{"notPublished, own scope", ImagesQuery{ViewerID: 5, TargetUserID: 5, NotPublished: true}, false, true, false},
		{"notPublished, another creator", ImagesQuery{ViewerID: 5, TargetUserID: 6, NotPublished: true}, true, false, false},
		{"notPublished, no creator", ImagesQuery{ViewerID: 5, NotPublished: true}, true, false, false},
		{"notPublished, signed out", ImagesQuery{TargetUserID: 5, NotPublished: true}, true, false, false},
		{"notPublished, a moderator on anyone", ImagesQuery{ViewerID: 9, IsModerator: true, TargetUserID: 6, NotPublished: true}, false, true, false},
		{"notPublished beside pending, own", ImagesQuery{ViewerID: 5, TargetUserID: 5, NotPublished: true, Pending: true}, false, true, false},
		{"notPublished beside pending, another", ImagesQuery{ViewerID: 5, TargetUserID: 6, NotPublished: true, Pending: true}, false, false, false},
		{"notPublished refused, then scheduled", ImagesQuery{ViewerID: 5, TargetUserID: 6, NotPublished: true, Scheduled: true}, false, false, true},
		{"scheduled, signed in", ImagesQuery{ViewerID: 5, Scheduled: true}, false, false, true},
		{"scheduled beside publishedOnly", ImagesQuery{ViewerID: 5, Scheduled: true, PublishedOnly: true}, true, false, false},
		{"scheduled, signed out", ImagesQuery{Scheduled: true}, true, false, false},
		{"scheduled beside pending", ImagesQuery{ViewerID: 5, Scheduled: true, Pending: true}, false, false, false},
		{"neither", ImagesQuery{ViewerID: 5}, true, false, false},
	} {
		q := c.q
		q.Limit, q.Sort, q.BrowsingLevel = 2, SortNewest, 1
		b := q.Build()
		if got := strings.Contains(b.SQL, strict); got != c.strict {
			t.Errorf("%s: strict clause %v, want %v", c.name, got, c.strict)
		}
		if got := strings.Contains(b.SQL, unpublished); got != c.unpub {
			t.Errorf("%s: unpublished clause %v, want %v", c.name, got, c.unpub)
		}
		m := scheduledRE.FindStringSubmatch(b.SQL)
		if (m != nil) != c.sch {
			t.Errorf("%s: scheduled clause %v, want %v:\n%s", c.name, m != nil, c.sch, b.SQL)
		}
		if m != nil {
			n, _ := strconv.Atoi(m[1])
			if b.Args[n-1] != 5 {
				t.Errorf("%s: the carve-out binds %v, want the viewer 5", c.name, b.Args[n-1])
			}
		}
	}
}

// `hidden`: the viewer's hidden ids first, never cached (a version gallery otherwise is).
func TestHiddenClause(t *testing.T) {
	q := ImagesQuery{Limit: 2, Sort: SortNewest, BrowsingLevel: 1, ModelVersionID: 40, ViewerID: 5}
	if b := q.Build(); b.CacheTTL != 10*time.Minute || strings.Contains(b.SQL, `i."id" = ANY(`) {
		t.Fatalf("control: a version gallery is cached 10 min without an id clause, got %v", b.CacheTTL)
	}
	q.HiddenImageIDs = []int{31, 30}
	b := q.Build()
	if b.CacheTTL != 0 || b.CacheTags != nil {
		t.Fatalf("hidden: cache %v %v, want none", b.CacheTTL, b.CacheTags)
	}
	post, ids, version := strings.Index(b.SQL, `i."postId" IS NOT NULL`), strings.Index(b.SQL, `i."id" = ANY($1::int[])`), strings.Index(b.SQL, `irr."modelVersionId" = $`)
	if post < 0 || ids < 0 || version < 0 || post >= ids || ids >= version {
		t.Fatalf("hidden: want the ids clause right after the post's (%d %d %d):\n%s", post, ids, version, b.SQL)
	}
	if !reflect.DeepEqual(b.Args[0], []int{31, 30}) {
		t.Fatalf("hidden: first arg %v, want [31 30]", b.Args[0])
	}
}

// `jumpTo` on Postgres: the creator's edge image id of the month, after the period clause and before
// the cursor; only with a creator and a chronological sort.
func TestJumpToClause(t *testing.T) {
	q := ImagesQuery{Limit: 2, Sort: SortNewest, BrowsingLevel: 1, TargetUserID: 5, JumpTo: "2024-02", Period: "Year", Cursor: 900}
	b := q.Build()
	period := strings.Index(b.SQL, `i."createdAt" >= date_trunc`)
	jump := strings.Index(b.SQL, `i."id" <= (
      SELECT j.id FROM "Image" j
      WHERE j."userId" = $`)
	cursor := strings.Index(b.SQL, `((i."id" <= $`)
	if period < 0 || jump < 0 || cursor < 0 || period >= jump || jump >= cursor {
		t.Fatalf("want period < jump < cursor (%d %d %d):\n%s", period, jump, cursor, b.SQL)
	}
	if !strings.Contains(b.SQL, `ORDER BY j."createdAt" DESC LIMIT 1`) || !bindsArg(b.Args, time.Date(2024, 3, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("Newest: want the month's end bound:\n%s\n%v", b.SQL, b.Args)
	}
	q.Sort, q.Cursor = SortOldest, 0
	b = q.Build()
	if !strings.Contains(b.SQL, `i."id" >= (`) || !strings.Contains(b.SQL, `j."createdAt" >= $`) ||
		!strings.Contains(b.SQL, `ORDER BY j."createdAt" ASC LIMIT 1`) || !bindsArg(b.Args, time.Date(2024, 2, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("Oldest: want the month's start bound:\n%s\n%v", b.SQL, b.Args)
	}
	for name, edit := range map[string]func(*ImagesQuery){
		"no creator":   func(q *ImagesQuery) { q.TargetUserID = 0 },
		"another sort": func(q *ImagesQuery) { q.Sort = SortMostReactions },
		"no month":     func(q *ImagesQuery) { q.JumpTo = "" },
	} {
		q := ImagesQuery{Limit: 2, Sort: SortNewest, BrowsingLevel: 1, TargetUserID: 5, JumpTo: "2024-02"}
		edit(&q)
		if b := q.Build(); strings.Contains(b.SQL, `FROM "Image" j`) {
			t.Errorf("%s: want no jump clause", name)
		}
	}
}

// `includeBaseModel`: the detected and the uploader-asserted version ids in cached order, the first
// Checkpoint's base model; an image with no entry `[]`, `[]`, null; without the include `[]`, `[]`,
// undefined.
func TestInfiniteWireIncludeBaseModel(t *testing.T) {
	rows := []RawImage{infRow(11, 100), infRow(12, 100)}
	hy := &Hydrated{Basic: map[int]hydrate.BasicUser{5: {ID: 5, Username: "alice"}}, Resources: map[int][]hydrate.ImageResource{
		11: {
			{ModelVersionID: 40, Detected: true, ModelType: "LORA", BaseModel: "SDXL 1.0"},
			{ModelVersionID: 41, Detected: false, ModelType: "Checkpoint", BaseModel: "Pony"},
			{ModelVersionID: 42, Detected: true, ModelType: "Checkpoint", BaseModel: "SD 1.5"},
		},
	}}
	now := time.Date(2024, 3, 2, 9, 0, 0, 0, time.UTC)
	field := func(img Image, key string) any {
		v, ok := img.Wire.Get(key)
		if !ok {
			t.Fatalf("image %d has no %s", img.ID, key)
		}
		return v
	}
	images := BuildInfiniteImages(rows, hy, Viewer{}, now)
	if len(images) != 2 {
		t.Fatalf("%d images", len(images))
	}
	if got := field(images[0], "modelVersionIds"); !reflect.DeepEqual(got, []any{int64(40), int64(42)}) {
		t.Errorf("modelVersionIds = %v, want [40 42]", got)
	}
	if got := field(images[0], "modelVersionIdsManual"); !reflect.DeepEqual(got, []any{int64(41)}) {
		t.Errorf("modelVersionIdsManual = %v, want [41]", got)
	}
	if got := field(images[0], "baseModel"); got != "Pony" {
		t.Errorf("baseModel = %v, want Pony", got)
	}
	if a, b, c := field(images[1], "modelVersionIds"), field(images[1], "modelVersionIdsManual"), field(images[1], "baseModel"); !reflect.DeepEqual(a, []any{}) || !reflect.DeepEqual(b, []any{}) || c != nil {
		t.Errorf("no entry: %v %v %v, want [] [] null", a, b, c)
	}
	hy.Resources = nil
	images = BuildInfiniteImages(rows, hy, Viewer{}, now)
	if got := field(images[0], "baseModel"); got != (superjson.Undefined{}) {
		t.Errorf("without the include: baseModel %v, want undefined", got)
	}
	if got := field(images[0], "modelVersionIds"); !reflect.DeepEqual(got, []any{}) {
		t.Errorf("without the include: modelVersionIds %v, want []", got)
	}
	// Key order: baseModel right before user, after modelVersionIdsManual (and publishedAt).
	keys := make([]string, 0, len(images[0].Wire))
	for _, f := range images[0].Wire {
		keys = append(keys, f.Key)
	}
	at := slices.Index(keys, "baseModel")
	if at < 1 || keys[at+1] != "user" || keys[at-1] != "modelVersionIdsManual" {
		t.Errorf("baseModel at %d in %v", at, keys)
	}
}

// bindsArg reports whether args binds want (reflect.DeepEqual: an arg may be a slice).
func bindsArg(args []any, want any) bool {
	for _, a := range args {
		if reflect.DeepEqual(a, want) {
			return true
		}
	}
	return false
}

// --- ServeInfinite over the fakes (infinite_test.go) ---------------------------------------------

// hiddenSources is fakeV1Sources with a viewer's Hide engagements.
type hiddenSources struct {
	*fakeV1Sources
	hidden map[int][]int
	asked  []int
}

func (s *hiddenSources) HiddenImageIDs(_ context.Context, userID int) ([]int, error) {
	s.asked = append(s.asked, userID)
	return s.hidden[userID], nil
}

// resourceHydrator is recordingHydrator with imageResourcesCache.
type resourceHydrator struct {
	*recordingHydrator
	res   map[int][]hydrate.ImageResource
	asked [][]int
}

func (h *resourceHydrator) ImageResources(_ context.Context, ids []int) (map[int][]hydrate.ImageResource, error) {
	h.asked = append(h.asked, ids)
	return h.res, nil
}

// serveInfWith is serveInf with ports.
func serveInfWith(t *testing.T, f *infFixture, ports InfinitePorts, m map[string]any, req InfiniteRequest) (map[string]any, *InfiniteAnswer, error) {
	t.Helper()
	in, err := ParseInfiniteWith(m, ports)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	req.Input = in
	ans, err := ServeInfinite(context.Background(), f.deps, req)
	if err != nil {
		return nil, nil, err
	}
	raw, err := superjson.Serialize(ans.Value)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		JSON map[string]any `json:"json"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	return env.JSON, ans, nil
}

func TestServeHidden(t *testing.T) {
	ports := InfinitePorts{Hidden: true}
	newF := func(hidden map[int][]int) (*infFixture, *hiddenSources) {
		f := newInfFixture(t)
		src := &hiddenSources{fakeV1Sources: f.deps.Sources.(*fakeV1Sources), hidden: hidden}
		f.deps.Sources = src
		f.rows = []RawImage{infRow(31, 100), infRow(30, 100)}
		return f, src
	}
	m := map[string]any{"hidden": true, "sort": "Newest", "limit": num("2")}

	// Signed out: Node's 401, left to it; nothing read.
	f, src := newF(nil)
	if _, _, err := serveInfWith(t, f, ports, m, InfiniteRequest{Cap: 1}); fallback.Reason(err) != "hidden-signed-out" {
		t.Fatalf("signed out: %v, want hidden-signed-out", err)
	}
	if len(src.asked) != 0 || len(f.sql) != 0 || len(f.feed.queries) != 0 {
		t.Fatalf("signed out read %v / %d queries / feed %v", src.asked, len(f.sql), f.feed.queries)
	}

	// Signed in with nothing hidden: getAllImages' own empty page, stamped db, no page query.
	f, src = newF(map[int][]int{})
	j, ans, err := serveInfWith(t, f, ports, m, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 5}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(j, map[string]any{"items": []any{}, "nextCursor": nil, "source": "db"}) || !ans.Trivial || len(f.sql) != 0 || !reflect.DeepEqual(src.asked, []int{5}) {
		t.Fatalf("none hidden: %v trivial %v, %d queries, asked %v", j, ans.Trivial, len(f.sql), src.asked)
	}
	if k := ans.Value[0].Key; k != "items" {
		t.Fatalf("none hidden: first key %q, want items (`{ items: [], nextCursor: undefined }`)", k)
	}

	// Signed in with hidden images: the Postgres page filtered to them, never the feed.
	f, _ = newF(map[int][]int{5: {31, 30}})
	j, _, err = serveInfWith(t, f, ports, m, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 5}})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.feed.queries) != 0 || len(f.sql) != 1 || !strings.Contains(f.sql[0], `i."id" = ANY($1::int[])`) || !reflect.DeepEqual(f.sqlArgs[0][0], []int{31, 30}) {
		t.Fatalf("hidden page: feed %v, sql %v args %v", f.feed.queries, f.sql, f.sqlArgs)
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{31, 30}) || j["source"] != "db" {
		t.Fatalf("hidden page: %v source %v", got, j["source"])
	}
}

func TestServeImageID(t *testing.T) {
	f := newInfFixture(t)
	f.rows = []RawImage{infRow(31, 100)}
	j, _, err := serveInfWith(t, f, InfinitePorts{ImageID: true}, map[string]any{"imageId": num("31")}, InfiniteRequest{Cap: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.feed.queries) != 0 || len(f.sql) != 1 || !regexp.MustCompile(`i\.id = \$\d+`).MatchString(f.sql[0]) || !bindsArg(f.sqlArgs[0], 31) {
		t.Fatalf("imageId: feed %v, sql %v args %v", f.feed.queries, f.sql, f.sqlArgs)
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{31}) || j["source"] != "db" {
		t.Fatalf("imageId page: %v source %v", got, j["source"])
	}
}

func TestServeNotPublishedFeedPath(t *testing.T) {
	ports := InfinitePorts{NotPublished: true}
	m := map[string]any{"userId": num("5"), "notPublished": true, "sort": "Newest", "limit": num("3")}

	// Signed out: the mapper's visibility; the hydrate may not ask for drafts, so the publish clause.
	f := newInfFixture(t)
	f.rows = []RawImage{infRow(11, 100)}
	const q = "levels=1&excludedTags=9901&userIds=5&excludePoi=1&visibility=unpublished&sort=newest&limit=3"
	f.feed.answers[q] = feedsvc.Answer{Status: 200, IDs: []int{11}}
	if _, _, err := serveInfWith(t, f, ports, m, InfiniteRequest{Cap: 1}); err != nil {
		t.Fatalf("signed out: %v", err)
	}
	if !reflect.DeepEqual(f.feed.queries, []string{q}) || len(f.sql) != 1 ||
		!strings.Contains(f.sql[0], `(p."publishedAt" < now())`) || strings.Contains(f.sql[0], `(p."publishedAt" IS NULL)`) {
		t.Fatalf("signed out: feed %v, hydrate %v", f.feed.queries, f.sql)
	}

	// The viewer's own scope: the hydrate reads the drafts.
	f = newInfFixture(t)
	f.rows = []RawImage{infRow(11, 100)}
	const own = "levels=1&userIds=5&excludePoi=1&viewerId=5&visibility=unpublished&sort=newest&limit=3"
	f.feed.answers[own] = feedsvc.Answer{Status: 200, IDs: []int{11}}
	if _, _, err := serveInfWith(t, f, ports, m, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 5}}); err != nil {
		t.Fatalf("own: %v", err)
	}
	if !reflect.DeepEqual(f.feed.queries, []string{own}) || len(f.sql) != 1 ||
		!strings.Contains(f.sql[0], `(p."publishedAt" IS NULL)`) || strings.Contains(f.sql[0], `(p."publishedAt" < now())`) {
		t.Fatalf("own: feed %v, hydrate %v", f.feed.queries, f.sql)
	}

	// Without a creator: the mapper's refusal, the empty feed page, no feed call.
	f = newInfFixture(t)
	j, ans, err := serveInfWith(t, f, ports, map[string]any{"notPublished": true, "sort": "Newest"}, InfiniteRequest{Cap: 1})
	if err != nil || len(f.feed.queries) != 0 || !ans.Trivial || !reflect.DeepEqual(j, map[string]any{"items": []any{}, "nextCursor": nil, "source": "feed"}) {
		t.Fatalf("no creator: %v %v, feed %v", j, err, f.feed.queries)
	}
}

func TestServeJumpToFeedPath(t *testing.T) {
	f := newInfFixture(t)
	f.rows = []RawImage{infRow(11, 100)}
	const q = "levels=1&excludedTags=9901&userIds=5&excludePoi=1&sort=newest&limit=3&cursor=1709251199999%7C2147483647"
	f.feed.answers[q] = feedsvc.Answer{Status: 200, IDs: []int{11}}
	_, _, err := serveInfWith(t, f, InfinitePorts{JumpTo: true},
		map[string]any{"userId": num("5"), "jumpTo": "2024-02", "sort": "Newest", "limit": num("3")}, InfiniteRequest{Cap: 1})
	if err != nil {
		t.Fatal(err)
	}
	// The feed bounds the month; the hydrate drops the jump (feedHydrateQuery).
	if !reflect.DeepEqual(f.feed.queries, []string{q}) || len(f.sql) != 1 || strings.Contains(f.sql[0], `FROM "Image" j`) {
		t.Fatalf("feed %v, hydrate %v", f.feed.queries, f.sql)
	}
}

func TestServeIncludeBaseModel(t *testing.T) {
	f := newInfFixture(t)
	h := &resourceHydrator{recordingHydrator: f.hydrator, res: map[int][]hydrate.ImageResource{
		11: {{ModelVersionID: 41, ModelType: "Checkpoint", BaseModel: "Pony"}},
	}}
	f.deps.Hydrator = h
	f.rows = []RawImage{infRow(11, 100)}
	const q = "levels=1&excludedTags=9901&excludePoi=1&sort=newest&limit=3"
	f.feed.answers[q] = feedsvc.Answer{Status: 200, IDs: []int{11}}
	j, _, err := serveInfWith(t, f, InfinitePorts{IncludeBaseModel: true},
		map[string]any{"includeBaseModel": true, "sort": "Newest", "limit": num("3")}, InfiniteRequest{Cap: 1})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(h.asked, [][]int{{11}}) {
		t.Fatalf("resources asked for %v, want [[11]]", h.asked)
	}
	item := j["items"].([]any)[0].(map[string]any)
	if item["baseModel"] != "Pony" || !reflect.DeepEqual(item["modelVersionIdsManual"], []any{float64(41)}) || !reflect.DeepEqual(item["modelVersionIds"], []any{}) {
		t.Fatalf("item: baseModel %v manual %v detected %v", item["baseModel"], item["modelVersionIdsManual"], item["modelVersionIds"])
	}
	// A hydrator without the cache reader falls back rather than answering without it.
	f = newInfFixture(t)
	f.rows = []RawImage{infRow(11, 100)}
	f.feed.answers[q] = feedsvc.Answer{Status: 200, IDs: []int{11}}
	if _, _, err := serveInfWith(t, f, InfinitePorts{IncludeBaseModel: true},
		map[string]any{"includeBaseModel": true, "sort": "Newest", "limit": num("3")}, InfiniteRequest{Cap: 1}); fallback.Reason(err) != "include-base-model-unconfigured" {
		t.Fatalf("no reader: %v", err)
	}
}
