package v1models

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// GET /api/v1/model-versions/[id] in and out of a restricted region, held to
// testdata/golden/v1-model-versions/region-etag.json (`region`). Each case's `expect` is the REAL
// Node handler's answer under its real MixedAuthEndpoint, measured and required by the app's
// src/tests/api/v1/model-versions/region-etag-golden.test.ts until that handler's deletion (DESIGN.md
// §20.8; a frozen record since). Never derived from this port: when a case
// fails here, the port is wrong. Red on the base for every restricted case: the port handed each back
// (`v1-model-versions-region`).

type regionGolden struct {
	Now    string `json:"now"`
	Region struct {
		VersionID int                `json:"versionId"`
		ModelID   int                `json:"modelId"`
		Cases     []regionGoldenCase `json:"cases"`
	} `json:"region"`
}

type regionGoldenCase struct {
	Name             string `json:"name"`
	Restricted       bool   `json:"restricted"`
	Found            bool   `json:"found"`
	Poi              bool   `json:"poi"`
	NoFiles          bool   `json:"noFiles"`
	VersionNsfwLevel int    `json:"versionNsfwLevel"`
	Model            struct {
		Name            string  `json:"name"`
		SfwName         *string `json:"sfwName"`
		Nsfw            bool    `json:"nsfw"`
		NsfwLevel       int     `json:"nsfwLevel"`
		SfwCoverImageID *int    `json:"sfwCoverImageId"`
	} `json:"model"`
	ImageLevels []int `json:"imageLevels"`
	Expect      struct {
		Status       int             `json:"status"`
		CacheControl string          `json:"cacheControl"`
		Level        int             `json:"level"`
		Body         json.RawMessage `json:"body"`
		ModelName    string          `json:"modelName"`
		Description  *string         `json:"description"`
		ImageLevels  []int           `json:"imageLevels"`
		FileNames    []string        `json:"fileNames"`
	} `json:"expect"`
}

func loadRegionGolden(t *testing.T) *regionGolden {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden", "v1-model-versions", "region-etag.json"))
	if err != nil {
		t.Fatal(err)
	}
	var g regionGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	return &g
}

// world is newVersionWorld holding the case's version, model, face and showcase, as the Node test's
// mocks hold them: one Public file named by an override (so the file face shows), no linked VAE.
func (c *regionGoldenCase) world(t *testing.T) *versionWorld {
	t.Helper()
	w := newVersionWorld()
	w.byLevel = true
	if !c.Found {
		w.row = nil
		return w
	}
	jsonOf := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	w.row["nsfwLevel"] = int32(c.VersionNsfwLevel) //nolint:gosec // G115: a fixture level (5 bits)
	w.row["vaeId"] = nil
	w.row["files"] = `[]`
	if !c.NoFiles {
		w.row["files"] = `[{"id" : 7001, "url" : "s3://bucket/a", "sizeKB" : 1024.5, "name" : "model.safetensors", ` +
			`"overrideName" : "custom.safetensors", "type" : "Model", "visibility" : "Public", ` +
			`"metadata" : {"fp": "fp16", "size": "pruned", "format": "SafeTensor"}, "pickleScanResult" : "Success", ` +
			`"pickleScanMessage" : null, "virusScanResult" : "Success", "virusScanMessage" : null, "scannedAt" : null, ` +
			`"modelVersionId" : 6001, "hashes" : [{"type" : "SHA256", "hash" : "ABC"}]}]`
	}
	w.row["model"] = jsonOf(map[string]any{
		"name": c.Model.Name, "sfwName": c.Model.SfwName, "type": "LORA", "nsfw": c.Model.Nsfw, "poi": c.Poi,
		"mode": nil, "availability": "Public", "userId": 1001, "minor": false, "sfwOnly": false,
	})
	w.row["faceRow"] = jsonOf(map[string]any{"nsfwLevel": c.Model.NsfwLevel, "sfwCoverImageId": c.Model.SfwCoverImageID, "comFaceRemoved": nil})
	w.images = nil
	cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
	for i, lvl := range c.ImageLevels {
		id := 8001 + i
		//nolint:gosec // G115: fixture ids and 5-bit levels
		w.images = append(w.images, []any{int32(id), int32(1001), nil, "u" + strconv.Itoa(i), int32(lvl), int32(1), int32(1), nil, "image", nil,
			false, false, int32(6001), nil, "Public", false, false, false, nil})
		w.entries[hydrate.KeyTagIDs+":"+strconv.Itoa(id)] = append(meta("imageId", int64(id), "tags", []any{}), cached)
	}
	return w
}

