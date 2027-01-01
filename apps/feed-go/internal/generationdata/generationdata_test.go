package generationdata

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

const (
	viewer = 7101
	other  = 9101
	image  = 5310001
)

func strp(s string) *string { return &s }

// ---- input -------------------------------------------------------------------------------------------

func TestParseInput(t *testing.T) {
	for in, want := range map[string]struct {
		id     int
		reason string
	}{
		`{"id":5}`:               {5, ""},
		`{"id":5,"authed":true}`: {5, ""},
		`{"id":2147483647}`:      {2147483647, ""},
		`{}`:                     {0, "input-invalid"},
		`{"id":"5"}`:             {0, "input-invalid"},
		`{"id":null}`:            {0, "input-invalid"},
		`{"id":5,"x":1}`:         {0, "input-unknown-key"},
		`{"id":0}`:               {0, ReasonID},
		`{"id":-1}`:              {0, ReasonID},
		`{"id":1.5}`:             {0, ReasonID},
		`{"id":2147483648}`:      {0, ReasonID},
		`{"id":1e400}`:           {0, "input-invalid"},
	} {
		dec := json.NewDecoder(strings.NewReader(in))
		dec.UseNumber()
		var raw map[string]any
		if err := dec.Decode(&raw); err != nil {
			t.Fatal(err)
		}
		id, err := ParseInput(raw)
		if fallback.Reason(err) != want.reason || id != want.id {
			t.Errorf("%s: %d, %v; want %d, %q", in, id, err, want.id, want.reason)
		}
	}
}

// ---- the media rule ----------------------------------------------------------------------------------

func TestMediaVisible(t *testing.T) {
	row := func(owner, level int, ingestion string, blockedFor *string) *commentv3.ImageVisibleRow {
		return &commentv3.ImageVisibleRow{UserID: owner, NsfwLevel: level, Ingestion: ingestion, BlockedFor: blockedFor}
	}
	for _, c := range []struct {
		name   string
		row    *commentv3.ImageVisibleRow
		cap    int
		reason string
	}{
		{"another's, no cap", row(other, 16, "Scanned", nil), 0, ""},
		{"another's, within the SFW cap", row(other, 2, "Scanned", nil), 3, ""},
		{"another's, PG within the SFW cap", row(other, 1, "Scanned", nil), 3, ""},
		{"another's, outside the cap", row(other, 4, "Scanned", nil), 3, ReasonMediaCapped},
		{"another's, mixed rating reaching above the cap", row(other, 2|4, "Scanned", nil), 3, ReasonMediaCapped},
		{"another's, unrated under a cap", row(other, 0, "Scanned", nil), 3, ReasonMediaCapped},
		{"own, outside the cap", row(viewer, 16, "Scanned", nil), 3, ""},
		{"a block reason, own", row(viewer, 1, "Scanned", strp("TOS")), 0, ReasonMediaBlocked},
		{"a block reason, another's", row(other, 1, "Scanned", strp("CSAM")), 0, ReasonMediaBlocked},
		{"a Blocked scan, own", row(viewer, 1, "Blocked", nil), 0, ReasonMediaBlocked},
		{"a Blocked scan, another's", row(other, 1, "Blocked", nil), 0, ReasonMediaBlocked},
	} {
		err := mediaVisible(c.row, Request{ViewerID: viewer, Cap: c.cap})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
		}
	}
}

// ---- the meta ----------------------------------------------------------------------------------------

