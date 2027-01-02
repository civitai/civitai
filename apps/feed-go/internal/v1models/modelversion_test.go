package v1models

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// `GET /api/v1/model-versions/[id]` (src/pages/api/v1/model-versions/[id].ts) over a one-version
// world. The expected bodies are written out by hand from the Node handler (prepareModelVersionResponse
// and resModelVersionDetails), never from this port: the key order of the spread row and of each
// file and image, the nulls, the numbers as JSON.stringify writes them.

// versionWorld is the rows and cache entries one model version's answer reads.
type versionWorld struct {
	row      map[string]any // the handler's statement row (nil: no row)
	images   [][]any        // the showcase statement's rows, in showcaseImageColumns order
	privacy  map[string]any // getModelVersionPrivacyRow's row (nil: none)
	entries  map[string]any
	raw      map[string]string // unpacked cache values by key (the gallery settings)
	addons   string
	td       []map[string]any // the Training Data listing's rows
	imageSQL []string
	imgArgs  [][]any
	calls    func() []string
	// unpublished: the row exists but the statement's Published filter drops it (a draft, a scheduled
	// version, an unpublished model); versionSQL records each version statement run.
	unpublished bool
	versionSQL  []string
	// levels are the version statement's bound levels ($2, apiBrowsingLevel); with byLevel the
	// statement finds the row only when its nsfwLevel shares a bit with that level, as the SQL does.
	levels  []int
	byLevel bool
}

func newVersionWorld() *versionWorld {
	cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
	return &versionWorld{
		row: map[string]any{
			"id": int32(6001), "modelId": int32(5001), "name": "v1.0", "nsfwLevel": int32(1),
			"createdAt": time.Date(2026, 6, 13, 12, 0, 0, 500_000_000, time.UTC), "updatedAt": testNow.Add(-time.Hour),
			"status": "Published", "publishedAt": testNow.Add(-24 * time.Hour),
			"trainedWords": `["trig", "two"]`, "trainingStatus": nil,
			// jsonb's own member order (shorter keys first), and a number JSON.parse normalises.
			"trainingDetails": `{"type": "Character", "params": {"lr": 1.0e-4, "epochs": 10}}`,
			"baseModel":       "SDXL 1.0", "baseModelType": "Standard", "description": "<p>d</p>", "vaeId": int32(6999),
			"uploadType": "Created", "usageControl": "Download", "availability": "Public",
			"metrics": `[{"downloadCount" : 5, "ratingCount" : 0, "rating" : 0, "thumbsUpCount" : 4, "thumbsDownCount" : 1}]`,
			"files": `[{"id" : 7001, "url" : "s3://bucket/a", "sizeKB" : 1024.5, "name" : "model.safetensors", "overrideName" : null, ` +
				`"type" : "Model", "visibility" : "Public", "metadata" : {"fp": "fp16", "size": "pruned", "format": "SafeTensor"}, ` +
				`"pickleScanResult" : "Success", "pickleScanMessage" : null, "virusScanResult" : "Success", "virusScanMessage" : null, ` +
				`"scannedAt" : "2026-06-14T10:00:00.123", "modelVersionId" : 6001, "hashes" : [{"type" : "SHA256", "hash" : "ABC"}, {"type" : "AutoV2", "hash" : "AB"}]}, ` +
				`{"id" : 7002, "url" : "s3://bucket/b", "sizeKB" : 2, "name" : "private.ckpt", "overrideName" : null, ` +
				`"type" : "Model", "visibility" : "Private", "metadata" : {"format": "PickleTensor"}, ` +
				`"pickleScanResult" : "Success", "pickleScanMessage" : null, "virusScanResult" : "Success", "virusScanMessage" : null, ` +
				`"scannedAt" : null, "modelVersionId" : 6001, "hashes" : []}]`,
			"model": `{"name" : "My Model", "sfwName" : null, "type" : "LORA", "nsfw" : false, "poi" : false, "mode" : null, ` +
				`"availability" : "Public", "userId" : 1001, "minor" : false, "sfwOnly" : false}`,
			"faceRow": `{"nsfwLevel" : 1, "sfwCoverImageId" : null, "comFaceRemoved" : null}`,
		},
		images: [][]any{
			{int32(8001), int32(1001), "a.png", "u1", int32(1), int32(512), int32(768), "h1", "image", `{"width": 512, "height": 768}`,
				false, false, int32(6001), `{"steps": 20, "prompt": "cat"}`, "Public", true, true, false, nil},
			{int32(8002), int32(1001), nil, "u2", int32(2), int32(100), int32(100), nil, "image", nil,
				false, false, int32(6001), nil, "Public", false, false, false, `123`},
		},
		privacy: map[string]any{"meta": `{}`, "modelRowId": int32(5001), "modelMeta": nil, "modelUserId": int32(1001),
			"userRowId": int32(1001), "userSettings": `{"hideModelDownloads": true}`},
		entries: map[string]any{
			KeyPaidAccessVersion + ":6001":       meta("notFound", true),
			hydrate.KeyVersionShowcase + ":6001": append(meta("modelVersionId", int64(6001), "rows", []any{}, "community", []any{}), cached),
			hydrate.KeyTagIDs + ":8001":          append(meta("imageId", int64(8001), "tags", []any{int64(1)}), cached),
			hydrate.KeyTagIDs + ":8002":          append(meta("imageId", int64(8002), "tags", []any{}), cached),
			KeyMembershipValid + ":1001":         true,
		},
		addons: `[{"type":"some","nsfwLevels":[4,8,16],"excludedTagIds":[9901]}]`,
	}
}

