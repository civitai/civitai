package generationdata

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// ---- withoutMediaReferences --------------------------------------------------------------------------

// withoutMediaReferences over meta read as JSON.parse reads it. Each want is what Node's
// withoutMediaReferences (src/server/utils/image-media-visibility.ts:316-356) returns for the same
// input, worked out from its source and written out literally (the generation-data golden runs the real
// function over the fixtures too): the kept entries in their order, array-index keys first.
func TestWithoutMediaReferences(t *testing.T) {
	for _, c := range []struct {
		name, meta, want string
	}{
		{"a url key, any case; a url that is not a string stays",
			`{"prompt": "p", "url": "https://a.example/b.png", "URL": "plain text", "Url": 5}`,
			`{"prompt":"p","Url":5}`},
		{"bare links at depth: only a whole-string link goes",
			`{"a": {"b": {"c": "  https://x.example/i.png\t", "d": "see https://x.example", "e": "//cdn.example/x", "f": "DATA:image/png;base64,AA", "g": "ftp://x.example", "h": "http://a b", "i": "HTTP://X"}}}`,
			`{"a":{"b":{"d":"see https://x.example","g":"ftp://x.example","h":"http://a b"}}}`},
		{"comfy* keys at any depth, any case",
			`{"comfy": {"prompt": {}}, "ComfyWorkflow": "x", "comfyui_version": "1", "notcomfy": "kept", "n": {"COMFY": 1, "k": 2}}`,
			`{"notcomfy":"kept","n":{"k":2}}`},
		{"workflow: a name stays, a graph goes",
			`{"workflow": "img2img:edit", "w": {"workflow": "  {\"nodes\": []}"}, "v": {"Workflow": "[1]"}, "u": {"workflow": {"a": 1}}, "workflows": {"a": 1}, "t": {"workflow": ""}}`,
			`{"workflow":"img2img:edit","w":{},"v":{},"u":{},"workflows":{"a":1},"t":{"workflow":""}}`},
		{"an array of image objects: one with a link goes whole, its bare links go, the rest stay",
			`{"images": [{"url": "https://a.example", "type": "image"}, {"type": "mask", "id": 3}, "https://b.example", "text", ["//c.example", "d"], null, {"URL": "data:x"}, 7]}`,
			`{"images":[{"type":"mask","id":3},"text",["d"],null,7]}`},
		{"an object whose url is an empty string goes whole; a number url keeps it",
			`{"ref": {"url": 42, "w": 1}, "ref2": {"url": "", "w": 1}}`,
			`{"ref":{"url":42,"w":1}}`},
		{"an object emptied stays, an array emptied stays",
			`{"o": {"u": "https://x.example"}, "a": ["https://x.example"], "n": null}`,
			`{"o":{},"a":[],"n":null}`},
		{"key order: the input's, array-index keys first",
			`{"b": 1, "a": "https://x.example", "z": {"10": "a", "2": "https://x.example", "b": "c", "1": "d"}, "c": 2}`,
			`{"b":1,"z":{"1":"d","10":"a","b":"c"},"c":2}`},
		{"nested objects keep their shape",
			`{"extra": {"remixOfId": 1, "provenance": "https://p.example", "sourceImageIds": [3, 4]}, "params": {"inner": {"image": "https://x.example", "strength": 0.5}}}`,
			`{"extra":{"remixOfId":1,"sourceImageIds":[3,4]},"params":{"inner":{"strength":0.5}}}`},
	} {
		v := parsed(t, c.meta)
		got := withoutMediaReferences(v.(superjson.Object))
		if s := plain(t, got); s != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, s, c.want)
		}
	}
}

// BARE_URL (`/^\s*(https?:\/\/|\/\/|data:)\S*\s*$/i`) as JS reads it: `\s` is JS white space (Unicode
// spaces, U+FEFF, the line separators), and the `i` flag without `u` folds ASCII letters only.
func TestBareURL(t *testing.T) {
	for s, want := range map[string]bool{
		"https://x":             true,
		"http://x":              true,
		"//x":                   true,
		"data:x":                true,
		"HtTpS://X":             true,
		"https://":              true,
		" \t\n\v\f\rhttps://x ": true,
		"\u00a0https://x\u3000": true,
		"\ufeff//x\u2028":       true,
		"\u2005data:x\u200a":    true,
		"https://x\u00a0y":      false, // a space inside
		"https://x\u1680y":      false,
		"https://x y":           false,
		"httpſ://x":             false, // U+017F does not fold onto s without the u flag
		"https:/x":              false,
		"ftp://x":               false,
		"x https://x":           false,
		"":                      false,
		"\u200bhttps://x":       false, // U+200B is not white space
	} {
		if got := bareURL(s); got != want {
			t.Errorf("bareURL(%q) = %v, want %v", s, got, want)
		}
	}
}

