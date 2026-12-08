package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/resourceselect"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// resourceSelectGoldenDir holds Node's answers to model.getResourceSelect and the search request it
// sends, written by testdata/golden/gen-resource-select.mjs and checked against the running service by
// src/server/services/__tests__/resource-select.feed-go-golden.test.ts.
const resourceSelectGoldenDir = "../../testdata/golden/resource-select"

type resourceSelectFixture struct {
	Name    string `json:"name"`
	Request struct {
		Input    string `json:"input"`
		ViewerID *int   `json:"viewerId"`
	} `json:"request"`
	Official []struct {
		ID   int    `json:"id"`
		Type string `json:"type"`
	} `json:"official"`
	// Bookmarks is the liked tab's viewer's Model bookmark collection and its items (nil: none read).
	Bookmarks *struct {
		CollectionID int   `json:"collectionId"`
		ModelIDs     []int `json:"modelIds"`
	} `json:"bookmarks"`
	// Pin is officialPinRecordsCache's entries a pinned first page reads (nil: none).
	Pin *struct {
		Key     string `json:"key"`
		Entries []struct {
			ID     int    `json:"id"`
			Packed string `json:"packed"`
		} `json:"entries"`
	} `json:"pin"`
	Expect struct {
		Search        map[string]any `json:"search"`
		MeiliResponse string         `json:"meiliResponse"`
		SuperjsonBody string         `json:"superjsonBody"`
		DevalueBody   string         `json:"devalueBody"`
	} `json:"expect"`
}

func loadResourceSelectFixtures(t *testing.T) []resourceSelectFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(resourceSelectGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]resourceSelectFixture, 0, len(paths))
	lookups, pinned := 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx resourceSelectFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if strings.Contains(fx.Request.Input, `"lookup"`) {
			lookups++
		}
		if fx.Pin != nil {
			pinned++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, a lookup and pinned first pages among them.
	if len(out) < 9 || lookups < 1 || pinned < 2 {
		t.Fatalf("%d resource-select fixtures (%d lookups, %d pinned); want at least 9, 1 and 2", len(out), lookups, pinned)
	}
	return out
}

// fakeSearch answers every search with one response, recording each request body.
type fakeSearch struct {
	response string
	err      error
	mu       sync.Mutex
	bodies   []string
	indexes  []string
}

func (f *fakeSearch) SearchRaw(_ context.Context, index string, body []byte) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bodies = append(f.bodies, string(body))
	f.indexes = append(f.indexes, index)
	if f.err != nil {
		return nil, f.err
	}
	return []byte(f.response), nil
}

func resourceSelectServer(reg *prometheus.Registry, fx resourceSelectFixture) (*Server, *fakeSearch, *proxyRecorder) {
	official := make([]hydrate.OfficialModel, 0, len(fx.Official))
	for _, m := range fx.Official {
		official = append(official, hydrate.OfficialModel{ID: m.ID, Type: m.Type})
	}
	search := &fakeSearch{response: fx.Expect.MeiliResponse}
	// The bookmark reads (getUserBookmarkedModels' statements), answered from the fixture.
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Collection"`, Rows: func([]any) (*testkit.Rows, error) {
			r := testkit.NewRows([]string{"id", "type"})
			if fx.Bookmarks != nil {
				r.Data = append(r.Data, []any{fx.Bookmarks.CollectionID, "Model"})
			}
			return r, nil
		}},
		{Match: `FROM "CollectionItem"`, Rows: func(args []any) (*testkit.Rows, error) {
			r := testkit.NewRows([]string{"modelId"})
			if fx.Bookmarks != nil && args[0] == fx.Bookmarks.CollectionID {
				for _, id := range fx.Bookmarks.ModelIDs {
					r.Data = append(r.Data, []any{id})
				}
			}
			return r, nil
		}},
	}}
	// officialPinRecordsCache, holding the fixture's entries (the bytes Node's cache writes).
	rdb := testkit.NewRedis()
	if fx.Pin != nil {
		for _, e := range fx.Pin.Entries {
			b, err := base64.StdEncoding.DecodeString(e.Packed)
			if err != nil {
				panic(err)
			}
			rdb.SetString(fx.Pin.Key+":"+strconv.Itoa(e.ID), b)
		}
	}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		AllowedOrigins:      allowed,
		Fallback:            up,
		Resolver:            &auth.Resolver{},
		ServeResourceSelect: true,
		WriteDevalue:        true,
		ResourceSelect: &resourceselect.Deps{
			Replica:          db,
			Search:           search,
			Official:         func(context.Context) ([]hydrate.OfficialModel, error) { return official, nil },
			CoverageNext:     true,
			LoadingOpenToAll: true,
			ServeOfficialPin: true,
			Pin:              &resourceselect.PackedPin{Redis: rdb},
		},
	}
	return s, search, up
}

func resourceSelectRequest(input string, viewerID *int, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureResourceSelect+"?input="+url.QueryEscape(input), nil)
	r.Host = "site.example"
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if viewerID != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: *viewerID, Username: "viewer"}, nil))
	}
	return r
}

// The public route sends Node's search request (the filter text exactly) and answers Node's bytes:
// superjson for every caller, devalue for a signed-in web client that reads it; a signed-out answer
// carries the public cache policy, a session's none. Nothing is proxied.
func TestResourceSelectGolden(t *testing.T) {
	for _, fx := range loadResourceSelectFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{{"superjson", nil, fx.Expect.SuperjsonBody}}
			if fx.Request.ViewerID != nil {
				formats = append(formats, struct {
					name    string
					headers map[string]string
					want    string
				}{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody})
			}
			for _, f := range formats {
				reg := prometheus.NewRegistry()
				s, search, up := resourceSelectServer(reg, fx)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, resourceSelectRequest(fx.Request.Input, fx.Request.ViewerID, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q)", f.name, w.Code, w.Header().Get(ServedByHeader))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				if len(search.bodies) != 1 || search.indexes[0] != resourceselect.Index {
					t.Fatalf("%s: %d searches (%v), want one on %s", f.name, len(search.bodies), search.indexes, resourceselect.Index)
				}
				var sent map[string]any
				if err := json.Unmarshal([]byte(search.bodies[0]), &sent); err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(sent, fx.Expect.Search) {
					t.Errorf("%s search request\n got %v\nwant Node's %v", f.name, sent, fx.Expect.Search)
				}
				cc := w.Header().Get("Cache-Control")
				if public := strings.HasPrefix(cc, "public"); public != (fx.Request.ViewerID == nil) {
					t.Errorf("%s: Cache-Control %q; public only for a signed-out answer", f.name, cc)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
			}
		})
	}
}
