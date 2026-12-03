package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The churn check's index reads carry FEED_GO_SEARCH_METADATA_API_KEY when it is set, and the search
// calls' own key when it is not; the search calls keep their key either way, and with the switch off
// (or no backend) there is no reader at all.
func TestSearchIndexStamper(t *testing.T) {
	var mu sync.Mutex
	auth := map[string]string{} // path -> the last Authorization header seen on it
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		auth[r.URL.Path] = r.Header.Get("Authorization")
		mu.Unlock()
		_, _ = io.WriteString(w, `{"uid":"tools_v2","updatedAt":"2026-11-30T02:00:00.1Z","primaryKey":"id"}`)
	}))
	defer srv.Close()
	seen := func(path string) string {
		mu.Lock()
		defer mu.Unlock()
		return auth[path]
	}

	cases := []struct {
		name     string
		facet    bool
		metaKey  string
		wantNil  bool
		wantAuth string
	}{
		{"own key", true, "k-meta-7", false, "Bearer k-meta-7"},
		{"no own key: the search key", true, "", false, "Bearer k-query-3"},
		{"switch off", false, "k-meta-7", true, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			query, err := sitesearch.NewClient(srv.URL, "k-query-3", sitesearch.ClientOptions{})
			if err != nil {
				t.Fatal(err)
			}
			sc := config.SiteSearch{Host: srv.URL, APIKey: "k-query-3", ParityFacetCounts: tc.facet, MetadataAPIKey: tc.metaKey}
			st, err := searchIndexStamper(sc, query, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantNil {
				if st != nil {
					t.Fatalf("reader %T with the switch off, want none", st)
				}
				return
			}
			if st == nil {
				t.Fatal("no reader with the switch on")
			}
			at, err := st.IndexUpdatedAt(context.Background(), "tools_v2")
			if err != nil || at != "2026-11-30T02:00:00.1Z" {
				t.Fatalf("IndexUpdatedAt = %q, %v", at, err)
			}
			if got := seen("/indexes/tools_v2"); got != tc.wantAuth {
				t.Fatalf("index read carried %q, want %q", got, tc.wantAuth)
			}
		})
	}

	// No backend configured: no reader, whatever the key.
	if st, err := searchIndexStamper(config.SiteSearch{ParityFacetCounts: true, MetadataAPIKey: "k-meta-7"}, nil, nil); err != nil || st != nil {
		t.Fatalf("no backend: reader %v, err %v; want none", st, err)
	}
}

// FEED_GO_SEARCH_METADATA_API_KEY is read as given, a blank value as unset, and SEARCH_TOKEN_API_KEY /
// SEARCH_API_KEY stay the search calls' key.
func TestLoadSiteSearchMetadataKey(t *testing.T) {
	t.Setenv("SEARCH_TOKEN_API_KEY", "k-query-3")
	for _, tc := range []struct{ env, want string }{
		{"k-meta-7", "k-meta-7"},
		{"  k-meta-7\n", "k-meta-7"},
		{"   ", ""},
		{"", ""},
	} {
		t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY", tc.env)
		c := config.LoadSiteSearch()
		if c.MetadataAPIKey != tc.want || c.APIKey != "k-query-3" {
			t.Errorf("env %q: metadata key %q, search key %q; want %q, %q", tc.env, c.MetadataAPIKey, c.APIKey, tc.want, "k-query-3")
		}
	}
}