func (w *versionWorld) deps(t *testing.T) *Deps {
	t.Helper()
	cache, sys := testkit.NewRedis(), testkit.NewRedis()
	for k, v := range w.entries {
		if v != nil {
			cache.SetString(k, pack(t, v))
		}
	}
	for k, v := range w.raw {
		cache.SetString(k, []byte(v))
	}
	sys.SetString("system:browsing-setting-addons", []byte(w.addons))
	rows := testkit.NewRows
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `as "faceRow"`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
			w.versionSQL = append(w.versionSQL, sql)
			level, _ := args[1].(int)
			w.levels = append(w.levels, level)
			if w.row == nil || (w.unpublished && strings.Contains(sql, sqlPublishedFilter)) {
				return rows([]string{"id"}), nil
			}
			if nl, _ := w.row["nsfwLevel"].(int32); w.byLevel && int(nl)&level == 0 {
				return rows([]string{"id"}), nil
			}
			cols := make([]string, 0, len(w.row))
			vals := make([]any, 0, len(w.row))
			for k, v := range w.row {
				cols = append(cols, k)
				vals = append(vals, v)
			}
			return rows(cols, vals), nil
		}},
		{Match: `LIMIT 10`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
			w.imageSQL = append(w.imageSQL, sql)
			w.imgArgs = append(w.imgArgs, args)
			return rows(showcaseImageColumns, w.images...), nil
		}},
		{Match: `AS "userSettings"`, Rows: func([]any) (*testkit.Rows, error) {
			if w.privacy == nil {
				return rows([]string{"meta"}), nil
			}
			cols := make([]string, 0, len(w.privacy))
			vals := make([]any, 0, len(w.privacy))
			for k, v := range w.privacy {
				cols = append(cols, k)
				vals = append(vals, v)
			}
			return rows(cols, vals), nil
		}},
		{Match: `FROM "ModelFile" WHERE`, Rows: func([]any) (*testkit.Rows, error) {
			return rows(vaeFileColumns, []any{int32(7999), "u", 1.5, "vae.safetensors", nil, "Model", "Public", map[string]any{"format": "SafeTensor"},
				"Success", nil, "Success", nil, testNow, int32(6999)}), nil
		}},
		{Match: `FROM "ModelFileHash" WHERE`, Rows: func([]any) (*testkit.Rows, error) {
			return rows([]string{"fileId", "type", "hash"}, []any{int32(7999), "SHA256", "H"}), nil
		}},
		{Match: `AS restricted`, Rows: func([]any) (*testkit.Rows, error) {
			cols := []string{"id", "virusScanResult", "pickleScanResult", "nsfwLevel", "fullyRated", "restricted"}
			vals := make([][]any, 0, len(w.td))
			for _, r := range w.td {
				row := make([]any, len(cols))
				for i, c := range cols {
					row[i] = r[c]
				}
				vals = append(vals, row)
			}
			return rows(cols, vals...), nil
		}},
	}}
	w.calls = func() []string { return db.Calls }
	packed := &hydrate.PackedReader{Redis: cache, Now: func() time.Time { return testNow }}
	return &Deps{
		DB: db, Packed: packed, Sources: &hydrate.Sources{Packed: packed, Cache: cache, Replica: db},
		Gallery: &feed.GalleryStore{Cache: cache, DB: db},
		Addons:  (&feed.AddonSource{Sys: sys}).Addons,
		Config:  Config{ImageLocation: "https://image.example.test", BaseURL: "https://unused.example.test", Production: true},
		Now:     func() time.Time { return testNow },
	}
}

