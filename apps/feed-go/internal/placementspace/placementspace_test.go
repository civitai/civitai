package placementspace

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// ParseInput takes getPlacementSpaceSchema's shape: a surface of placementSurfaces, image or model, a
// positive safe-integer id within int4; anything else is input-invalid, an extra key input-unknown-key.
func TestParseInput(t *testing.T) {
	ok := map[string]any{"surface": "sticker", "targetType": "image", "targetId": json.Number("41")}
	in, err := ParseInput(ok)
	if err != nil || in != (Input{Surface: "sticker", TargetType: "image", TargetID: 41}) {
		t.Fatalf("valid input: %+v, %v", in, err)
	}
	with := func(k string, v any) map[string]any {
		m := map[string]any{"surface": "galleryPromotion", "targetType": "model", "targetId": float64(7)}
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
		return m
	}
	if in, err := ParseInput(with("x", nil)); err != nil || in.Surface != "galleryPromotion" || in.TargetType != "model" || in.TargetID != 7 {
		t.Errorf("another surface and target parse (and are handed back by Serve): %+v, %v", in, err)
	}
	for name, c := range map[string]struct {
		raw    map[string]any
		reason string
	}{
		"extra key":           {with("x", "y"), "input-unknown-key"},
		"no surface":          {with("surface", nil), "input-invalid"},
		"unknown surface":     {with("surface", "comic"), "input-invalid"},
		"post target":         {with("targetType", "post"), "input-invalid"},
		"no id":               {with("targetId", nil), "input-invalid"},
		"zero id":             {with("targetId", json.Number("0")), "input-invalid"},
		"fractional id":       {with("targetId", json.Number("1.5")), "input-invalid"},
		"string id":           {with("targetId", "1"), "input-invalid"},
		"id past int4":        {with("targetId", json.Number("2147483648")), "input-invalid"},
		"id past safe":        {with("targetId", json.Number("9007199254740993")), "input-invalid"},
		"non-string surface":  {with("surface", float64(1)), "input-invalid"},
		"non-string target":   {with("targetType", true), "input-invalid"},
		"infinite id literal": {with("targetId", json.Number("1e400")), "input-invalid"},
	} {
		if _, err := ParseInput(c.raw); fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, want %s", name, err, c.reason)
		}
	}
	if _, err := ParseInput(with("targetId", json.Number("2147483647"))); err != nil {
		t.Errorf("the largest int4 id: %v", err)
	}
	// `authed` is the key the site's tRPC client adds to a signed-in browser's input
	// (authedCacheBypassLink): the schema strips it whatever its value, so it is ignored.
	for _, v := range []any{true, false} {
		if in, err := ParseInput(with("authed", v)); err != nil || in != (Input{Surface: "galleryPromotion", TargetType: "model", TargetID: 7}) {
			t.Errorf("authed %v: %+v, %v; want the input, the key ignored", v, in, err)
		}
	}
	for name, raw := range map[string]map[string]any{
		"another key beside authed":     {"surface": "sticker", "targetType": "image", "targetId": float64(7), "authed": true, "x": 1},
		"an infinite query's direction": {"surface": "sticker", "targetType": "image", "targetId": float64(7), "direction": "forward"},
		"authed spelled otherwise":      {"surface": "sticker", "targetType": "image", "targetId": float64(7), "Authed": true},
	} {
		if _, err := ParseInput(raw); fallback.Reason(err) != "input-unknown-key" {
			t.Errorf("%s: %v, want input-unknown-key", name, err)
		}
	}
	if _, err := ParseInput(map[string]any{"authed": true}); fallback.Reason(err) != "input-invalid" {
		t.Errorf("authed alone: %v, want input-invalid", err)
	}
}

// scenario is one target's rows on the two pools, matched by statement.
type scenario struct {
	target   []any // id, userId, postId, type, username; nil: no row
	spaces   [][]any
	config   []any // key, value; nil: no row
	score    []any
	subs     [][]any
	reserved []int64 // all, team, event
	fail     string  // a statement substring whose query fails
}

