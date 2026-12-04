package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// The request's filter keys an empty hydrate logs: only keys of the route's schema (sorted), never a
// value, and a key outside the schema (the client's own text) only counted.
func TestRequestFilterKeys(t *testing.T) {
	trpcReq := func(input string) *http.Request {
		return httptest.NewRequestWithContext(context.Background(), http.MethodGet,
			"/api/trpc/"+ProcedureInfinite+"?input="+url.QueryEscape(input), nil)
	}
	for _, c := range []struct {
		name     string
		endpoint string
		r        *http.Request
		keys     []string
		other    int
	}{
		{"tRPC input", EndpointInfinite, trpcReq(`{"json":{"sort":"Newest","limit":2,"browsingLevel":1,"secretSauce":"x"}}`),
			[]string{"browsingLevel", "limit", "sort"}, 1},
		{"as-posts input", EndpointAsPosts, trpcReq(`{"json":{"modelVersionId":9,"username":"someone"}}`),
			[]string{"modelVersionId", "username"}, 0},
		{"an unreadable envelope", EndpointInfinite, trpcReq(`x`), nil, 0},
		{"REST query", EndpointV1Images, httptest.NewRequestWithContext(context.Background(), http.MethodGet,
			"/api/v1/images?username=someone&limit=2&zzz=1&token=k", nil), []string{"limit", "username"}, 2},
	} {
		keys, other := (&Server{}).requestFilterKeys(c.endpoint, c.r)
		if !reflect.DeepEqual(keys, c.keys) || other != c.other {
			t.Errorf("%s: keys %v other %d, want %v %d", c.name, keys, other, c.keys, c.other)
		}
	}
}

// An empty hydrate on a public feed route logs `empty_hydrate` with the endpoint, the schema keys, the
// count of other keys and the feed's id count, never a value; at most EmptyHydratePerMinute (6) lines
// per endpoint per minute, the next line carrying how many were dropped. Another route installs no hook.
func TestEmptyHydrateLog(t *testing.T) {
	var buf bytes.Buffer
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	s := &Server{Events: &EventLog{Log: slog.New(slog.NewJSONHandler(&buf, nil)), Now: func() time.Time { return now }}}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/images?username=secretname&limit=2&zzz=1", nil)
	ctx := s.withEmptyHydrateNote(context.Background(), EndpointV1Images, r)
	note := func(ids int) { feed.NoteEmptyHydrate(ctx, ids) } // as a feed page's empty hydrate reports
	for i := 0; i < 8; i++ {
		note(5)
	}
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 6 {
		t.Fatalf("%d lines in one minute, want 6:\n%s", len(lines), buf.String())
	}
	var first map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &first); err != nil {
		t.Fatal(err)
	}
	delete(first, "time")
	want := map[string]any{"level": "INFO", "msg": "empty_hydrate", "mode": "serve", "endpoint": "v1-images",
		"keys": "limit,username", "other_keys": float64(1), "ids": float64(5)}
	if !reflect.DeepEqual(first, want) {
		t.Fatalf("line %v, want %v", first, want)
	}
	if strings.Contains(buf.String(), "secretname") || strings.Contains(buf.String(), "zzz") {
		t.Fatalf("a value or an unknown key was written: %s", buf.String())
	}
	// A minute later the bucket refills, and the line counts the 2 dropped.
	buf.Reset()
	now = now.Add(time.Minute)
	note(5)
	if !strings.Contains(buf.String(), `"suppressed":2`) {
		t.Fatalf("after a minute: %s, want suppressed 2", buf.String())
	}
	// Model.getAll installs no hook: nothing is logged.
	buf.Reset()
	now = now.Add(time.Hour)
	feed.NoteEmptyHydrate(s.withEmptyHydrateNote(context.Background(), EndpointModelGetAll, r), 5)
	if buf.Len() != 0 {
		t.Fatalf("model-getall logged: %s", buf.String())
	}
}

// The hook reaches the compute: a serving compute on as-posts, image.getInfinite and /api/v1/images
// whose feed page hydrates empty (here: the compute reports one, as the feed's sites do) logs one
// empty_hydrate line with the request's schema keys; model.getAll's compute logs none.
func TestComputeServeCarriesTheEmptyHydrateNote(t *testing.T) {
	for _, c := range []struct {
		endpoint, target, keys string
		logged                 bool
	}{
		{EndpointAsPosts, "/api/trpc/" + Procedure + "?input=" + url.QueryEscape(`{"json":{"modelVersionId":9}}`), "modelVersionId", true},
		{EndpointInfinite, "/api/trpc/" + ProcedureInfinite + "?input=" + url.QueryEscape(`{"json":{"limit":2}}`), "limit", true},
		{EndpointV1Images, "/api/v1/images?limit=2&sort=Newest", "limit,sort", true},
		{EndpointModelGetAll, "/api/trpc/" + ProcedureModelGetAll + "?input=" + url.QueryEscape(`{"json":{"limit":2}}`), "", false},
	} {
		var buf bytes.Buffer
		s := &Server{Metrics: NewMetrics(prometheus.NewRegistry()), Log: quietLog(),
			Events: &EventLog{Log: slog.New(slog.NewJSONHandler(&buf, nil))}}
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, c.target, nil)
		_, err := s.computeServe(r, c.endpoint, func(ctx context.Context, _ *http.Request) (*computed, error) {
			feed.NoteEmptyHydrate(ctx, 3)
			return &computed{}, nil
		})
		if err != nil {
			t.Fatalf("%s: %v", c.endpoint, err)
		}
		got := buf.String()
		if !c.logged {
			if got != "" {
				t.Errorf("%s: logged %s", c.endpoint, got)
			}
			continue
		}
		if !strings.Contains(got, `"msg":"empty_hydrate"`) || !strings.Contains(got, `"endpoint":"`+c.endpoint+`"`) ||
			!strings.Contains(got, `"keys":"`+c.keys+`"`) || !strings.Contains(got, `"ids":3`) {
			t.Errorf("%s: %s, want one empty_hydrate line with keys %q and ids 3", c.endpoint, got, c.keys)
		}
	}
}