func parsed(t *testing.T, text string) any {
	t.Helper()
	v, err := parseJS([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func plain(t *testing.T, v any) string {
	t.Helper()
	b, err := superjson.Plain(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The parse writes the shape's keys in the shape's order, each nested object's fields in its own
// order with unknown keys stripped, then the input's other keys in JS order; the final meta folds `Clip
// skip` into clipSkip (last), drops null, undefined and [] values, and puts array-index keys first.
func TestReadMetaOrderAndFolds(t *testing.T) {
	for _, c := range []struct {
		name, meta, want string
	}{
		{"shape order, passthrough after",
			`{"zeta": 1, "steps": 20, "prompt": "p", "baseModel": "SDXL"}`,
			`{"baseModel":"SDXL","prompt":"p","steps":20,"zeta":1}`},
		{"clipSkip wins, last",
			`{"clipSkip": 1, "Clip skip": 2, "prompt": "p", "z": 3}`,
			`{"prompt":"p","z":3,"clipSkip":1}`},
		{"legacy Clip skip folded",
			`{"Clip skip": 2, "prompt": "p"}`,
			`{"prompt":"p","clipSkip":2}`},
		{"empty values dropped, falsy strings undefined",
			`{"a": null, "b": [], "c": {}, "d": "", "prompt": "", "negativePrompt": 0, "sampler": false, "steps": 0}`,
			`{"steps":0,"c":{},"d":""}`},
		{"nested objects stripped in shape order",
			`{"resources": [{"hash": "h", "x": 1, "type": "lora", "weight": 0.5}], "civitaiResources": [{"modelVersionId": 3, "weight": 1, "type": "lora", "q": 1}]}`,
			`{"resources":[{"type":"lora","weight":0.5,"hash":"h"}],"civitaiResources":[{"type":"lora","weight":1,"modelVersionId":3}],"Version":"v"}`},
		{"array-index keys first, ascending",
			`{"b": 1, "10": "ten", "2": "two", "n": {"10": 1, "2": 2, "a": 3}, "prompt": "p"}`,
			`{"2":"two","10":"ten","prompt":"p","b":1,"n":{"2":2,"10":1,"a":3}}`},
		{"extra stripped; an invalid extra dropped",
			`{"extra": {"remixOfId": 4, "provenance": "s", "q": 1}}`,
			`{"extra":{"remixOfId":4,"provenance":"s"}}`},
		{"an invalid extra is undefined",
			`{"extra": {"remixOfId": "4"}, "prompt": "p"}`,
			`{"prompt":"p"}`},
		{"records copied",
			`{"hashes": {"b": "1", "a": "2"}, "effects": {"x": {"y": [1, null]}}}`,
			`{"hashes":{"b":"1","a":"2"},"effects":{"x":{"y":[1,null]}}}`},
	} {
		meta := c.meta
		if strings.Contains(c.want, `"Version"`) {
			meta = strings.TrimSuffix(meta, "}") + `, "Version": "v"}`
		}
		m, err := readMeta(&fields{meta: []byte(meta)}, false, false)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if got := plain(t, m.value); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got, c.want)
		}
	}
}

// What the parse reads with a coercion or a failure is handed back by name, as are the shapes Node
// reads more for; a meta that is not an object, NULL, or hidden is no meta.
func TestReadMetaHandBacksAndNoMeta(t *testing.T) {
	for meta, reason := range map[string]string{
		`{"steps": "20"}`:                               ReasonMetaValue,
		`{"cfgScale": null}`:                            ReasonMetaValue,
		`{"seed": true}`:                                ReasonMetaValue,
		`{"prompt": 5}`:                                 ReasonMetaValue,
		`{"prompt": true}`:                              ReasonMetaValue,
		`{"baseModel": null}`:                           ReasonMetaValue,
		`{"hashes": {"a": 1}}`:                          ReasonMetaValue,
		`{"hashes": []}`:                                ReasonMetaValue,
		`{"effects": [1]}`:                              ReasonMetaValue,
		`{"resources": [{"name": "x"}]}`:                ReasonMetaValue,
		`{"resources": [{"type": "x", "weight": "1"}]}`: ReasonMetaValue,
		`{"resources": {"type": "x"}}`:                  ReasonMetaValue,
		`{"unmatchedResources": [{"name": "x"}]}`:       ReasonMetaValue,
		`{"controlNets": ["a", 1]}`:                     ReasonMetaValue,
		`{"software": 3}`:                               ReasonMetaValue,
		`{"comfy": "{}"}`:                               ReasonComfy, // the comfy port off
		`{"comfy": null}`:                               ReasonComfy,
		`{"external": {"source": {}}}`:                  ReasonExternal,
		`{"extra": {"sourceImageIds": [1]}}`:            ReasonSourceImages,
		`{"extra": {"sourceImageIds": "x"}}`:            ReasonSourceImages,
	} {
		_, err := readMeta(&fields{meta: []byte(meta)}, false, false)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: %q (%v), want %q", meta, got, err, reason)
		}
	}
	// On site: read, and marked so (Serve decides the hand-back, Deps.OnSite).
	for _, meta := range []string{
		`{"civitaiResources": [{"modelVersionId": 1}]}`,
		`{"civitaiResources": [{"modelVersionId": 1}], "Model": "urn:air:sdxl:checkpoint:1"}`,
	} {
		if m, err := readMeta(&fields{meta: []byte(meta)}, false, false); err != nil || !m.set || !m.onSite {
			t.Errorf("%s: %+v, %v; want an on-site meta", meta, m, err)
		}
	}
	// Not on site: a Version key, or a Model that is not an AIR.
	for _, meta := range []string{
		`{"civitaiResources": [{"modelVersionId": 1}], "Version": "v1"}`,
		`{"civitaiResources": [{"modelVersionId": 1}], "Model": "sdxl"}`,
	} {
		if m, err := readMeta(&fields{meta: []byte(meta)}, false, false); err != nil || m.onSite {
			t.Errorf("%s: %+v, %v; want served, not on site", meta, m, err)
		}
	}
	for _, f := range []*fields{
		{meta: nil},
		{meta: []byte(`[1, 2]`)},
		{meta: []byte(`"text"`)},
		{meta: []byte(`null`)},
		{meta: []byte(`{"prompt": "p", "steps": "coerced"}`), hideMeta: true},
	} {
		m, err := readMeta(f, false, false)
		if err != nil || m.set {
			t.Errorf("%s (hidden %v): %+v, %v; want no meta", f.meta, f.hideMeta, m, err)
		}
	}
	// Hidden, the source, comfy and external checks still hand back (Node reads the raw meta for them),
	// comfy only with the comfy port off.
	if _, err := readMeta(&fields{meta: []byte(`{"comfy": "{}"}`), hideMeta: true}, false, false); fallback.Reason(err) != ReasonComfy {
		t.Errorf("hidden comfy, port off: %v", err)
	}
	if m, err := readMeta(&fields{meta: []byte(`{"comfy": null}`), hideMeta: true}, true, false); err != nil || m.set {
		t.Errorf("hidden comfy, port on: %+v, %v; want no meta (withheld whatever it holds)", m, err)
	}
}

// Songs record no civitaiResources, so txt2music plus an audio base model (or, in older meta, its
// ecosystem key) marks them on site (PR #11929).
func TestReadMetaOnSiteSong(t *testing.T) {
	onSite := make([]string, 0, 10)
	for _, ecosystem := range []string{"Ace", "MiniMaxMusic3", "YuE2", "Sonilo", "SeedAudio"} {
		onSite = append(onSite, `{"seed": 1, "prompt": "a song", "workflow": "txt2music", "ecosystem": "`+ecosystem+`"}`)
	}
	for _, baseModel := range []string{"ACE Audio", "MiniMax Music 3", "YuE2", "Sonilo", "Seed Audio"} {
		onSite = append(onSite, `{"seed": 1, "prompt": "a song", "workflow": "txt2music", "baseModel": "`+baseModel+`"}`)
	}
	for _, meta := range onSite {
		if m, err := readMeta(&fields{meta: []byte(meta)}, false, false); err != nil || !m.onSite {
			t.Errorf("%s: %+v, %v; want on site", meta, m, err)
		}
	}
	for _, meta := range []string{
		`{"prompt": "a cat", "steps": 20}`,
		`{"prompt": "a song", "workflow": "txt2img", "ecosystem": "SeedAudio"}`,
		`{"prompt": "a song", "workflow": "txt2music", "ecosystem": "SDXL"}`,
		`{"prompt": "a song", "workflow": "txt2music", "baseModel": "SDXL 1.0"}`,
		`{"prompt": "a song", "workflow": "txt2img", "baseModel": "Seed Audio"}`,
		`{"prompt": "a song", "workflow": "txt2music"}`,
		`{"prompt": "a song", "workflow": "txt2music", "ecosystem": "SeedAudio", "Version": "v1"}`,
		`{"prompt": "a song", "workflow": "txt2music", "ecosystem": "SeedAudio", "Model": "sdxl"}`,
	} {
		if m, err := readMeta(&fields{meta: []byte(meta)}, false, false); err != nil || m.onSite {
			t.Errorf("%s: %+v, %v; want served, not on site", meta, m, err)
		}
	}
}

// Upscaled and interpolated videos with no civitaiResources posted as "External Generator".
func TestReadMetaOnSiteSourceWorkflow(t *testing.T) {
	for _, workflow := range []string{
		"vid2vid:upscale", "vid2vid:interpolate", "vid2vid:preprocess",
		"img2img:preprocess", "img2img:remove-background",
	} {
		meta := `{"seed": 1, "workflow": "` + workflow + `"}`
		if m, err := readMeta(&fields{meta: []byte(meta)}, false, false); err != nil || !m.onSite {
			t.Errorf("%s: %+v, %v; want on site", meta, m, err)
		}
	}
	for _, meta := range []string{
		`{"seed": 1, "workflow": "vid2vid:upscale", "Version": "v1"}`,
		`{"seed": 1, "workflow": "vid2vid:upscale", "Model": "sdxl_base"}`,
		`{"seed": 1, "workflow": "txt2vid"}`,
	} {
		if m, err := readMeta(&fields{meta: []byte(meta)}, false, false); err != nil || m.onSite {
			t.Errorf("%s: %+v, %v; want served, not on site", meta, m, err)
		}
	}
}

// ---- ComfyUI meta (FEED_GO_GENERATION_DATA_COMFY) ----------------------------------------------------

// With the comfy port on, `comfy` is read as imageMetaOutput's preprocess and comfyMetaSchema read it:
// a string has its first `"workflow": undefined` and first `[NaN]` replaced, then is parsed; the object
// keeps prompt and workflow only (in shape order), the prompt's keys and every node's in JS order, the
// workflow's nodes first then its other keys, array-index keys first. Values the schema refuses, and a
// string JSON.parse rejects, hand back.
func TestReadMetaComfy(t *testing.T) {
	for _, c := range []struct{ name, meta, want string }{
		{"a string, keys reordered and stripped",
			`{"comfy": "{\"x\": 1, \"workflow\": {\"links\": [], \"7\": \"seven\", \"nodes\": [{\"b\": 1, \"2\": 2}]}, \"prompt\": {\"10\": {\"a\": 1}, \"3\": {}}}", "steps": 4}`,
			`{"steps":4,"comfy":{"prompt":{"3":{},"10":{"a":1}},"workflow":{"7":"seven","nodes":[{"2":2,"b":1}],"links":[]}}}`},
		{"workflow undefined and [NaN], first occurrence only",
			`{"comfy": "{\"prompt\": {\"1\": {\"v\": [NaN]}}, \"workflow\": undefined}"}`,
			`{"comfy":{"prompt":{"1":{"v":[]}},"workflow":{}}}`},
		{"an object, no preprocess", `{"comfy": {"prompt": {"a": 1}}}`, `{"comfy":{"prompt":{"a":1}}}`},
		{"an empty object", `{"comfy": "{}"}`, `{"comfy":{}}`},
		{"no prompt or workflow", `{"comfy": {"other": 1}}`, `{"comfy":{}}`},
	} {
		m, err := readMeta(&fields{meta: []byte(c.meta)}, true, false)
		if err != nil || !m.set {
			t.Errorf("%s: %+v, %v", c.name, m, err)
			continue
		}
		if got := plain(t, m.value); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got, c.want)
		}
	}
	for name, meta := range map[string]string{
		"null":                        `{"comfy": null}`,
		"a number":                    `{"comfy": 3}`,
		"a list":                      `{"comfy": [1]}`,
		"a string parsing to a list":  `{"comfy": "[1]"}`,
		"not JSON":                    `{"comfy": "not json"}`,
		"a second [NaN]":              `{"comfy": "{\"prompt\": {\"a\": [NaN], \"b\": [NaN]}}"}`,
		"a second workflow undefined": `{"comfy": "{\"workflow\": undefined, \"x\": {\"workflow\": undefined}}"}`,
		"prompt not an object":        `{"comfy": {"prompt": "p"}}`,
		"workflow not an object":      `{"comfy": {"workflow": []}}`,
		"nodes not a list":            `{"comfy": {"workflow": {"nodes": {}}}}`,
		"a node not an object":        `{"comfy": {"workflow": {"nodes": [1]}}}`,
	} {
		_, err := readMeta(&fields{meta: []byte(meta)}, true, false)
		if got := fallback.Reason(err); got != ReasonComfy {
			t.Errorf("%s: %q (%v), want %q", name, got, err, ReasonComfy)
		}
	}
	// Off, any comfy key hands back before the parse, as before the port.
	if _, err := readMeta(&fields{meta: []byte(`{"comfy": {"prompt": {}}}`)}, false, false); fallback.Reason(err) != ReasonComfy {
		t.Errorf("port off: %v, want %q", err, ReasonComfy)
	}
}