func sub(status, metadata, productMetadata string) []any {
	row := make([]any, 23)
	row[1] = status
	var m, pm any
	_ = json.Unmarshal([]byte(metadata), &m)
	_ = json.Unmarshal([]byte(productMetadata), &pm)
	row[9], row[14] = m, pm
	return row
}

// callsMu guards the statements a scenario records.
var callsMu sync.Mutex

func (sc scenario) db(calls *[]string) *testkit.DB {
	route := func(match string, rows func([]any) (*testkit.Rows, error)) testkit.Route {
		return testkit.Route{Match: match, Rows: func(args []any) (*testkit.Rows, error) {
			// Serve reads the config, the score and the subscriptions concurrently.
			callsMu.Lock()
			*calls = append(*calls, match)
			callsMu.Unlock()
			if sc.fail != "" && strings.Contains(match, sc.fail) {
				return nil, errors.New("read failed")
			}
			return rows(args)
		}}
	}
	return &testkit.DB{Routes: []testkit.Route{
		route(`"Image"."type"`, func([]any) (*testkit.Rows, error) {
			r := testkit.NewRows([]string{"id", "userId", "postId", "type", "username"})
			if sc.target != nil {
				r.Data = append(r.Data, sc.target)
			}
			return r, nil
		}),
		route(`from "PlacementSpace"`, func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"entityType", "mode", "price", "freeSlots", "settings"}, sc.spaces...), nil
		}),
		route(`"KeyValue"`, func([]any) (*testkit.Rows, error) {
			r := testkit.NewRows([]string{"key", "value"})
			if sc.config != nil {
				r.Data = append(r.Data, sc.config)
			}
			return r, nil
		}),
		route(`'scores'`, func([]any) (*testkit.Rows, error) {
			r := testkit.NewRows([]string{"score"})
			if sc.score != nil {
				r.Data = append(r.Data, sc.score)
			}
			return r, nil
		}),
		route(`"CustomerSubscription"`, func([]any) (*testkit.Rows, error) {
			cols := make([]string, 23)
			for i := range cols {
				cols[i] = "c"
			}
			return testkit.NewRows(cols, sc.subs...), nil
		}),
		route(`count(*)`, func(args []any) (*testkit.Rows, error) {
			n := sc.reserved[0]
			if len(args) == 8 {
				if args[7] == "team" {
					n = sc.reserved[1]
				} else {
					n = sc.reserved[2]
				}
			}
			return testkit.NewRows([]string{"count"}, []any{n}), nil
		}),
	}}
}

type flag bool

func (f flag) Off() bool { return !bool(f) }

var sticker = Input{Surface: "sticker", TargetType: "image", TargetID: 900}

// base is an image of owner 77 in post 88 with no space rows, every default, no free slot reserved.
func base() scenario {
	return scenario{
		target:   []any{900, 77, 88, "image", "owner77"},
		score:    []any{nil},
		reserved: []int64{0, 0, 0},
	}
}

func serve(t *testing.T, sc scenario, tierKey string) (superjson.Object, []string, error) {
	t.Helper()
	var calls []string
	d := &Deps{Primary: sc.db(&calls), Replica: sc.db(&calls), ReadCache: flag(false), TierKey: tierKey}
	v, err := Serve(context.Background(), d, sticker)
	return v, calls, err
}