func TestServeModelVersionRegionGolden(t *testing.T) {
	g := loadRegionGolden(t)
	// Positive control: both regions, a .com face served, and the three 404 shapes (the region's
	// no-store one, the wrapper's public one, and its `Missing model file`), so a port that answers one
	// way cannot pass.
	restricted, comFace := map[bool]bool{}, false
	shapes := map[string]bool{}
	for _, c := range g.Region.Cases {
		restricted[c.Restricted] = true
		if c.Expect.Status == 200 && c.Expect.ModelName != c.Model.Name {
			comFace = true
		}
		shapes[c.Expect.CacheControl+" "+string(c.Expect.Body)] = true
	}
	if len(g.Region.Cases) != 12 || len(restricted) != 2 || !comFace || len(shapes) < 5 {
		t.Fatalf("fixture: %d cases, regions %v, .com face %v, %d shapes", len(g.Region.Cases), restricted, comFace, len(shapes))
	}
	for _, c := range g.Region.Cases {
		t.Run(c.Name, func(t *testing.T) {
			w := c.world(t)
			// A poi version asks for the viewer: decided here (no one), as the Node test's signed-out caller.
			ans, body, err := serveVersion(t, w, VersionRequest{ID: strconv.Itoa(g.Region.VersionID), RedHost: true,
				RegionRestricted: c.Restricted, ServeRegion: true, DecideViewer: c.Poi})
			if err != nil {
				t.Fatalf("handed back %v (%s); Node answers %d", err, reason(err), c.Expect.Status)
			}
			status := 200
			if ans.NotFound {
				status = 404
			}
			cc := ""
			for _, h := range ResponseHeaders(HeaderInput{NoStore: ans.NoStore}, []byte(body)) {
				if h.Name == "Cache-Control" {
					cc = h.Value
				}
			}
			if status != c.Expect.Status || cc != c.Expect.CacheControl {
				t.Fatalf("status %d Cache-Control %q, want %d %q (body %s)", status, cc, c.Expect.Status, c.Expect.CacheControl, body)
			}
			if len(w.levels) != 1 || w.levels[0] != c.Expect.Level {
				t.Errorf("statement levels %v, want [%d]", w.levels, c.Expect.Level)
			}
			if status == 404 {
				var want bytes.Buffer
				if err := json.Compact(&want, c.Expect.Body); err != nil {
					t.Fatal(err)
				}
				if body != want.String() {
					t.Errorf("body %s, want %s", body, want.String())
				}
				return
			}
			var got struct {
				Description *string `json:"description"`
				Model       struct {
					Name string `json:"name"`
				} `json:"model"`
				Images []struct {
					NsfwLevel int `json:"nsfwLevel"`
				} `json:"images"`
				Files []struct {
					Name string `json:"name"`
				} `json:"files"`
			}
			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatal(err)
			}
			levels := []int{}
			for _, img := range got.Images {
				levels = append(levels, img.NsfwLevel)
			}
			names := []string{}
			for _, f := range got.Files {
				names = append(names, f.Name)
			}
			if got.Model.Name != c.Expect.ModelName || !reflect.DeepEqual(got.Description, c.Expect.Description) ||
				!reflect.DeepEqual(levels, c.Expect.ImageLevels) || !reflect.DeepEqual(names, c.Expect.FileNames) {
				t.Errorf("model %q description %v images %v files %v; want %q %v %v %v (body %s)", got.Model.Name, strOrNil(got.Description),
					levels, names, c.Expect.ModelName, strOrNil(c.Expect.Description), c.Expect.ImageLevels, c.Expect.FileNames, body)
			}
		})
	}
}

func strOrNil(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

// Without ServeRegion (FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG off) a restricted request is still
// handed back before any read: the switch's off state is the base's behaviour. Invariant guard.
func TestServeModelVersionRegionHandedBackWithoutTheSwitch(t *testing.T) {
	w := newVersionWorld()
	if _, _, err := serveVersion(t, w, VersionRequest{RedHost: true, RegionRestricted: true}); reason(err) != "v1-model-versions-region" {
		t.Fatalf("reason %q, want v1-model-versions-region", reason(err))
	}
	if calls := w.calls(); len(calls) != 0 {
		t.Fatalf("read %d statements before handing back", len(calls))
	}
}