// The process of ComfyUI meta: an engine's process or type first; else 'comfy', with ' + ControlNet'
// for a non-empty controlNets list only (not a controlnet-named key), whatever generationProcess says.
func TestProcessOfComfy(t *testing.T) {
	gp := "txt2imgHiRes"
	for _, c := range []struct {
		meta string
		want any
	}{
		{`{"comfy": {}}`, "comfy"},
		{`{"comfy": {}, "controlNets": ["canny"]}`, "comfy + ControlNet"},
		{`{"comfy": {}, "ControlNet 0": "x"}`, "comfy"},
		{`{"comfy": {}, "engine": "e", "type": "txt2img"}`, "txt2img"},
		{`{"comfy": {}, "engine": "e", "process": ""}`, "comfy"},
		{`{"comfy": {}, "ключ": "non-ASCII key"}`, "comfy"},
	} {
		v := parsed(t, c.meta)
		got, err := processOf(v.(superjson.Object), true, &gp)
		if err != nil || got != c.want {
			t.Errorf("%s: %v, %v; want %v", c.meta, got, err, c.want)
		}
	}
}

func TestProcessOf(t *testing.T) {
	hires, txt := "txt2imgHiRes", "txt2img"
	empty := ""
	for _, c := range []struct {
		name string
		meta string
		gp   *string
		want any
	}{
		{"engine and process", `{"engine": "e", "process": "img2img", "type": "t"}`, &txt, "img2img"},
		{"engine and type", `{"engine": "e", "type": "t"}`, &txt, "t"},
		{"engine, nothing else: the column", `{"engine": "e"}`, &txt, "txt2img"},
		{"no engine: the column, renamed", `{"process": "p"}`, &hires, "txt2img + Hi-Res"},
		{"ControlNet", `{"controlNet strength": 1}`, &txt, "txt2img + ControlNet"},
		{"ControlNet, case-insensitive", `{"CONTROLNET": 1}`, &hires, "txt2img + Hi-Res + ControlNet"},
		{"null column", `{"controlnet": 1}`, nil, nil},
		{"empty column, no suffix", `{"controlnet": 1}`, &empty, ""},
	} {
		v, _ := parseJS([]byte(c.meta))
		got, err := processOf(v.(superjson.Object), false, c.gp)
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %#v, %v; want %#v", c.name, got, err, c.want)
		}
	}
	v, _ := parseJS([]byte(`{"ControlNét": 1}`))
	if _, err := processOf(v.(superjson.Object), false, &txt); fallback.Reason(err) != ReasonMetaValue {
		t.Errorf("a non-ASCII key: %v, want %s", err, ReasonMetaValue)
	}
}