func body(t *testing.T, v superjson.Object) string {
	t.Helper()
	b, err := superjson.Plain(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

const defaults = `{"ownerId":77,"mediaType":"image","ownerUsername":"owner77","mode":"review","setPrice":100,"price":100,"cap":100,"ownerShare":1,"declineFee":30,"declineFeeRate":0.3,"hostDeclineFeePercent":null,"setFreeSlots":1,"freeSlots":1,"freeSlotCap":1,"freeSlotsRemaining":1,"settings":{}}`

// Every shape the route does not answer is handed back under its own name, before any read where the
// input alone decides it.
func TestServeHandBacks(t *testing.T) {
	var calls []string
	for name, c := range map[string]struct {
		in     Input
		flag   Switch
		reason string
	}{
		"remix gallery":     {Input{"remixGallery", "image", 1}, flag(false), "placement-space-surface"},
		"storyline":         {Input{"storyline", "image", 1}, flag(false), "placement-space-surface"},
		"gallery promotion": {Input{"galleryPromotion", "model", 1}, flag(false), "placement-space-surface"},
		"a model":           {Input{"sticker", "model", 1}, flag(false), "placement-space-target"},
		"read cache unread": {sticker, nil, "placement-space-read-cache"},
		"read cache on":     {sticker, flag(true), "placement-space-read-cache"},
	} {
		d := &Deps{Primary: base().db(&calls), Replica: base().db(&calls), ReadCache: c.flag}
		if _, err := Serve(context.Background(), d, c.in); fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, want %s", name, err, c.reason)
		}
	}
	if len(calls) != 0 {
		t.Errorf("statements sent before the hand-back: %v", calls)
	}
	// Positive control: the same deps with the flag off serve the defaults.
	v, _, err := serve(t, base(), "tier")
	if err != nil {
		t.Fatal(err)
	}
	if got := body(t, v); got != defaults {
		t.Errorf("defaults:\n got %s\nwant %s", got, defaults)
	}
}

func TestServeNoImage(t *testing.T) {
	sc := base()
	sc.target = nil
	if _, calls, err := serve(t, sc, "tier"); fallback.Reason(err) != "placement-space-no-image" || len(calls) != 1 {
		t.Errorf("no image row: %v after %v, want placement-space-no-image after the target read alone", err, calls)
	}
	sc.target = []any{900, nil, nil, "image", nil}
	if _, _, err := serve(t, sc, "tier"); fallback.Reason(err) != "placement-space-no-image" {
		t.Errorf("no owner: %v", err)
	}
}

// A failed read is an error (a 5xx the serve path hands back), never an answer.
func TestServeReadFailures(t *testing.T) {
	for _, stmt := range []string{`"Image"."type"`, `from "PlacementSpace"`, `"KeyValue"`, `'scores'`, `"CustomerSubscription"`, `count(*)`} {
		sc := base()
		sc.fail = stmt
		if _, _, err := serve(t, sc, "tier"); err == nil || fallback.Reason(err) != "" {
			t.Errorf("%s failing: %v, want a plain error", stmt, err)
		}
	}
}

func space(entity, mode string, price, slots any, settings any) []any {
	return []any{entity, mode, price, slots, settings}
}

// Settings this port does not read as JSON.parse and Object.assign do are handed back, at any depth and
// on any level; a JSON null or SQL NULL is the empty object.
func TestServeSettingsShapes(t *testing.T) {
	for _, c := range []struct {
		settings any
		reason   string
	}{
		{nil, ""},
		{"null", ""},
		{`{}`, ""},
		{`"text"`, "placement-space-settings"},
		{`[1]`, "placement-space-settings"},
		{`3`, "placement-space-settings"},
		{`true`, "placement-space-settings"},
		{`{"__proto__":{"a":1}}`, "placement-space-settings"},
		{`{"a":{"__proto__":1}}`, "placement-space-settings"},
		{`{"0":1}`, "placement-space-settings"},
		{`{"a":[{"12":1}]}`, "placement-space-settings"},
		{`{"a":1e400}`, "placement-space-settings"},
		{`{"a":-0}`, "placement-space-settings"},
		{`{"a":-0.0}`, "placement-space-settings"},
		{"{\"a\":\"x y\"}", "placement-space-value"},
		{"{\"a \":1}", "placement-space-value"},
		{`{"01":1,"4294967295":2,"-1":3,"1a":4}`, ""},
	} {
		for _, level := range []string{"image", "post", "user"} {
			sc := base()
			sc.spaces = [][]any{space(level, "review", nil, nil, c.settings)}
			_, _, err := serve(t, sc, "tier")
			if fallback.Reason(err) != c.reason || (c.reason == "" && err != nil) {
				t.Errorf("%s settings %v: %v, want %q", level, c.settings, err, c.reason)
			}
		}
	}
}

// Settings merge account < post < image, each key keeping the place it first took, each object's keys
// in the column's text order (Postgres's jsonb order, which JSON.parse keeps); numbers are written as
// JS writes the double JSON.parse reads.
func TestServeSettingsMerge(t *testing.T) {
	sc := base()
	sc.spaces = [][]any{
		space("image", "auto", 300, nil, `{"b":1.50,"zz":{"q":1,"a":[1e2,0.1,true,null,"s"]}}`),
		space("post", "off", nil, 2, `{"b":2,"c":3}`),
		space("user", "review", 50, 9, `{"c":"user","a":0,"mediaTypes":["video","image"]}`),
	}
	v, _, err := serve(t, sc, "tier")
	if err != nil {
		t.Fatal(err)
	}
	want := `{"ownerId":77,"mediaType":"image","ownerUsername":"owner77","mode":"auto","setPrice":300,"price":100,"cap":100,"ownerShare":1,"declineFee":30,"declineFeeRate":0.3,"hostDeclineFeePercent":null,"setFreeSlots":2,"freeSlots":1,"freeSlotCap":1,"freeSlotsRemaining":1,"settings":{"c":3,"a":0,"mediaTypes":["video","image"],"b":1.5,"zz":{"q":1,"a":[100,0.1,true,null,"s"]}}}`
	if got := body(t, v); got != want {
		t.Errorf("merge:\n got %s\nwant %s", got, want)
	}
}

// The account's media types close the account level for a medium it leaves out (and only that level);
// absent, unreadable or naming neither, both are open.
func TestServeMediaClosed(t *testing.T) {
	for _, c := range []struct {
		typ, settings, mode string
		image               bool
	}{
		{"video", `{"mediaTypes":["image"]}`, "off", false},
		{"image", `{"mediaTypes":["image"]}`, "auto", false},
		{"video", `{"mediaTypes":["video"]}`, "auto", false},
		{"video", `{"mediaTypes":[]}`, "auto", false},
		{"video", `{"mediaTypes":["gif",1]}`, "auto", false},
		{"video", `{"mediaTypes":"image"}`, "auto", false},
		{"video", `{}`, "auto", false},
		// An image level above the account keeps its own mode.
		{"video", `{"mediaTypes":["image"]}`, "review", true},
		{"gif", `{"mediaTypes":["image"]}`, "auto", false},
	} {
		sc := base()
		sc.target = []any{900, 77, nil, c.typ, "owner77"}
		sc.spaces = [][]any{space("user", "auto", nil, nil, c.settings)}
		if c.image {
			sc.spaces = append(sc.spaces, space("image", "review", nil, nil, nil))
		}
		v, _, err := serve(t, sc, "tier")
		if err != nil {
			t.Fatal(err)
		}
		mode, _ := v.Get("mode")
		media, _ := v.Get("mediaType")
		wantMedia := "image"
		if c.typ == "video" {
			wantMedia = "video"
		}
		if mode != c.mode || media != wantMedia {
			t.Errorf("%s %s (image level %v): mode %v media %v, want %s %s", c.typ, c.settings, c.image, mode, media, c.mode, wantMedia)
		}
	}
}

// The owner's tier: resolved under the `tier` key; under any other key unknown, served only where every
// tier gives the same caps; a product metadata the schema might refuse is handed back.
func TestServeTiers(t *testing.T) {
	gold := [][]any{sub("active", `{}`, `{"tier":"gold"}`)}
	sc := base()
	sc.subs = gold
	sc.score = []any{30000}
	v, _, err := serve(t, sc, "tier")
	if err != nil {
		t.Fatal(err)
	}
	if c, _ := v.Get("cap"); c != 2500 {
		t.Errorf("gold at 30000: cap %v, want 2500", c)
	}
	if c, _ := v.Get("freeSlotCap"); c != 8 {
		t.Errorf("gold at 30000: freeSlotCap %v, want 8", c)
	}
	if _, _, err := serve(t, sc, ""); fallback.Reason(err) != "placement-space-tier" {
		t.Errorf("gold, no tier key: %v, want placement-space-tier", err)
	}
	if _, _, err := serve(t, sc, "membershipTier"); fallback.Reason(err) != "placement-space-tier" {
		t.Errorf("gold, another tier key: %v, want placement-space-tier", err)
	}
	// Every tier the same caps: served with no tier read.
	flat := `[{"minScore":0,"caps":{"free":70,"bronze":70,"silver":70,"gold":70}}]`
	sc.config = []any{"placement:config", `{"priceCapTiersBySurface":{"sticker":` + flat + `},"freeSlotTiers":` + strings.ReplaceAll(flat, "70", "2") + `}`}
	v, _, err = serve(t, sc, "")
	if err != nil {
		t.Fatalf("flat caps, no tier key: %v", err)
	}
	if c, _ := v.Get("cap"); c != 70 {
		t.Errorf("flat caps: cap %v, want 70", c)
	}
	sc.subs = [][]any{sub("active", `{}`, `{"tier":"gold","buzzType":"purple"}`)}
	if _, _, err := serve(t, sc, "tier"); fallback.Reason(err) != "placement-space-product-metadata" {
		t.Errorf("refused product metadata: %v", err)
	}
}

// The reserved count is read only with free slots to reserve against, net of waived rows, and never
// leaves fewer than none.
func TestServeReserved(t *testing.T) {
	sc := base()
	sc.spaces = [][]any{space("post", "review", nil, 0, nil)}
	v, calls, err := serve(t, sc, "tier")
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(calls, `count(*)`) {
		t.Errorf("no free slots, yet counted: %v", calls)
	}
	if r, _ := v.Get("freeSlotsRemaining"); r != 0 {
		t.Errorf("no free slots: remaining %v", r)
	}
	sc = base()
	sc.reserved = []int64{5, 1, 1}
	v, _, err = serve(t, sc, "tier")
	if err != nil {
		t.Fatal(err)
	}
	if r, _ := v.Get("freeSlotsRemaining"); r != 0 {
		t.Errorf("3 held against 1 slot: remaining %v, want 0", r)
	}
	sc.reserved = []int64{2, 1, 1}
	v, _, _ = serve(t, sc, "tier")
	if r, _ := v.Get("freeSlotsRemaining"); r != 1 {
		t.Errorf("every held row waived: remaining %v, want 1", r)
	}
}

// The username and the mode are written only where the writers here write them as Node does.
func TestServeStringValues(t *testing.T) {
	sc := base()
	sc.target = []any{900, 77, 88, "image", "a b"}
	if _, _, err := serve(t, sc, "tier"); fallback.Reason(err) != "placement-space-value" {
		t.Errorf("username with U+2028: %v", err)
	}
	sc = base()
	sc.spaces = [][]any{space("image", "a ", nil, nil, nil)}
	if _, _, err := serve(t, sc, "tier"); fallback.Reason(err) != "placement-space-value" {
		t.Errorf("mode with U+2029: %v", err)
	}
	sc = base()
	sc.target = []any{900, 77, 88, "image", nil}
	v, _, err := serve(t, sc, "tier")
	if err != nil {
		t.Fatal(err)
	}
	if u, ok := v.Get("ownerUsername"); !ok || u != nil {
		t.Errorf("no username: %v %v, want null", u, ok)
	}
}

func TestArrayIndex(t *testing.T) {
	for k, want := range map[string]bool{
		"0": true, "7": true, "4294967294": true, "4294967295": false, "01": false, "": false,
		"-1": false, "1a": false, "1.0": false, "99999999999": false, "a": false,
	} {
		if got := arrayIndex(k); got != want {
			t.Errorf("arrayIndex(%q) = %v, want %v", k, got, want)
		}
	}
}

func TestObjectSettingsKeepsOrder(t *testing.T) {
	o, err := objectSettings([]byte(`{"b":1,"a":{"d":2,"c":3}}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := body(t, o); got != `{"b":1,"a":{"d":2,"c":3}}` {
		t.Errorf("order: %s", got)
	}
	if _, err := objectSettings([]byte(`{"a":1} {"b":2}`)); fallback.Reason(err) != "placement-space-settings" {
		t.Errorf("trailing value: %v", err)
	}
	d := json.NewDecoder(strings.NewReader(`1e-7`))
	d.UseNumber()
	if f, err := jsValue(d); err != nil || f != 1e-7 || math.Signbit(f.(float64)) {
		t.Errorf("1e-7: %v %v", f, err)
	}
}