func serveVersion(t *testing.T, w *versionWorld, req VersionRequest) (*VersionAnswer, string, error) {
	t.Helper()
	if req.ID == "" {
		req.ID = "6001"
	}
	if req.Host == "" {
		req.Host = "site.example.test"
	}
	ans, err := ServeModelVersion(context.Background(), w.deps(t), req)
	if err != nil {
		return nil, "", err
	}
	body, err := superjson.Plain(ans.Body)
	if err != nil {
		t.Fatal(err)
	}
	return ans, string(body), nil
}

// The whole body, written out from the Node handler: the row spread in its column order (vaeId,
// availability, files, model and metrics left out), licensingFee null, the paid-access entry's
// absence as null, the AIR, the stats with the downloads the owner's default hides (a valid
// membership) as null, the model without sfwName and with no mode, the Public files (its own pinned by
// fileId, the linked VAE's by its discriminators, `primary` false written out), the images with the
// edge URL first and no id, userId, name, modelVersionId or tags, and the version download URL.
func TestServeModelVersionBody(t *testing.T) {
	w := newVersionWorld()
	ans, body, err := serveVersion(t, w, VersionRequest{RedHost: true})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	want := `{"id":6001,"modelId":5001,"name":"v1.0","nsfwLevel":1,"createdAt":"2026-06-13T12:00:00.500Z",` +
		`"updatedAt":"2026-06-15T11:00:00.000Z","status":"Published","publishedAt":"2026-06-14T12:00:00.000Z",` +
		`"trainedWords":["trig","two"],"trainingStatus":null,"trainingDetails":{"type":"Character","params":{"lr":0.0001,"epochs":10}},` +
		`"baseModel":"SDXL 1.0","baseModelType":"Standard","description":"<p>d</p>","uploadType":"Created","usageControl":"Download",` +
		`"licensingFee":null,"paidAccess":null,"air":"urn:air:sdxl:lora:civitai:5001@6001",` +
		`"stats":{"downloadCount":null,"thumbsUpCount":4},` +
		`"model":{"name":"My Model","type":"LORA","nsfw":false,"poi":false},` +
		`"files":[` +
		`{"id":7001,"sizeKB":1024.5,"name":"model.safetensors","overrideName":null,"type":"Model","pickleScanResult":"Success",` +
		`"pickleScanMessage":null,"virusScanResult":"Success","virusScanMessage":null,"scannedAt":"2026-06-14T10:00:00.123",` +
		`"metadata":{"format":"SafeTensor","size":"pruned","fp":"fp16"},"hashes":{"SHA256":"ABC","AutoV2":"AB"},"primary":true,` +
		`"downloadUrl":"https://site.example.test/api/download/models/6001?fileId=7001"},` +
		`{"id":7999,"sizeKB":1.5,"name":"vae.safetensors","overrideName":null,"type":"VAE","pickleScanResult":"Success",` +
		`"pickleScanMessage":null,"virusScanResult":"Success","virusScanMessage":null,"scannedAt":"2026-06-15T12:00:00.000Z",` +
		`"metadata":{"format":"SafeTensor"},"hashes":{"SHA256":"H"},"primary":false,` +
		`"downloadUrl":"https://site.example.test/api/download/models/6001?type=VAE&format=SafeTensor"}],` +
		`"images":[` +
		`{"url":"https://image.example.test/u1/original=true/8001.jpeg","nsfwLevel":1,"width":512,"height":768,"hash":"h1","type":"image",` +
		`"metadata":{"width":512,"height":768},"minor":false,"poi":false,"meta":{"steps":20,"prompt":"cat"},"availability":"Public",` +
		`"hasMeta":true,"hasPositivePrompt":true,"onSite":false,"remixOfId":null},` +
		`{"url":"https://image.example.test/u2/original=true/8002.jpeg","nsfwLevel":2,"width":100,"height":100,"hash":null,"type":"image",` +
		`"metadata":null,"minor":false,"poi":false,"meta":null,"availability":"Public","hasMeta":false,"hasPositivePrompt":false,` +
		`"onSite":false,"remixOfId":123}],` +
		`"downloadUrl":"https://site.example.test/api/download/models/6001"}`
	if body != want {
		t.Errorf("body:\n got %s\nwant %s", body, want)
	}
	if ans.NotFound || ans.NoStore || ans.TrainingDataOmitted {
		t.Errorf("answer flags: %+v", ans)
	}
	// No tag is excluded at every region's level (9901 only above SFW): no tag clause; the version id bound.
	if len(w.imageSQL) != 1 || strings.Contains(w.imageSQL[0], "TagsOnImageDetails") || len(w.imgArgs[0]) != 1 || w.imgArgs[0][0] != 6001 {
		t.Errorf("image statement: %d run, args %v", len(w.imageSQL), w.imgArgs)
	}
}