func TestCheckValue(t *testing.T) {
	for _, v := range []any{"a\u2028b", "a\uFFFDb", int64(1) << 54, uint64(1) << 54,
		superjson.Object{{Key: "__proto__", Val: 1}}, []any{"\u2029"}, map[string]any{}} {
		if fallback.Reason(checkValue(v)) != ReasonValue {
			t.Errorf("%#v: %v, want %s", v, checkValue(v), ReasonValue)
		}
	}
	negZero := superjson.Object{{Key: "x", Val: negativeZero()}}
	if fallback.Reason(checkValue(negZero)) != ReasonValue {
		t.Errorf("-0 passes")
	}
	if err := checkValue(superjson.Object{{Key: "a", Val: []any{1.5, "s", nil, true, int64(3), superjson.Undefined{}}}}); err != nil {
		t.Errorf("plain values: %v", err)
	}
}

func negativeZero() float64 {
	z := 0.0
	return -z
}

func TestFacesSQL(t *testing.T) {
	want := `select "Model"."id", "Model"."name", "Model"."type", "Model"."nsfw", "Model"."nsfwLevel", "Model"."sfwName", "Model"."sfwCoverImageId", "Model"."meta" from "Model" where "Model"."id" in ($1, $2, $3) and ("Model"."sfwName" is not null or "Model"."nsfw" = $4)`
	if got := FacesSQL(3); got != want {
		t.Errorf("FacesSQL(3):\n got %s\nwant %s", got, want)
	}
	if got := FacesSQL(1); !strings.Contains(got, `in ($1) and (`) || !strings.HasSuffix(got, `= $2)`) {
		t.Errorf("FacesSQL(1) = %s", got)
	}
}

// ---- Serve -------------------------------------------------------------------------------------------

type prefs struct {
	ids []int
	ok  bool
	err error
	n   int
}

func (p *prefs) BlockedByUserIDs(context.Context, int) ([]int, bool, error) {
	p.n++
	return p.ids, p.ok, p.err
}

type env struct {
	visible  []any // nil: no row
	fields   []any // nil: no row
	faces    [][]any
	entry    jspack.Obj
	prefs    *prefs
	req      Request
	stmtErr  error
	observed []string
	db       *testkit.DB
	rdb      *testkit.Redis
}

var visibleCols = []string{"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"}

func newEnv() *env {
	return &env{
		visible: []any{int32(image), int32(other), int32(1), int32(5319000), "Scanned", nil, nil},
		fields:  []any{false, "txt2img", `{"prompt": "a cat", "steps": 20}`, "image", `[]`, `[]`},
		entry: jspack.O("imageId", float64(image), "resources", []any{
			jspack.O("imageId", float64(image), "modelVersionId", 61001.0, "strength", 80.0, "detected", false,
				"modelId", 51001.0, "modelName", "Glow", "modelType", "LORA", "versionName", "v1",
				"baseModel", "SDXL 1.0", "poi", false, "minor", false),
		}, "cachedAt", 1.0),
		prefs: &prefs{ok: true},
		req: Request{ImageID: image, ViewerID: viewer,
			ShowSfwFace: func() (bool, error) { return true, nil }},
	}
}

