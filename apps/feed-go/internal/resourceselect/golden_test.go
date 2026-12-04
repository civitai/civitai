package resourceselect

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// goldenDir holds Node's answers (testdata/golden/gen-resource-select.mjs; the server package's
// TestResourceSelectGolden runs them through the public route). Here they run through Serve itself, so
// this package's own tests cover the paths the route reaches.
const goldenDir = "../../testdata/golden/resource-select"

type goldenFixture struct {
	Name    string `json:"name"`
	Request struct {
		Input    string `json:"input"`
		ViewerID *int   `json:"viewerId"`
	} `json:"request"`
	Official []struct {
		ID   int    `json:"id"`
		Type string `json:"type"`
	} `json:"official"`
	Bookmarks *struct {
		CollectionID int   `json:"collectionId"`
		ModelIDs     []int `json:"modelIds"`
	} `json:"bookmarks"`
	Expect struct {
		Search        map[string]any `json:"search"`
		MeiliResponse string         `json:"meiliResponse"`
		SuperjsonBody string         `json:"superjsonBody"`
	} `json:"expect"`
}

// recordingSearch answers with one response and records the body it was sent.
type recordingSearch struct {
	resp string
	body []byte
}

func (s *recordingSearch) SearchRaw(_ context.Context, _ string, body []byte) ([]byte, error) {
	s.body = body
	return []byte(s.resp), nil
}

// Each fixture's input, parsed and served here, sends Node's search request and answers Node's value.
func TestServeGolden(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join(goldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	// Positive control: the fixtures are there.
	if len(paths) < 7 {
		t.Fatalf("%d fixtures in %s, want at least 7", len(paths), goldenDir)
	}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this module's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx goldenFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		t.Run(fx.Name, func(t *testing.T) {
			var env struct {
				JSON map[string]any `json:"json"`
			}
			d := json.NewDecoder(strings.NewReader(fx.Request.Input))
			d.UseNumber()
			if err := d.Decode(&env); err != nil {
				t.Fatal(err)
			}
			in, err := Parse(env.JSON)
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			official := make([]hydrate.OfficialModel, 0, len(fx.Official))
			for _, m := range fx.Official {
				official = append(official, hydrate.OfficialModel{ID: m.ID, Type: m.Type})
			}
			search := &recordingSearch{resp: fx.Expect.MeiliResponse}
			db := &testkit.DB{Routes: []testkit.Route{
				{Match: `FROM "Collection"`, Rows: func([]any) (*testkit.Rows, error) {
					r := testkit.NewRows([]string{"id", "type"})
					if fx.Bookmarks != nil {
						r.Data = append(r.Data, []any{fx.Bookmarks.CollectionID, "Model"})
					}
					return r, nil
				}},
				{Match: `FROM "CollectionItem"`, Rows: func([]any) (*testkit.Rows, error) {
					r := testkit.NewRows([]string{"modelId"})
					if fx.Bookmarks != nil {
						for _, id := range fx.Bookmarks.ModelIDs {
							r.Data = append(r.Data, []any{id})
						}
					}
					return r, nil
				}},
			}}
			viewer := 0
			if fx.Request.ViewerID != nil {
				viewer = *fx.Request.ViewerID
			}
			deps := &Deps{
				Replica:          db,
				Search:           search,
				Official:         func(context.Context) ([]hydrate.OfficialModel, error) { return official, nil },
				CoverageNext:     true,
				LoadingOpenToAll: true,
			}
			v, err := Serve(context.Background(), deps, Request{Input: in, ViewerID: viewer})
			if err != nil {
				t.Fatalf("serve: %v", err)
			}
			var sent map[string]any
			if err := json.Unmarshal(search.body, &sent); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(sent, fx.Expect.Search) {
				t.Errorf("search request\n got %v\nwant Node's %v", sent, fx.Expect.Search)
			}
			body, err := superjson.Serialize(v)
			if err != nil {
				t.Fatal(err)
			}
			if got := `{"result":{"data":` + string(body) + `}}`; got != fx.Expect.SuperjsonBody {
				t.Errorf("body\n got %s\nwant %s", got, fx.Expect.SuperjsonBody)
			}
		})
	}
}