// The handler's own Cache-Control (private, no-store) on a 200: an nsfw model, an sfwName, a version
// or showcase image above SFW, or an image the SFW-level and all-level filters disagree on.
func TestServeModelVersionNoStore(t *testing.T) {
	for _, c := range []struct {
		name string
		edit func(w *versionWorld)
		want bool
	}{
		{"control", func(*versionWorld) {}, false},
		{"image tag excluded above SFW only", func(w *versionWorld) {
			cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
			w.entries[hydrate.KeyTagIDs+":8002"] = append(meta("imageId", int64(8002), "tags", []any{int64(9901)}), cached)
		}, true},
		{"image above SFW", func(w *versionWorld) { w.images[1][4] = int32(4) }, true},
		{"version above SFW", func(w *versionWorld) { w.row["nsfwLevel"] = int32(5) }, true},
		{"nsfw model", func(w *versionWorld) {
			w.row["model"] = strings.Replace(w.row["model"].(string), `"nsfw" : false`, `"nsfw" : true`, 1)
		}, true},
		{"sfwName", func(w *versionWorld) {
			w.row["model"] = strings.Replace(w.row["model"].(string), `"sfwName" : null`, `"sfwName" : "Safe"`, 1)
		}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newVersionWorld()
			c.edit(w)
			ans, body, err := serveVersion(t, w, VersionRequest{RedHost: true})
			if err != nil {
				t.Fatalf("serve: %v (%s)", err, reason(err))
			}
			if ans.NoStore != c.want {
				t.Errorf("NoStore %v, want %v", ans.NoStore, c.want)
			}
			// The tag filter at every level hides 8002 once it carries 9901.
			if c.name == "image tag excluded above SFW only" && strings.Contains(body, "/u2/") {
				t.Errorf("8002 served:\n%s", body)
			}
		})
	}
}