// Each search client main builds takes its next key from the environment: SEARCH_API_KEY_NEXT for the
// models text search, SEARCH_TOKEN_API_KEY_NEXT for the site search, FEED_GO_SEARCH_METADATA_API_KEY_NEXT
// for the churn check's index reads. A backend that knows only the next keys answers each after one
// resend.
func TestSearchClientsTakeNextKeysFromEnv(t *testing.T) {
	var mu sync.Mutex
	var keys []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		mu.Lock()
		keys = append(keys, key)
		mu.Unlock()
		switch {
		case !strings.HasSuffix(key, "-new"):
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"message":"The provided API key is invalid.","code":"invalid_api_key"}`)
		case r.Method == http.MethodGet:
			_, _ = io.WriteString(w, `{"uid":"tools_v2","updatedAt":"2026-11-30T02:00:00.1Z"}`)
		case strings.HasPrefix(r.URL.Path, "/indexes/"):
			_, _ = io.WriteString(w, `{"hits":[{"id":7}]}`)
		default:
			_, _ = io.WriteString(w, `{"results":[]}`)
		}
	}))
	defer srv.Close()
	t.Setenv("SEARCH_HOST", srv.URL)
	t.Setenv("SEARCH_API_KEY", "m-old")
	t.Setenv("SEARCH_API_KEY_NEXT", "m-new")
	t.Setenv("NEXT_PUBLIC_SEARCH_HOST", srv.URL)
	t.Setenv("SEARCH_TOKEN_API_KEY", "s-old")
	t.Setenv("SEARCH_TOKEN_API_KEY_NEXT", "s-new")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY", "x-old")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY_NEXT", "x-new")
	t.Setenv("FEED_GO_SEARCH_PARITY_FACET_COUNTS", "true")
	ctx := context.Background()

	mcl, err := newModelSearchClient(config.LoadV1Models(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if ids, err := mcl.SearchModelIDs(ctx, v1models.SearchRequest{Index: v1models.ModelsSearchIndex, Query: "x", Limit: 3}); err != nil || !slices.Equal(ids, []int{7}) {
		t.Fatalf("model search: %v, %v", ids, err)
	}
	sc := config.LoadSiteSearch()
	cl, err := newSiteSearchClient(sc, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := cl.Post(ctx, "/multi-search", []byte(`{"queries":[]}`)); err != nil || res.Status != http.StatusOK {
		t.Fatalf("site search: %v, %v", res, err)
	}
	st, err := searchIndexStamper(sc, cl, nil)
	if err != nil || st == nil {
		t.Fatalf("stamper %v, %v", st, err)
	}
	if _, err := st.IndexUpdatedAt(ctx, "tools_v2"); err != nil {
		t.Fatalf("index read: %v", err)
	}
	if want := []string{"m-old", "m-new", "s-old", "s-new", "x-old", "x-new"}; !slices.Equal(keys, want) {
		t.Fatalf("keys sent %v, want %v", keys, want)
	}
}

// The site search's next key follows its key: SEARCH_TOKEN_API_KEY_NEXT with SEARCH_TOKEN_API_KEY set
// (even empty), else SEARCH_API_KEY_NEXT; FEED_GO_SEARCH_METADATA_API_KEY_NEXT is read trimmed.
func TestLoadSiteSearchNextKeys(t *testing.T) {
	t.Setenv("SEARCH_API_KEY_NEXT", "api-next")
	t.Setenv("SEARCH_TOKEN_API_KEY_NEXT", "token-next")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY_NEXT", " meta-next\n")
	t.Setenv("SEARCH_TOKEN_API_KEY", "token")
	if c := config.LoadSiteSearch(); c.APIKeyNext != "token-next" || c.MetadataAPIKeyNext != "meta-next" {
		t.Fatalf("with a token key: next %q, metadata next %q", c.APIKeyNext, c.MetadataAPIKeyNext)
	}
	t.Setenv("SEARCH_TOKEN_API_KEY", "")
	if c := config.LoadSiteSearch(); c.APIKeyNext != "token-next" {
		t.Fatalf("with an empty token key: next %q, want the token key's", c.APIKeyNext)
	}
	if err := os.Unsetenv("SEARCH_TOKEN_API_KEY"); err != nil {
		t.Fatal(err)
	}
	if c := config.LoadSiteSearch(); c.APIKeyNext != "api-next" {
		t.Fatalf("with no token key: next %q, want SEARCH_API_KEY_NEXT", c.APIKeyNext)
	}
}
