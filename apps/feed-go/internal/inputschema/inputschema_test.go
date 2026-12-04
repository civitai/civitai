package inputschema

import (
	"strings"
	"testing"
)

func TestEmbeddedSchemas(t *testing.T) {
	s := Get(InfiniteImages)
	for _, k := range []string{"limit", "cursor", "include", "withMeta"} {
		if !s.Has(k) {
			t.Errorf("getInfiniteImagesSchema has no %q", k)
		}
	}
	if s.Has("authed") || s.Has("direction") {
		t.Error("a tRPC client key is listed as a schema key")
	}
	if got := s.DefaultInt("limit"); got != 100 {
		t.Errorf("limit default = %d, want 100", got)
	}
	if got := Get(AllModels).DefaultString("sort"); got != "Highest Rated" {
		t.Errorf("model sort default = %q", got)
	}
	if !Get(AllModels).Has("page") {
		t.Error("model.getAll's router-added `page` is missing")
	}
	if got := Get(ImagesEndpoint).DefaultString("period"); got != "AllTime" {
		t.Errorf("v1 period default = %q", got)
	}
}

func TestUnknown(t *testing.T) {
	s := &Schema{name: "x", keys: map[string]bool{"a": true, "b": true}}
	if k, ok := s.Unknown([]string{"b", "a"}, nil); ok {
		t.Errorf("schema keys only: unknown %q", k)
	}
	if k, ok := s.Unknown([]string{"z", "a", "c", "t"}, map[string]bool{"t": true}); !ok || k != "c" {
		t.Errorf("Unknown = %q %v, want the first unknown in sorted order (c), the extra key allowed", k, ok)
	}
	if _, ok := s.Unknown(nil, nil); ok {
		t.Error("no keys: unknown")
	}
}

func TestMissingDefaultPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("a missing default did not panic")
		}
	}()
	Get(ImagesEndpoint).DefaultInt("limit") // numericString's preprocess hides it from the projection
}

// A default of another type panics too (decoding it into the asked type fails), so a regenerated file
// whose default changed type stops the service at startup instead of serving a zero value.
func TestWrongTypeDefaultPanics(t *testing.T) {
	defer func() {
		r := recover()
		if r == nil {
			t.Fatal("a string default read as an int did not panic")
		}
		if msg, _ := r.(string); !strings.Contains(msg, `default for "sort": json:`) {
			t.Fatalf("panic %v, want the decode failure for sort", r)
		}
	}()
	Get(AllModels).DefaultInt("sort")
}

func TestUnknownSchemaPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("an unknown schema name did not panic")
		}
	}()
	Get("noSuchSchema")
}

// imagesEndpointSchema's `baseModels` is commaDelimitedEnumArray([...baseModels])
// (src/server/schema/images-endpoint.schema.ts): its values are the base model record names
// (packages/civitai-shared/src/basemodel.constants.ts `baseModels`), not the ecosystem keys, and a key
// that parses to no enum array lists none.
func TestItemEnum(t *testing.T) {
	bm := Get(ImagesEndpoint).ItemEnum("baseModels")
	for _, name := range []string{"SDXL 1.0", "Pony", "Flux.1 D", "SD 1.5"} {
		if !bm[name] {
			t.Errorf("baseModels has no %q", name)
		}
	}
	// Ecosystem keys, a lowercased record name and the empty string are not base model names.
	for _, name := range []string{"SDXL", "sdxl 1.0", "", "Not A Base Model"} {
		if bm[name] {
			t.Errorf("baseModels holds %q", name)
		}
	}
	defer func() {
		if recover() == nil {
			t.Fatal("a key with no enum values did not panic")
		}
	}()
	Get(ImagesEndpoint).ItemEnum("tags") // commaDelimitedNumberArray: numbers, no enum
}

// The /api/v1/images issue projection (scripts/feed-go-input-schemas.ts) is embedded: the schema's
// key order, a repeated-key issue per scalar key (none for the array keys), the rejected-string
// issues and baseModels' element issue at index 0. A file without it, or not JSON, is refused.
func TestImagesIssues(t *testing.T) {
	is := GetImagesIssues()
	if len(is.Order) < 21 || is.Order[0] != "limit" || is.Order[len(is.Order)-1] != "withTags" {
		t.Errorf("order %v", is.Order)
	}
	for _, k := range []string{"limit", "sort", "withMeta", "cursor"} {
		if !strings.Contains(string(is.Repeated[k]), `"`+k+`"`) {
			t.Errorf("repeated %s: %s", k, is.Repeated[k])
		}
	}
	for _, k := range []string{"tags", "ids", "baseModels"} {
		if _, ok := is.Repeated[k]; ok {
			t.Errorf("an array key %s has a repeated-key issue", k)
		}
	}
	if !strings.Contains(string(is.Invalid["sort"]), `"Most Reactions"`) || !strings.Contains(string(is.Invalid["nsfw"]), "invalid_union") {
		t.Errorf("invalid sort %s / nsfw %s", is.Invalid["sort"], is.Invalid["nsfw"])
	}
	if !strings.Contains(strings.Join(strings.Fields(string(is.Item["baseModels"])), ""), `"path":["baseModels",0]`) {
		t.Errorf("baseModels item %s", is.Item["baseModels"])
	}
	for _, bad := range []string{`not json`, `{}`, `{"imagesEndpointIssues":{"order":[]}}`} {
		if _, err := decodeImagesIssues([]byte(bad)); err == nil {
			t.Errorf("%s: no error", bad)
		}
	}
}