// A tag excluded at every region's level is left out in the statement, with the poi and minor terms
// only when both levels set them.
func TestServeModelVersionShowcaseExclusions(t *testing.T) {
	w := newVersionWorld()
	w.addons = `[{"type":"some","nsfwLevels":[1,2,4,8,16],"excludedTagIds":[9901,9902],"disablePoi":true},` +
		`{"type":"some","nsfwLevels":[4,8,16],"disableMinor":true}]`
	if _, _, err := serveVersion(t, w, VersionRequest{RedHost: true}); err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	sql := w.imageSQL[0]
	if !strings.Contains(sql, `toi."tagId" = ANY($2::int[])`) || !strings.Contains(sql, "i.poi IS NOT TRUE") ||
		strings.Contains(sql, "i.minor IS NOT TRUE") {
		t.Errorf("statement terms:\n%s", sql)
	}
	if got, _ := w.imgArgs[0][1].([]int); len(got) != 2 || got[0] != 9901 || got[1] != 9902 {
		t.Errorf("excluded tags bound: %v", w.imgArgs[0])
	}
}

// Node's 404s: no row (`Model not found`), and a version with no primary file (`Missing model file`).
func TestServeModelVersionNotFound(t *testing.T) {
	w := newVersionWorld()
	w.row = nil
	ans, body, err := serveVersion(t, w, VersionRequest{RedHost: true})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if !ans.NotFound || ans.NoStore || body != `{"error":"Model not found"}` {
		t.Errorf("no row: %+v %s", ans, body)
	}

	w = newVersionWorld()
	w.row["files"] = `[]`
	w.row["vaeId"] = nil
	ans, body, err = serveVersion(t, w, VersionRequest{RedHost: true})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if !ans.NotFound || body != `{"error":"Missing model file"}` {
		t.Errorf("no file: %+v %s", ans, body)
	}
}

// Every shape this port does not decide is handed back by name, before anything is answered.
func TestServeModelVersionHandsBack(t *testing.T) {
	for _, c := range []struct {
		name   string
		edit   func(w *versionWorld)
		req    VersionRequest
		reason string
	}{
		{"zero id", nil, VersionRequest{ID: "0"}, "v1-model-versions-id"},
		{"exponent id", nil, VersionRequest{ID: "1e3"}, "v1-model-versions-id"},
		{"leading zero", nil, VersionRequest{ID: "06001"}, "v1-model-versions-id"},
		{"past int4", nil, VersionRequest{ID: "2147483648"}, "v1-model-versions-id"},
		{"region", nil, VersionRequest{RegionRestricted: true}, "v1-model-versions-region"},
		{"poi model", func(w *versionWorld) {
			w.row["model"] = strings.Replace(w.row["model"].(string), `"poi" : false`, `"poi" : true`, 1)
		}, VersionRequest{}, "v1-model-versions-restricted"},
		{"private version", func(w *versionWorld) { w.row["availability"] = "Private" }, VersionRequest{}, "v1-model-versions-restricted"},
		{"private model", func(w *versionWorld) {
			w.row["model"] = strings.Replace(w.row["model"].(string), `"availability" : "Public"`, `"availability" : "Private"`, 1)
		}, VersionRequest{}, "v1-model-versions-restricted"},
		{"no model row", func(w *versionWorld) { w.row["model"] = nil }, VersionRequest{}, "v1-model-versions-unreadable"},
		{"null file metadata", func(w *versionWorld) {
			w.row["files"] = strings.Replace(w.row["files"].(string), `"metadata" : {"format": "PickleTensor"}`, `"metadata" : null`, 1)
		}, VersionRequest{}, "v1-model-versions-unreadable"},
		{"unknown base model", func(w *versionWorld) { w.row["baseModel"] = "Not A Base Model" }, VersionRequest{}, "v1-model-versions-air"},
		{"privacy row without its user", func(w *versionWorld) { w.privacy["userRowId"] = nil }, VersionRequest{}, "v1-model-versions-privacy-row"},
		{"curated showcase", func(w *versionWorld) {
			cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
			w.entries[hydrate.KeyVersionShowcase+":6001"] = append(meta("modelVersionId", int64(6001), "rows", []any{
				meta("imageId", int64(8001), "site", "com", "position", int64(0), "excluded", false),
			}, "community", []any{}), cached)
		}, VersionRequest{}, "v1-models-curated-showcase"},
		{"membership miss", func(w *versionWorld) { w.entries[KeyMembershipValid+":1001"] = nil }, VersionRequest{}, "v1-models-membership-miss"},
		{"training data drift", func(w *versionWorld) {
			w.row["files"] = strings.Replace(w.row["files"].(string), `"name" : "private.ckpt", "overrideName" : null, "type" : "Model"`,
				`"name" : "data.zip", "overrideName" : null, "type" : "Training Data"`, 1)
		}, VersionRequest{}, "v1-models-training-data-drift"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newVersionWorld()
			if c.edit != nil {
				c.edit(w)
			}
			c.req.RedHost = true
			_, body, err := serveVersion(t, w, c.req)
			if reason(err) != c.reason {
				t.Fatalf("reason %q (%v), want %q; body %s", reason(err), err, c.reason, body)
			}
		})
	}
}

