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
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// Each search client main builds takes its next key from the environment: SEARCH_API_KEY_NEXT for the
// models text search, SEARCH_TOKEN_API_KEY_NEXT for the site search. A backend that knows only the next
// keys answers each after one resend.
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
	ctx := context.Background()

	mcl, err := newModelSearchClient(config.LoadV1Models(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if ids, err := mcl.SearchModelIDs(ctx, v1models.SearchRequest{Index: v1models.ModelsSearchIndex, Query: "x", Limit: 3}); err != nil || !slices.Equal(ids, []int{7}) {
		t.Fatalf("model search: %v, %v", ids, err)
	}
	cl, err := newSiteSearchClient(config.LoadSiteSearch(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := cl.Post(ctx, "/multi-search", []byte(`{"queries":[]}`)); err != nil || res.Status != http.StatusOK {
		t.Fatalf("site search: %v, %v", res, err)
	}
	if want := []string{"m-old", "m-new", "s-old", "s-new"}; !slices.Equal(keys, want) {
		t.Fatalf("keys sent %v, want %v", keys, want)
	}
}

// The site search's next key follows its key: SEARCH_TOKEN_API_KEY_NEXT with SEARCH_TOKEN_API_KEY set
// (even empty), else SEARCH_API_KEY_NEXT.
func TestLoadSiteSearchNextKeys(t *testing.T) {
	t.Setenv("SEARCH_API_KEY_NEXT", "api-next")
	t.Setenv("SEARCH_TOKEN_API_KEY_NEXT", "token-next")
	t.Setenv("SEARCH_TOKEN_API_KEY", "token")
	if c := config.LoadSiteSearch(); c.APIKeyNext != "token-next" {
		t.Fatalf("with a token key: next %q, want the token key's", c.APIKeyNext)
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