func (e *env) deps() *Deps {
	e.rdb = testkit.NewRedis()
	if e.entry != nil {
		e.rdb.SetString(ResourcesKey+":5310001", jspack.Pack(e.entry))
	}
	e.db = &testkit.DB{Routes: []testkit.Route{
		{Match: `SELECT i.id, i."userId"`, Rows: func([]any) (*testkit.Rows, error) {
			if e.visible == nil {
				return testkit.NewRows(visibleCols), nil
			}
			return testkit.NewRows(visibleCols, e.visible), nil
		}},
		{Match: `"Image"."hideMeta"`, Rows: func([]any) (*testkit.Rows, error) {
			if e.stmtErr != nil {
				return nil, e.stmtErr
			}
			r := testkit.NewRows([]string{"hideMeta", "generationProcess", "meta", "type", "tools", "techniques"})
			if e.fields != nil {
				r.Data = append(r.Data, e.fields)
			}
			return r, nil
		}},
		{Match: `from "Model"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"id", "name", "type", "nsfw", "nsfwLevel", "sfwName", "sfwCoverImageId", "meta"}, e.faces...), nil
		}},
	}}
	return &Deps{Cache: &hydrate.PackedReader{Redis: e.rdb}, Replica: e.db, Prefs: e.prefs,
		Observe: func(o string) { e.observed = append(e.observed, o) }}
}

func (e *env) serve(t *testing.T) (superjson.Object, error) {
	t.Helper()
	return Serve(context.Background(), e.deps(), e.req)
}

func (e *env) sent(match string) int {
	n := 0
	for _, s := range e.db.Calls {
		if strings.Contains(s, match) {
			n++
		}
	}
	return n
}

func TestServeAnswer(t *testing.T) {
	e := newEnv()
	e.fields = []any{false, "txt2img", `{"prompt": "a cat", "steps": 20}`, "image",
		`[{"notes": "n", "tool": {"id": 3, "name": "PS", "icon": null, "domain": null, "priority": 1}}]`,
		`[{"notes": null, "technique": {"id": 4, "name": "Inpaint"}}]`}
	e.faces = [][]any{{int32(51001), "Glow", "LORA", false, int32(1), "Glow .com", nil, nil}}
	v, err := e.serve(t)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"type":"image","onSite":false,"process":"txt2img","meta":{"prompt":"a cat","steps":20},"resources":[{"imageId":5310001,"modelVersionId":61001,"strength":0.8,"modelId":51001,"modelName":"Glow .com","modelType":"LORA","versionId":61001,"versionName":"v1","baseModel":"SDXL 1.0"}],"tools":[{"id":3,"name":"PS","icon":null,"domain":null,"priority":1,"notes":"n"}],"techniques":[{"id":4,"name":"Inpaint","notes":null}],"canRemix":true,"remixOfIds":[]}`
	if got := plain(t, v); got != want {
		t.Errorf("answer:\n got %s\nwant %s", got, want)
	}
	if !reflect.DeepEqual(e.observed, []string{CacheHit}) || e.prefs.n != 1 {
		t.Errorf("observed %v, prefs reads %d; want [hit] and 1", e.observed, e.prefs.n)
	}
}

// The model faces: a .com face renames, an empty one and a removed one keep the stored name;
// the red site for a viewer not shown the SFW face reads none; an unreadable level hands back.
func TestServeFaces(t *testing.T) {
	e := newEnv()
	e.faces = [][]any{{int32(51001), "Glow", "LORA", false, int32(1), "", nil, nil}}
	v, err := e.serve(t)
	if err != nil || !strings.Contains(plain(t, v), `"modelName":"Glow"`) {
		t.Errorf("empty .com name: %v, %v; want the stored name", err, v)
	}

	e = newEnv()
	e.faces = [][]any{{int32(51001), "Glow", "LORA", true, int32(4), "Soft Glow", nil, `{"comFaceRemoved": true}`}}
	if v, err := e.serve(t); err != nil || !strings.Contains(plain(t, v), `"modelName":"Glow"`) {
		t.Errorf("a removed face: %v, %v; want the stored name", err, v)
	}

	e = newEnv()
	e.faces = [][]any{{int32(51001), "Glow", "LORA", true, int32(1 | 4), "Soft Glow", int32(9), `{"comFaceRemoved": false}`}}
	if v, err := e.serve(t); err != nil || !strings.Contains(plain(t, v), `"modelName":"Soft Glow"`) {
		t.Errorf("a complete mature face: %v, %v", err, v)
	}

	e = newEnv()
	e.req.Red = true
	e.req.ShowSfwFace = func() (bool, error) { return false, nil }
	if _, err := e.serve(t); err != nil || e.sent(`from "Model"`) != 0 {
		t.Errorf("red, mature: %v, %d faces reads; want served and none", err, e.sent(`from "Model"`))
	}

	e = newEnv()
	e.req.ShowSfwFace = func() (bool, error) { return false, fallback.New("level") }
	if _, err := e.serve(t); fallback.Reason(err) != "level" || e.sent(`from "Model"`) != 0 {
		t.Errorf("an unreadable level: %v", err)
	}

	// No resources (a notFound marker): neither the level nor the faces are read.
	e = newEnv()
	e.entry = jspack.O("imageId", float64(image), "notFound", true, "cachedAt", 1.0)
	e.req.ShowSfwFace = func() (bool, error) { t.Error("the level was asked for"); return false, nil }
	v, err = e.serve(t)
	if err != nil || e.sent(`from "Model"`) != 0 || !strings.Contains(plain(t, v), `"resources":[]`) {
		t.Errorf("not found: %v, %v", err, v)
	}
	if !reflect.DeepEqual(e.observed, []string{CacheNotFound}) {
		t.Errorf("observed %v, want [not_found]", e.observed)
	}
}

func TestServeHandBacks(t *testing.T) {
	for _, c := range []struct {
		name   string
		mutate func(*env)
		reason string
		fields int // fields statements sent
	}{
		{"not visible", func(e *env) { e.visible = nil }, ReasonImageNotVisible, 0},
		{"owner blocked", func(e *env) { e.prefs.ids = []int{other} }, ReasonOwnerBlocked, 0},
		{"prefs not cached", func(e *env) { e.prefs.ok = false }, ReasonPrefsMiss, 0},
		{"prefs unread", func(e *env) { e.prefs.err = errors.New("down") }, ReasonPrefsUnread, 0},
		{"a block marker", func(e *env) { e.visible[5] = "TOS" }, ReasonMediaBlocked, 0},
		{"outside the cap", func(e *env) { e.visible[2] = int32(8); e.req.Cap = 3 }, ReasonMediaCapped, 0},
		{"a cache miss", func(e *env) { e.entry = nil }, ReasonResourcesMiss, 0},
		{"an entry under another id", func(e *env) { e.entry = jspack.O("imageId", 1.0, "notFound", true) }, ReasonCacheID, 0},
		{"resources not a list", func(e *env) { e.entry = jspack.O("imageId", float64(image), "resources", "x") }, ReasonCacheValue, 0},
		{"a string strength", func(e *env) {
			e.entry = jspack.O("imageId", float64(image), "resources", []any{jspack.O("imageId", float64(image), "modelVersionId", 1.0,
				"strength", "80", "modelId", 2.0, "modelName", "m", "modelType", "LORA", "versionName", "v", "baseModel", nil)})
		}, ReasonCacheValue, 0},
		{"no baseModel", func(e *env) {
			e.entry = jspack.O("imageId", float64(image), "resources", []any{jspack.O("imageId", float64(image), "modelVersionId", 1.0,
				"strength", nil, "modelId", 2.0, "modelName", "m", "modelType", "LORA", "versionName", "v")})
		}, ReasonCacheValue, 0},
		{"a fractional modelId", func(e *env) {
			e.entry = jspack.O("imageId", float64(image), "resources", []any{jspack.O("imageId", float64(image), "modelVersionId", 1.0,
				"strength", nil, "modelId", 2.5, "modelName", "m", "modelType", "LORA", "versionName", "v", "baseModel", "b")})
		}, ReasonCacheValue, 0},
		{"the image gone", func(e *env) { e.fields = nil }, ReasonImageGone, 1},
		{"a song", func(e *env) { e.fields[3] = "audio" }, ReasonAudio, 1},
		{"comfy", func(e *env) { e.fields[2] = `{"comfy": "{}"}` }, ReasonComfy, 1},
		{"on site", func(e *env) { e.fields[2] = `{"civitaiResources": [{"modelVersionId": 1}]}` }, ReasonOnSite, 1},
	} {
		e := newEnv()
		c.mutate(e)
		_, err := e.serve(t)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		if n := e.sent(`"Image"."hideMeta"`); n != c.fields {
			t.Errorf("%s: %d fields statements, want %d", c.name, n, c.fields)
		}
		if n := e.sent(`from "Model"`); n != 0 {
			t.Errorf("%s: %d faces reads, want none", c.name, n)
		}
	}
	// The viewer's own image: the blocked-by list is not needed, missing or not.
	e := newEnv()
	e.visible[1] = int32(viewer)
	e.prefs.ok = false
	if _, err := e.serve(t); err != nil {
		t.Errorf("own image, prefs not cached: %v", err)
	}
	// A failed statement is an error, not a hand-back.
	e = newEnv()
	e.stmtErr = errors.New("replica down")
	if _, err := e.serve(t); err == nil || fallback.Reason(err) != "" {
		t.Errorf("a failed statement: %v, want an error", err)
	}
}

// A KeyUser (an API key that is not a full-scope personal key) is read with neither the owner's nor the
// moderator's view, as getImageGenerationData reads ownerOrModeratorViewer(ctx) undefined:
//   - the visibility statement with no viewer (its signed-out shape, every userId argument nil), never
//     the owner's;
//   - no owner block check: the blocked-by list is never read, so a missing, failing or blocking list
//     changes nothing;
//   - the media rule without the owner's exemption: the key's own image outside the cap is handed back
//     (Node withholds its media references), where the owner's session is answered.
//
// The same requests without KeyUser keep the session's behaviour (the controls).
func TestServeKeyUser(t *testing.T) {
	visibility := func(e *env) (owner, signedOut int) {
		return e.sent(`(i."acceptableMinor" = FALSE OR i."userId" = `), e.sent(`(i."acceptableMinor" = FALSE)`)
	}
	// Answered as a stranger's image is, from the statement with no viewer; the list never read.
	e := newEnv()
	e.req.KeyUser = true
	e.prefs.ok = false
	if _, err := e.serve(t); err != nil {
		t.Fatalf("a key user: %v, want served", err)
	}
	if owner, signedOut := visibility(e); owner != 0 || signedOut != 1 || e.prefs.n != 0 {
		t.Errorf("a key user: owner statements %d, no-viewer statements %d, prefs reads %d; want 0, 1, 0", owner, signedOut, e.prefs.n)
	}
	// Control: a session on the same image reads the owner's statement and the list.
	e = newEnv()
	if _, err := e.serve(t); err != nil {
		t.Fatal(err)
	}
	if owner, signedOut := visibility(e); owner != 1 || signedOut != 0 || e.prefs.n != 1 {
		t.Errorf("a session: owner statements %d, no-viewer statements %d, prefs reads %d; want 1, 0, 1", owner, signedOut, e.prefs.n)
	}

	// A list that blocks the viewer, or fails: no block check for a key user.
	for name, mutate := range map[string]func(*env){
		"owner blocked": func(e *env) { e.prefs.ids = []int{other} },
		"prefs unread":  func(e *env) { e.prefs.err = errors.New("down") },
	} {
		e := newEnv()
		mutate(e)
		e.req.KeyUser = true
		if _, err := e.serve(t); err != nil {
			t.Errorf("a key user, %s: %v, want served", name, err)
		}
		e = newEnv()
		mutate(e)
		if _, err := e.serve(t); err == nil {
			t.Errorf("a session, %s: served, want the hand-back (the control)", name)
		}
	}

	// The key's own image outside the cap: no owner exemption.
	own := func(keyUser bool) error {
		e := newEnv()
		e.visible[1], e.visible[2] = int32(viewer), int32(8)
		e.req.Cap, e.req.KeyUser = 3, keyUser
		_, err := e.serve(t)
		return err
	}
	if err := own(true); fallback.Reason(err) != ReasonMediaCapped {
		t.Errorf("a key user's own image outside the cap: %v, want %s", err, ReasonMediaCapped)
	}
	if err := own(false); err != nil {
		t.Errorf("a session's own image outside the cap: %v, want served (the control)", err)
	}
	// Within the cap, the key's own image is answered.
	e = newEnv()
	e.visible[1], e.visible[2] = int32(viewer), int32(2)
	e.req.Cap, e.req.KeyUser = 3, true
	if _, err := e.serve(t); err != nil {
		t.Errorf("a key user's own image within the cap: %v, want served", err)
	}
}

// The statement with no viewer binds nothing of the viewer: every argument Node binds as `userId` is nil
// (the generation-data golden holds its text and arguments to Node's).
func TestImageVisibleSignedOutArgs(t *testing.T) {
	e := newEnv()
	e.req.KeyUser = true
	e.req.ViewerID = 424242
	var got []any
	e.db = nil
	d := e.deps()
	d.Replica = &testkit.DB{Routes: []testkit.Route{{Match: `SELECT i.id, i."userId"`, Rows: func(args []any) (*testkit.Rows, error) {
		got = args
		return testkit.NewRows(visibleCols), nil
	}}}}
	if _, err := Serve(context.Background(), d, e.req); fallback.Reason(err) != ReasonImageNotVisible {
		t.Fatalf("%v, want not visible", err)
	}
	if len(got) != 22 || got[0] != image {
		t.Fatalf("args %v, want 22 with the image first", got)
	}
	for i, a := range got {
		if a == 424242 {
			t.Errorf("argument $%d is the viewer's id", i+1)
		}
	}
}

// ---- an image-resources miss looked up (Deps.Resources) ---------------------------------------------

// lookup is a ResourcesLookup answering from literal records, recording each call.
type lookup struct {
	records []superjson.Object
	ok      bool
	err     error
	calls   []bool // each call's writable
}

func (l *lookup) Records(_ context.Context, id int, writable bool) ([]superjson.Object, bool, error) {
	if id != image {
		return nil, false, errors.New("another image")
	}
	l.calls = append(l.calls, writable)
	return l.records, l.ok, l.err
}

func record(mv int64, strength any, modelID int64, name, typ string) superjson.Object {
	return superjson.Object{{Key: "imageId", Val: int64(image)}, {Key: "modelVersionId", Val: mv},
		{Key: "strength", Val: strength}, {Key: "detected", Val: false}, {Key: "modelId", Val: modelID},
		{Key: "modelName", Val: name}, {Key: "modelType", Val: typ}, {Key: "versionName", Val: "v1"},
		{Key: "baseModel", Val: "Pony"}, {Key: "poi", Val: false}, {Key: "minor", Val: false}}
}

// With a lookup, a miss (no key: writable) is answered from its records once nothing else hands the
// call back, after the generation fields, and counted as a lookup; no records is no resources.
func TestServeMissLookedUp(t *testing.T) {
	e := newEnv()
	e.entry = nil
	e.faces = [][]any{{int32(51002), "Base", "Checkpoint", false, int32(1), "Base .com", nil, nil}}
	l := &lookup{ok: true, records: []superjson.Object{
		record(61001, int64(45), 51001, "Glow", "LORA"),
		record(61002, nil, 51002, "Base", "Checkpoint"),
	}}
	d := e.deps()
	d.Resources = l
	v, err := Serve(context.Background(), d, e.req)
	if err != nil {
		t.Fatal(err)
	}
	want := `"resources":[{"imageId":5310001,"modelVersionId":61001,"strength":0.45,"modelId":51001,"modelName":"Glow","modelType":"LORA","versionId":61001,"versionName":"v1","baseModel":"Pony"},{"imageId":5310001,"modelVersionId":61002,"modelId":51002,"modelName":"Base .com","modelType":"Checkpoint","versionId":61002,"versionName":"v1","baseModel":"Pony"}]`
	if got := plain(t, v); !strings.Contains(got, want) {
		t.Errorf("answer:\n got %s\nwant it to hold %s", got, want)
	}
	if !reflect.DeepEqual(l.calls, []bool{true}) || !reflect.DeepEqual(e.observed, []string{CacheLookup}) {
		t.Errorf("lookups %v, observed %v; want one writable lookup and [lookup]", l.calls, e.observed)
	}

	e = newEnv()
	e.entry = nil
	l = &lookup{ok: true}
	d = e.deps()
	d.Resources = l
	v, err = Serve(context.Background(), d, e.req)
	if err != nil || e.sent(`from "Model"`) != 0 || !strings.Contains(plain(t, v), `"resources":[]`) {
		t.Errorf("no records: %v, %v; want no resources and no faces read", err, v)
	}
	// A hit is never looked up.
	e = newEnv()
	l = &lookup{ok: true}
	d = e.deps()
	d.Resources = l
	e.faces = [][]any{}
	if _, err := Serve(context.Background(), d, e.req); err != nil || len(l.calls) != 0 || !reflect.DeepEqual(e.observed, []string{CacheHit}) {
		t.Errorf("a hit: %v, lookups %v, observed %v; want none and [hit]", err, l.calls, e.observed)
	}
}

// A miss the lookup refuses is ReasonResourcesMiss, a failed lookup ReasonResourcesLookupFailed, both
// counted as a miss; a record it cannot read is ReasonCacheValue. A debounce marker is a miss Node
// would not write back: the lookup is asked with writable false. A call handed back before the lookup
// (a song, comfy, on-site, the image gone) never looks it up and counts nothing.
func TestServeMissLookupHandBacks(t *testing.T) {
	for _, c := range []struct {
		name     string
		l        *lookup
		mutate   func(*env)
		reason   string
		calls    []bool
		observed []string
	}{
		{"refused", &lookup{}, nil, ReasonResourcesMiss, []bool{true}, []string{CacheMiss}},
		{"failed", &lookup{ok: true, err: errors.New("replica down")}, nil, ReasonResourcesLookupFailed, []bool{true}, []string{CacheMiss}},
		{"a record unread", &lookup{ok: true, records: []superjson.Object{record(1, "80", 2, "m", "LORA")}}, nil, ReasonCacheValue, []bool{true}, nil},
		{"a debounce marker", &lookup{}, func(e *env) { e.entry = jspack.O("debounce", true) }, ReasonResourcesMiss, []bool{false}, []string{CacheMiss}},
		{"a song", &lookup{ok: true}, func(e *env) { e.fields[3] = "audio" }, ReasonAudio, nil, nil},
		{"comfy", &lookup{ok: true}, func(e *env) { e.fields[2] = `{"comfy": "{}"}` }, ReasonComfy, nil, nil},
		{"on site", &lookup{ok: true}, func(e *env) { e.fields[2] = `{"civitaiResources": [{"modelVersionId": 1}]}` }, ReasonOnSite, nil, nil},
		{"the image gone", &lookup{ok: true}, func(e *env) { e.fields = nil }, ReasonImageGone, nil, nil},
	} {
		e := newEnv()
		e.entry = nil
		if c.mutate != nil {
			c.mutate(e)
		}
		d := e.deps()
		d.Resources = c.l
		_, err := Serve(context.Background(), d, e.req)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
		}
		if !reflect.DeepEqual(c.l.calls, c.calls) || !reflect.DeepEqual(e.observed, c.observed) {
			t.Errorf("%s: lookups %v, observed %v; want %v and %v", c.name, c.l.calls, e.observed, c.calls, c.observed)
		}
		if n := e.sent(`from "Model"`); n != 0 {
			t.Errorf("%s: %d faces reads, want none", c.name, n)
		}
	}
}

// A comfy string's lone UTF-16 surrogate escape: Go's JSON decoder makes it U+FFFD where JSON.parse
// keeps the surrogate, so the two would answer different text. checkValue refuses U+FFFD anywhere in
// the answer, values and keys, so such a call is handed back (ReasonValue), never served as different
// text. A surrogate PAIR decodes to the same character in both and is served. An invariant guard of
// the existing checkValue rule over the comfy port, not regression coverage: no code changed for it.
func TestServeComfySurrogates(t *testing.T) {
	for _, c := range []struct {
		name, meta, reason, want string
	}{
		{"a lone surrogate in a value", `{"comfy": "{\"prompt\": {\"3\": {\"text\": \"x\\ud800y\"}}}"}`, ReasonValue, ""},
		{"a lone low surrogate in a value", `{"comfy": "{\"prompt\": {\"3\": {\"text\": \"\\udc00\"}}}"}`, ReasonValue, ""},
		{"a lone surrogate in a key", `{"comfy": "{\"prompt\": {\"\\ud83d\": {}}}"}`, ReasonValue, ""},
		{"a lone surrogate in a node", `{"comfy": "{\"workflow\": {\"nodes\": [{\"title\": \"\\ud800\"}]}}"}`, ReasonValue, ""},
		{"a surrogate pair", `{"comfy": "{\"prompt\": {\"3\": {\"text\": \"\\ud83d\\ude00\"}}}"}`, "", `"text":"😀"`},
	} {
		e := newEnv()
		e.fields[2] = c.meta
		e.faces = [][]any{}
		d := e.deps()
		d.Comfy = true
		v, err := Serve(context.Background(), d, e.req)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		if c.want != "" && !strings.Contains(plain(t, v), c.want) {
			t.Errorf("%s: %s, want it to hold %s", c.name, plain(t, v), c.want)
		}
	}
}

// ---- on-site generations (Deps.OnSite, FEED_GO_GENERATION_DATA_ON_SITE) -----------------------------

// onSiteMeta is an on-site generation's meta (isImageMetaOnSite: civitaiResources, no Version, no Model).
const onSiteMeta = `{"prompt": "on site", "steps": 20, "civitaiResources": [{"modelVersionId": 61001}]}`

// onSiteObserved records Deps.ObserveOnSite as "switch:outcome".
func onSiteObserved(d *Deps) *[]string {
	var got []string
	d.ObserveOnSite = func(s, o string) { got = append(got, s+":"+o) }
	return &got
}

// Off (the default), an on-site meta is handed back as before, after the fields statement and with no
// faces read, and counted under the switch off with what it would have come to on.
func TestServeOnSiteOff(t *testing.T) {
	e := newEnv()
	e.fields[2] = onSiteMeta
	d := e.deps()
	got := onSiteObserved(d)
	_, err := Serve(context.Background(), d, e.req)
	if fallback.Reason(err) != ReasonOnSite {
		t.Fatalf("%v, want %s", err, ReasonOnSite)
	}
	if e.sent(`"Image"."hideMeta"`) != 1 || e.sent(`from "Model"`) != 0 {
		t.Errorf("fields statements %d, faces reads %d; want 1 and 0", e.sent(`"Image"."hideMeta"`), e.sent(`from "Model"`))
	}
	if !reflect.DeepEqual(*got, []string{"off:served"}) {
		t.Errorf("observed %v, want [off:served]", *got)
	}
}

// On, an on-site meta is answered as an off-site one is, with `onSite: true` and displayKeys left out
// (undefined, not null), after the faces statement; counted under the switch on as served.
func TestServeOnSiteOn(t *testing.T) {
	e := newEnv()
	e.fields[2] = onSiteMeta
	e.faces = [][]any{{int32(51001), "Glow", "LORA", false, int32(1), "Glow .com", nil, nil}}
	d := e.deps()
	d.OnSite = true
	got := onSiteObserved(d)
	v, err := Serve(context.Background(), d, e.req)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"type":"image","onSite":true,"process":"txt2img","meta":{"prompt":"on site","steps":20,"civitaiResources":[{"modelVersionId":61001}]},"resources":[{"imageId":5310001,"modelVersionId":61001,"strength":0.8,"modelId":51001,"modelName":"Glow .com","modelType":"LORA","versionId":61001,"versionName":"v1","baseModel":"SDXL 1.0"}],"tools":[],"techniques":[],"canRemix":true,"remixOfIds":[]}`
	if p := plain(t, v); p != want {
		t.Errorf("answer:\n got %s\nwant %s", p, want)
	}
	dk, ok := v.Get("displayKeys")
	if _, undef := dk.(superjson.Undefined); !ok || !undef {
		t.Errorf("displayKeys %#v (present %v), want undefined", dk, ok)
	}
	if e.sent(`from "Model"`) != 1 {
		t.Errorf("faces reads %d, want 1", e.sent(`from "Model"`))
	}
	if !reflect.DeepEqual(*got, []string{"on:served"}) {
		t.Errorf("observed %v, want [on:served]", *got)
	}
	// An off-site meta is never counted, whatever the switch; its onSite stays false.
	for _, on := range []bool{false, true} {
		e := newEnv()
		d := e.deps()
		d.OnSite = on
		got := onSiteObserved(d)
		v, err := Serve(context.Background(), d, e.req)
		if err != nil || len(*got) != 0 || !strings.Contains(plain(t, v), `"onSite":false`) {
			t.Errorf("off-site, switch %v: %v, observed %v, %v; want served, onSite false, nothing observed", on, err, *got, v)
		}
	}
}

// The checks after the on-site one still hand back with the switch on, and the shadow (off) names the
// same outcome without a read of its own: a key the process rule reads that is not ASCII
// (ReasonMetaValue), a value superjson writes otherwise (ReasonValue), the viewer's level unread where
// a face is needed (the route's reason), a notFound marker (served, the level not asked). Off, nothing
// past the fields statement is read: no faces, no lookup.
func TestServeOnSiteLaterReasons(t *testing.T) {
	for _, c := range []struct {
		name    string
		mutate  func(*env)
		outcome string
	}{
		{"served", func(*env) {}, OnSiteServed},
		{"a non-ASCII key", func(e *env) {
			e.fields[2] = `{"prompt": "p", "civitaiResources": [{"modelVersionId": 1}], "clé": 1}`
		}, ReasonMetaValue},
		{"a replacement character", func(e *env) {
			e.fields[2] = `{"prompt": "a \ufffd", "civitaiResources": [{"modelVersionId": 1}]}`
		}, ReasonValue},
		{"the level unread", func(e *env) {
			e.req.ShowSfwFace = func() (bool, error) { return false, fallback.New("level") }
		}, "level"},
		{"a notFound marker, the level unread", func(e *env) {
			e.entry = jspack.O("imageId", float64(image), "notFound", true, "cachedAt", 1.0)
			e.req.ShowSfwFace = func() (bool, error) { return false, fallback.New("level") }
		}, OnSiteServed},
	} {
		for _, on := range []bool{false, true} {
			e := newEnv()
			e.fields[2] = onSiteMeta
			c.mutate(e)
			d := e.deps()
			d.OnSite = on
			l := &lookup{ok: true}
			d.Resources = l
			got := onSiteObserved(d)
			_, err := Serve(context.Background(), d, e.req)
			sw, want := OnSiteSwitchOn, OnSiteOutcome(nil)
			if c.outcome != OnSiteServed {
				want = c.outcome
			}
			if !on {
				sw = OnSiteSwitchOff
				want = ReasonOnSite
			}
			if r := fallback.Reason(err); r != want && (!on || want != OnSiteServed || err != nil) {
				t.Errorf("%s, on %v: %q (%v), want %q", c.name, on, r, err, want)
			}
			if !reflect.DeepEqual(*got, []string{sw + ":" + c.outcome}) {
				t.Errorf("%s, on %v: observed %v, want [%s:%s]", c.name, on, *got, sw, c.outcome)
			}
			if len(l.calls) != 0 {
				t.Errorf("%s, on %v: lookups %v, want none (the entry is cached)", c.name, on, l.calls)
			}
			if !on && e.sent(`from "Model"`) != 0 {
				t.Errorf("%s, off: %d faces reads, want none", c.name, e.sent(`from "Model"`))
			}
		}
	}
}

// A resources miss Deps.Resources would look up: off, the shadow makes no lookup and counts it
// lookup-unread; on, the lookup is made and its outcome counted (refused: ReasonResourcesMiss; rows:
// served).
func TestServeOnSiteLookup(t *testing.T) {
	for _, c := range []struct {
		name    string
		on      bool
		l       *lookup
		reason  string
		calls   []bool
		outcome string
	}{
		{"off", false, &lookup{ok: true}, ReasonOnSite, nil, "off:" + OnSiteLookupUnread},
		{"on, refused", true, &lookup{}, ReasonResourcesMiss, []bool{true}, "on:" + ReasonResourcesMiss},
		{"on, failed", true, &lookup{ok: true, err: errors.New("replica down")}, ReasonResourcesLookupFailed, []bool{true}, "on:" + ReasonResourcesLookupFailed},
		{"on, no rows", true, &lookup{ok: true}, "", []bool{true}, "on:" + OnSiteServed},
	} {
		e := newEnv()
		e.entry = nil
		e.fields[2] = onSiteMeta
		d := e.deps()
		d.OnSite = c.on
		d.Resources = c.l
		got := onSiteObserved(d)
		_, err := Serve(context.Background(), d, e.req)
		if r := fallback.Reason(err); r != c.reason || (c.reason == "" && err != nil) {
			t.Errorf("%s: %q (%v), want %q", c.name, r, err, c.reason)
		}
		if !reflect.DeepEqual(c.l.calls, c.calls) || !reflect.DeepEqual(*got, []string{c.outcome}) {
			t.Errorf("%s: lookups %v, observed %v; want %v and [%s]", c.name, c.l.calls, *got, c.calls, c.outcome)
		}
	}
	// On, a failed faces statement is an error (Node's 500), counted as such.
	e := newEnv()
	e.fields[2] = onSiteMeta
	d := e.deps()
	d.OnSite = true
	d.Replica = &testkit.DB{Routes: append(slices.Clone(e.db.Routes[:2]), testkit.Route{Match: `from "Model"`,
		Rows: func([]any) (*testkit.Rows, error) { return nil, errors.New("replica down") }})}
	got := onSiteObserved(d)
	if _, err := Serve(context.Background(), d, e.req); err == nil || fallback.Reason(err) != "" ||
		!reflect.DeepEqual(*got, []string{"on:" + OnSiteError}) {
		t.Errorf("a failed faces statement: %v, observed %v; want an error and [on:error]", err, *got)
	}
}

func TestOnSiteOutcome(t *testing.T) {
	for err, want := range map[error]string{
		nil:                            OnSiteServed,
		fallback.New(ReasonMetaValue):  ReasonMetaValue,
		errors.New("statement failed"): OnSiteError,
	} {
		if got := OnSiteOutcome(err); got != want {
			t.Errorf("OnSiteOutcome(%v) = %q, want %q", err, got, want)
		}
	}
}