// The control for the hand-backs above: the same world answers.
func TestServeModelVersionHandBackControl(t *testing.T) {
	if _, _, err := serveVersion(t, newVersionWorld(), VersionRequest{RedHost: true}); err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
}

// Off a red board the files are named under the .com face (downloadNameShowsSfwFace): a model the
// face serves under its sfwName drops each file's override, written as null. A model with no .com
// face keeps its stored names.
func TestServeModelVersionComFileFace(t *testing.T) {
	override := func(w *versionWorld) {
		w.row["files"] = strings.Replace(w.row["files"].(string), `"name" : "model.safetensors", "overrideName" : null`,
			`"name" : "model.safetensors", "overrideName" : "Mine.safetensors"`, 1)
	}
	w := newVersionWorld()
	override(w)
	_, body, err := serveVersion(t, w, VersionRequest{RedHost: false})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if !strings.Contains(body, `{"id":7001,"sizeKB":1024.5,"name":"Mine.safetensors","overrideName":"Mine.safetensors",`) {
		t.Errorf("own face, override kept:\n%s", body)
	}

	w = newVersionWorld()
	override(w)
	w.row["model"] = strings.Replace(w.row["model"].(string), `"sfwName" : null`, `"sfwName" : "Safe"`, 1)
	ans, body, err := serveVersion(t, w, VersionRequest{RedHost: false})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if !strings.Contains(body, `{"id":7001,"sizeKB":1024.5,"name":"model.safetensors","overrideName":null,`) {
		t.Errorf(".com face, override dropped:\n%s", body)
	}
	// The response itself keeps the stored model name (the .com face is only the files').
	if !strings.Contains(body, `"model":{"name":"My Model",`) || !ans.NoStore {
		t.Errorf("model name or Cache-Control:\n%+v %s", ans, body)
	}
}

// An archived model has no download URLs and no files; a taken-down one no images.
func TestServeModelVersionModes(t *testing.T) {
	w := newVersionWorld()
	w.row["model"] = strings.Replace(w.row["model"].(string), `"mode" : null`, `"mode" : "Archived"`, 1)
	_, body, err := serveVersion(t, w, VersionRequest{RedHost: true})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if !strings.Contains(body, `"model":{"name":"My Model","type":"LORA","nsfw":false,"poi":false,"mode":"Archived"},"files":[],"images":[{`) ||
		strings.Contains(body, `"downloadUrl"`) {
		t.Errorf("archived:\n%s", body)
	}
	w = newVersionWorld()
	w.row["model"] = strings.Replace(w.row["model"].(string), `"mode" : null`, `"mode" : "TakenDown"`, 1)
	_, body, err = serveVersion(t, w, VersionRequest{RedHost: true})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if !strings.Contains(body, `"images":[],"downloadUrl":"https://site.example.test/api/download/models/6001"}`) {
		t.Errorf("taken down:\n%s", body)
	}
}