// ---- getRemixSourceIds --------------------------------------------------------------------------------

func TestRemixSourceIDs(t *testing.T) {
	m := func(text string) meta {
		return meta{value: parsed(t, text).(superjson.Object), set: true}
	}
	for _, c := range []struct {
		name string
		m    meta
		want []any
	}{
		{"no meta", meta{}, []any{}},
		{"no extra", m(`{"prompt": "p"}`), []any{}},
		{"not a list", m(`{"extra": {"sourceImageIds": 3}}`), []any{}},
		{"deduped, self and non-positive or fractional ids dropped",
			m(`{"extra": {"sourceImageIds": [5, 5310001, 0, -2, 1.5, 7, 5]}}`), []any{5.0, 7.0}},
		{"the first eight valid ids only, before dedupe and self",
			m(`{"extra": {"sourceImageIds": [1, 2, 3, 4, 5, 6, 7, 5310001, 9, 10]}}`), []any{1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0}},
	} {
		if got := remixSourceIDs(image, c.m); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// ---- Serve with Deps.MediaCapped -----------------------------------------------------------------------

// cappedEnv is newEnv's image (another user's, in post 5319000) rated X under the SFW cap, with the
// collection-manager statement answered by managed (nil: no row; err: a failed read).
type cappedEnv struct {
	*env
	managed  []any
	err      error
	args     []any
	switchOn bool
	comfy    bool
}

func newCappedEnv(meta string) *cappedEnv {
	e := newEnv()
	e.visible[2] = int32(8)
	e.req.Cap = 3
	e.fields[2] = meta
	return &cappedEnv{env: e, managed: []any{false}, switchOn: true}
}

func (c *cappedEnv) serve(t *testing.T) (superjson.Object, error) {
	t.Helper()
	d := c.deps()
	d.MediaCapped, d.Comfy = c.switchOn, c.comfy
	c.db.Routes = append([]testkit.Route{{Match: `"CollectionContributor"`, Rows: func(args []any) (*testkit.Rows, error) {
		c.args = args
		if c.err != nil {
			return nil, c.err
		}
		if c.managed == nil {
			return testkit.NewRows([]string{"managed"}), nil
		}
		return testkit.NewRows([]string{"managed"}, c.managed), nil
	}}}, c.db.Routes...)
	return Serve(t.Context(), d, c.req)
}

const cappedMeta = `{"prompt": "a cat", "steps": 20, "workflow": "img2img:edit", "image": "https://a.example/src.png", "images": [{"url": "https://a.example/1.png", "type": "image"}, {"type": "mask"}], "comfy_graph": {"x": 1}}`

// Off (the default), a capped image is the ReasonMediaCapped hand-back, nothing past the visibility
// statement read; on, a stranger's session gets the meta without its media references after one
// collection-manager read bound to (post, owner, viewer), before the generation fields.
func TestServeMediaCapped(t *testing.T) {
	off := newCappedEnv(cappedMeta)
	off.switchOn = false
	if _, err := off.serve(t); fallback.Reason(err) != ReasonMediaCapped || off.sent(`"CollectionContributor"`) != 0 || off.sent(`"Image"."hideMeta"`) != 0 {
		t.Errorf("switch off: %v, %d manager reads, %d fields reads; want %s, 0, 0", err,
			off.sent(`"CollectionContributor"`), off.sent(`"Image"."hideMeta"`), ReasonMediaCapped)
	}

	e := newCappedEnv(cappedMeta)
	v, err := e.serve(t)
	if err != nil {
		t.Fatalf("switch on: %v", err)
	}
	want := `{"type":"image","onSite":false,"process":"txt2img","meta":{"prompt":"a cat","steps":20,"workflow":"img2img:edit","images":[{"type":"mask"}]},"resources":[{"imageId":5310001,"modelVersionId":61001,"strength":0.8,"modelId":51001,"modelName":"Glow","modelType":"LORA","versionId":61001,"versionName":"v1","baseModel":"SDXL 1.0"}],"tools":[],"techniques":[],"canRemix":true,"remixOfIds":[]}`
	if got := plain(t, v); got != want {
		t.Errorf("a stranger's session:\n got %s\nwant %s", got, want)
	}
	if !reflect.DeepEqual(e.args, []any{5319000, other, viewer}) {
		t.Errorf("manager read args %v, want [5319000 %d %d]", e.args, other, viewer)
	}
	calls := strings.Join(e.db.Calls, "\n----\n")
	if e.sent(`"CollectionContributor"`) != 1 || strings.Index(calls, `"CollectionContributor"`) > strings.Index(calls, `"Image"."hideMeta"`) {
		t.Errorf("statements %v; want one manager read, before the generation fields", e.db.Calls)
	}

	// No row is not a manager either (rows[0]?.managed ?? false).
	e = newCappedEnv(cappedMeta)
	e.managed = nil
	if v, err := e.serve(t); err != nil || strings.Contains(plain(t, v), "https://") {
		t.Errorf("no row: %v, %v; want the withheld meta", err, v)
	}
}

// A collection manager keeps the media: the meta exactly as an uncapped viewer gets it.
func TestServeMediaCappedManager(t *testing.T) {
	e := newCappedEnv(cappedMeta)
	e.managed = []any{true}
	v, err := e.serve(t)
	if err != nil {
		t.Fatal(err)
	}
	ctl := newEnv()
	ctl.fields[2] = cappedMeta
	w, err := ctl.serve(t)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := plain(t, v), plain(t, w); got != want || !strings.Contains(got, `"image":"https://a.example/src.png"`) {
		t.Errorf("a manager:\n got %s\nwant %s (the uncapped answer, media kept)", got, want)
	}
	// Kept media goes on to Node's source-media check, which stays handed back.
	e = newCappedEnv(`{"prompt": "p", "extra": {"sourceImageIds": [3]}}`)
	e.managed = []any{true}
	if _, err := e.serve(t); fallback.Reason(err) != ReasonSourceImages {
		t.Errorf("a manager, recorded sources: %v, want %s", err, ReasonSourceImages)
	}
}

// Who is not asked: a KeyUser (a scoped or System key, an OAuth client's token), whose own image too is
// withheld, and an image with no post. A failed read is ReasonMediaCappedLookup.
func TestServeMediaCappedNotAsked(t *testing.T) {
	for name, mutate := range map[string]func(*cappedEnv){
		"a key user":            func(e *cappedEnv) { e.req.KeyUser = true },
		"a key user's own":      func(e *cappedEnv) { e.req.KeyUser = true; e.visible[1] = int32(viewer) },
		"an image with no post": func(e *cappedEnv) { e.visible[3] = nil },
	} {
		e := newCappedEnv(cappedMeta)
		e.managed = []any{true} // would keep the media, were it asked
		mutate(e)
		v, err := e.serve(t)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if e.sent(`"CollectionContributor"`) != 0 || strings.Contains(plain(t, v), "https://") {
			t.Errorf("%s: %d manager reads, %s; want none and the withheld meta", name, e.sent(`"CollectionContributor"`), plain(t, v))
		}
	}
	e := newCappedEnv(cappedMeta)
	e.err = errors.New("replica down")
	if _, err := e.serve(t); fallback.Reason(err) != ReasonMediaCappedLookup || e.sent(`"Image"."hideMeta"`) != 0 {
		t.Errorf("a failed read: %v, want %s before the fields", err, ReasonMediaCappedLookup)
	}
	// The viewer's own image on a session is never capped: nothing asked.
	e = newCappedEnv(cappedMeta)
	e.visible[1] = int32(viewer)
	if v, err := e.serve(t); err != nil || e.sent(`"CollectionContributor"`) != 0 || !strings.Contains(plain(t, v), "https://") {
		t.Errorf("own image: %v, %d reads; want the media kept, none asked", err, e.sent(`"CollectionContributor"`))
	}
	// A block marker stays the ReasonMediaBlocked hand-back with the switch on.
	e = newCappedEnv(cappedMeta)
	e.visible[5] = "TOS"
	if _, err := e.serve(t); fallback.Reason(err) != ReasonMediaBlocked {
		t.Errorf("a block marker: %v, want %s", err, ReasonMediaBlocked)
	}
}

// A withheld meta: recorded source images are not asked about (viewerCanSeeSourceMedia runs only after
// showMedia) and are answered as remixOfIds; ComfyUI meta loses its graph but keeps the `comfy` process
// (isComfy is read before the strip), its controlNets links gone with it.
func TestServeMediaCappedWithheldMeta(t *testing.T) {
	e := newCappedEnv(`{"prompt": "p", "extra": {"remixOfId": 9, "sourceImageIds": [3, 5310001, 3, 4]}}`)
	v, err := e.serve(t)
	if err != nil {
		t.Fatalf("recorded sources: %v", err)
	}
	if got := plain(t, v); !strings.Contains(got, `"remixOfId":9,"remixOfIds":[3,4]`) {
		t.Errorf("recorded sources: %s; want remixOfIds [3,4]", got)
	}

	e = newCappedEnv(`{"prompt": "p", "controlNets": ["https://cn.example/canny.png"], "comfy": {"prompt": {"3": {"class_type": "LoadImage"}}}}`)
	e.comfy = true
	e.fields[1] = "img2img"
	v, err = e.serve(t)
	if err != nil {
		t.Fatalf("comfy: %v", err)
	}
	if got := plain(t, v); !strings.Contains(got, `"process":"comfy","meta":{"prompt":"p"}`) {
		t.Errorf("comfy: %s; want process comfy and the graph and links gone", got)
	}
}
