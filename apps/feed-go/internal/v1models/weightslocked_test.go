package v1models

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// A weights-locked version (ModelVersionFlag.WeightsLocked) lists no files and no download url, on
// the list and on `[id]`, as /api/v1/model-versions/{id} answers it.
func TestShapeVersionWeightsLocked(t *testing.T) {
	version := func(flags int64) superjson.Object {
		file := superjson.Object{
			{Key: "id", Val: int64(1)}, {Key: "name", Val: "a.safetensors"}, {Key: "type", Val: "Model"},
			{Key: "visibility", Val: "Public"}, {Key: "sizeKB", Val: 2.5}, {Key: "modelVersionId", Val: int64(9)},
			{Key: "metadata", Val: superjson.Object{{Key: "format", Val: "SafeTensor"}}},
			{Key: "hashes", Val: []any{superjson.Object{{Key: "type", Val: "SHA256"}, {Key: "hash", Val: "H7001"}}}},
		}
		return superjson.Object{
			{Key: "id", Val: int64(9)}, {Key: "name", Val: "v1"}, {Key: "status", Val: "Published"},
			{Key: "flags", Val: flags}, {Key: "files", Val: []any{file}},
		}
	}
	model := nameModel{name: "Model", typ: "Checkpoint"}
	face := fileFace{face: modelface.Own, stored: map[int]nameVersion{}}
	for _, detail := range []bool{false, true} {
		o := shapeOptions{detail: detail, downloadBase: "https://civitai.com"}
		shaped := func(flags int64) string {
			out, err := shapeVersion(version(flags), model, face, "", o)
			if err != nil {
				t.Fatal(err)
			}
			b, err := json.Marshal(out)
			if err != nil {
				t.Fatal(err)
			}
			return string(b)
		}
		if control := shaped(0); !strings.Contains(control, "H7001") || !strings.Contains(control, "/api/download/") {
			t.Fatalf("detail=%v: the unlocked control lost its file: %s", detail, control)
		}
		locked := shaped(weightsLockedFlag)
		for _, leak := range []string{"H7001", "a.safetensors", "/api/download/"} {
			if strings.Contains(locked, leak) {
				t.Errorf("detail=%v: a locked version carries %q: %s", detail, leak, locked)
			}
		}
	}
}