// A weights-locked version lists no files and no download url, and the body never carries `flags`.
func TestServeModelVersionWeightsLocked(t *testing.T) {
	for _, flags := range []int64{0, weightsLockedFlag} {
		w := newVersionWorld()
		w.row["flags"] = flags
		_, body, err := serveVersion(t, w, VersionRequest{RedHost: true})
		if err != nil {
			t.Fatalf("serve: %v (%s)", err, reason(err))
		}
		locked := flags != 0
		if strings.Contains(body, `"files":[]`) != locked || strings.Contains(body, `"downloadUrl"`) == locked {
			t.Errorf("flags %d:\n%s", flags, body)
		}
		if strings.Contains(body, `"flags"`) {
			t.Errorf("flags %d: the body carries flags:\n%s", flags, body)
		}
	}
}

// A minor or SFW-only model's showcase is held to its gallery level (here the model's limit, PG|PG-13,
// with a `none` gallery settings entry): the R image is left out.
func TestServeModelVersionHeldShowcase(t *testing.T) {
	w := newVersionWorld()
	w.images[1][4] = int32(4)
	w.row["model"] = strings.Replace(w.row["model"].(string), `"sfwOnly" : false`, `"sfwOnly" : true`, 1)
	w.raw = map[string]string{hydrate.GallerySettingsKey("", 5001): `{"none":true}`}
	_, body, err := serveVersion(t, w, VersionRequest{RedHost: true})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	if strings.Contains(body, "/u2/") || !strings.Contains(body, "/u1/") {
		t.Errorf("held showcase:\n%s", body)
	}
}

func TestVersionAir(t *testing.T) {
	fv := func(id int, typ, vis string) fileView {
		return fileView{id: id, typ: typ, vis: vis, metadata: superjson.Object{}}
	}
	for _, c := range []struct {
		name      string
		modelType string
		files     []fileView
		want      string
	}{
		{"model type", "LORA", []fileView{fv(1, "Model", "Public")}, "urn:air:sdxl:lora:civitai:5@6"},
		{"no files", "Checkpoint", nil, "urn:air:sdxl:checkpoint:civitai:5@6"},
		{"a diffusion model file overrides", "Checkpoint", []fileView{fv(2, "Diffusion Model", "Public")}, "urn:air:sdxl:diffusionmodel:civitai:5@6"},
		// The Public pool wins: the private diffusion model is not the generation file.
		{"public files first", "Checkpoint", []fileView{fv(2, "Diffusion Model", "Private"), fv(3, "Model", "Public")}, "urn:air:sdxl:checkpoint:civitai:5@6"},
		// No Public file: every file is the pool.
		{"private only", "Checkpoint", []fileView{fv(2, "Diffusion Model", "Private")}, "urn:air:sdxl:diffusionmodel:civitai:5@6"},
		{"a type with no segment", "Wildcards", []fileView{fv(1, "Model", "Public")}, "urn:air:sdxl:unknown:civitai:5@6"},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := versionAir("SDXL 1.0", c.modelType, 5, 6, c.files)
			if err != nil || got != c.want {
				t.Errorf("got %q, %v; want %q", got, err, c.want)
			}
		})
	}
	if _, err := versionAir("nope", "LORA", 5, 6, nil); !errors.Is(err, errVersionAir) && reason(err) != "v1-model-versions-air" {
		t.Errorf("unknown base model: %v", err)
	}
}
