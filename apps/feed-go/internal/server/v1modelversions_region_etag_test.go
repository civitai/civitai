package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG (DESIGN.md §37.2): the route answers a restricted region,
// an `etag` query and every conditional request instead of handing them back. The `etag` and
// `conditional` cases are held to testdata/golden/v1-model-versions/region-etag.json, whose expects are
// the REAL Node app's (measured by src/tests/api/v1/model-versions/region-etag-golden.test.ts until the
// handler's deletion, DESIGN.md §20.8: MixedAuthEndpoint over Next's parsed query and checkNotUpToDate;
// Node's http parser and Next's fresh; a frozen record since). Red on the base
// for every served case: each was handed back (`v1-model-versions-etag`, `-conditional`, `-region`),
// which the switch-off arms here still pin.

type regionEtagGolden struct {
	Now  string `json:"now"`
	Etag struct {
		Statement string `json:"statement"`
		Cases     []struct {
			Name   string          `json:"name"`
			Query  string          `json:"query"`
			Replay json.RawMessage `json:"replay"`
			Expect struct {
				Checked  bool    `json:"checked"`
				XExpires *string `json:"xExpires"`
			} `json:"expect"`
		} `json:"cases"`
	} `json:"etag"`
	Conditional struct {
		Etag  string `json:"etag"`
		Cases []struct {
			Name  string   `json:"name"`
			Lines []string `json:"lines"`
			Fresh bool     `json:"fresh"`
		} `json:"cases"`
	} `json:"conditional"`
}

func loadRegionEtagGolden(t *testing.T) *regionEtagGolden {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden", "v1-model-versions", "region-etag.json"))
	if err != nil {
		t.Fatal(err)
	}
	var g regionEtagGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	return &g
}

// replicationDB is the primary's replication status as a case states it: rows of replay_lsn (a JSON
// null is SQL NULL), or "error" for a failed read.
func replicationDB(t *testing.T, replay json.RawMessage) *testkit.DB {
	t.Helper()
	var failed string
	if json.Unmarshal(replay, &failed) == nil && failed == "error" {
		return &testkit.DB{Routes: []testkit.Route{{Match: "get_replication_status()", Rows: func([]any) (*testkit.Rows, error) {
			return nil, errors.New("replication status unavailable")
		}}}}
	}
	var lsns []*string
	if err := json.Unmarshal(replay, &lsns); err != nil {
		t.Fatal(err)
	}
	return &testkit.DB{Routes: []testkit.Route{{Match: "get_replication_status()", Rows: func([]any) (*testkit.Rows, error) {
		data := make([][]any, len(lsns))
		for i, l := range lsns {
			if l == nil {
				data[i] = []any{nil}
			} else {
				data[i] = []any{*l}
			}
		}
		return testkit.NewRows([]string{"replay_lsn"}, data...), nil
	}}}}
}

// regionEtagServer is the route with the switch as given, the port a stub answering versionBody.
func regionEtagServer(t *testing.T, on bool, primary v1models.Querier, now time.Time) (*Server, *[]v1models.VersionRequest) {
	t.Helper()
	var got []v1models.VersionRequest
	s := &Server{V1Models: &V1ModelsDeps{Deps: &v1models.Deps{}}, V1ModelVersionsServeRegionEtag: on, V1ModelVersionsPrimary: primary,
		v1ModelVersionsNow: func() time.Time { return now }}
	var mu sync.Mutex
	s.serveModelVersionFn = func(_ context.Context, _ *v1models.Deps, req v1models.VersionRequest) (*v1models.VersionAnswer, error) {
		mu.Lock()
		got = append(got, req)
		mu.Unlock()
		return &v1models.VersionAnswer{Body: versionBody, NoStore: req.RegionRestricted}, nil
	}
	return s, &got
}

func headerOf(c *computed, name string) *string {
	for _, h := range c.headers {
		if h.Name == name {
			v := h.Value
			return &v
		}
	}
	return nil
}

func TestV1ModelVersionsEtagGolden(t *testing.T) {
	g := loadRegionEtagGolden(t)
	now, err := time.Parse(time.RFC3339, g.Now)
	if err != nil {
		t.Fatal(err)
	}
	// Positive control: unchecked, checked without and with X-Expires.
	outcomes := map[[2]any]bool{}
	for _, c := range g.Etag.Cases {
		outcomes[[2]any{c.Expect.Checked, c.Expect.XExpires != nil}] = true
	}
	if len(g.Etag.Cases) != 20 || len(outcomes) != 3 {
		t.Fatalf("fixture: %d cases, %d outcomes; want 20 and 3", len(g.Etag.Cases), len(outcomes))
	}
	for _, c := range g.Etag.Cases {
		t.Run(c.Name, func(t *testing.T) {
			target := "/api/v1/model-versions/6001"
			if c.Query != "" {
				target += "?" + c.Query
			}
			db := replicationDB(t, c.Replay)
			s, got := regionEtagServer(t, true, db, now)
			req := mvRequest(target, nil)
			comp, err := s.computeV1ModelVersions(req.Context(), req)
			if err != nil {
				t.Fatalf("handed back %v (%s); Node answers it", err, fallback.Reason(err))
			}
			if len(*got) != 1 {
				t.Fatalf("port called %d times", len(*got))
			}
			checked := len(db.Calls) > 0
			for _, sql := range db.Calls {
				if sql != g.Etag.Statement {
					t.Errorf("the primary read %q, want the golden statement %q", sql, g.Etag.Statement)
				}
			}
			xe := headerOf(comp, "X-Expires")
			if checked != c.Expect.Checked || !equalPtr(xe, c.Expect.XExpires) {
				t.Errorf("checked %v X-Expires %v, want %v %v", checked, deref(xe), c.Expect.Checked, deref(c.Expect.XExpires))
			}

			// Off, a checked etag (or a query the strict decoder refuses) is handed back: the base.
			off, _ := regionEtagServer(t, false, db, now)
			_, err = off.computeV1ModelVersions(req.Context(), req)
			strictRefuses := strings.Contains(c.Query, "%zz") || strings.Contains(c.Query, "%E2%82")
			switch want := c.Expect.Checked || strictRefuses; {
			case want && fallback.Reason(err) != "v1-model-versions-etag":
				t.Errorf("switch off: reason %q, want v1-model-versions-etag", fallback.Reason(err))
			case !want && err != nil:
				t.Errorf("switch off: handed back %v, want served", err)
			}
		})
	}
}

func equalPtr(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func deref(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

// With the switch but no primary wired, an `etag` query is handed back as before (never answered
// without its check); a query with a raw byte outside ASCII is handed back whatever the switch.
func TestV1ModelVersionsEtagStillHandedBack(t *testing.T) {
	s, _ := regionEtagServer(t, true, nil, time.Now())
	for _, target := range []string{"/api/v1/model-versions/6001?etag=0%2F1", "/api/v1/model-versions/6001?x=\xe9"} {
		req := mvRequest("/api/v1/model-versions/6001", nil)
		req.URL.RawQuery = strings.SplitN(target, "?", 2)[1]
		if _, err := s.computeV1ModelVersions(req.Context(), req); fallback.Reason(err) != "v1-model-versions-etag" {
			t.Errorf("%q: reason %q, want v1-model-versions-etag", target, fallback.Reason(err))
		}
	}
}

// readRawRequest is the case's lines through Go's own request parser (the one http.Server runs), as
// the Node test sends them through Node's: each JSON character one byte.
func readRawRequest(t *testing.T, lines []string) *http.Request {
	t.Helper()
	raw := make([]byte, 0, 128)
	for _, r := range "GET /api/v1/model-versions/6001 HTTP/1.1\r\nHost: site.example.test\r\n" + strings.Join(lines, "\r\n") + "\r\n\r\n" {
		if r > 0xFF {
			t.Fatalf("line character %U is not one byte", r)
		}
		raw = append(raw, byte(r)) //nolint:gosec // G115: r <= 0xFF, checked above
	}
	req, err := http.ReadRequest(bufio.NewReader(strings.NewReader(string(raw))))
	if err != nil {
		t.Fatalf("Go's parser refused the request: %v", err)
	}
	return req
}

func TestV1ModelVersionsConditionalGolden(t *testing.T) {
	g := loadRegionEtagGolden(t)
	fresh := map[bool]int{}
	for _, c := range g.Conditional.Cases {
		fresh[c.Fresh]++
	}
	if len(g.Conditional.Cases) != 14 || len(fresh) != 2 {
		t.Fatalf("fixture: %d cases, outcomes %v", len(g.Conditional.Cases), fresh)
	}
	answer := &computed{headers: []v1models.Header{{Name: "ETag", Value: g.Conditional.Etag}}}
	for _, c := range g.Conditional.Cases {
		t.Run(c.Name, func(t *testing.T) {
			req := readRawRequest(t, c.Lines)
			s, _ := regionEtagServer(t, true, nil, time.Now())
			if _, err := s.computeV1ModelVersions(req.Context(), withHost(req)); err != nil {
				t.Fatalf("handed back %v (%s)", err, fallback.Reason(err))
			}
			if got := s.v1ModelVersionsNotModified(req, answer); got != c.Fresh {
				t.Errorf("304 %v, want Node's fresh %v", got, c.Fresh)
			}
			// Off: what ConditionalUnsupported refuses is handed back (the base), the rest decided alike.
			off, _ := regionEtagServer(t, false, nil, time.Now())
			_, err := off.computeV1ModelVersions(req.Context(), withHost(req))
			if v1models.ConditionalUnsupported(req.Header) {
				if fallback.Reason(err) != "v1-model-versions-conditional" {
					t.Errorf("switch off: reason %q, want v1-model-versions-conditional", fallback.Reason(err))
				}
			} else if err != nil || off.v1ModelVersionsNotModified(req, answer) != c.Fresh {
				t.Errorf("switch off: %v, 304 %v; want served, %v", err, off.v1ModelVersionsNotModified(req, answer), c.Fresh)
			}
		})
	}
}

// withHost is r as the public listener hands it over: ReadRequest leaves the URL host-less.
func withHost(r *http.Request) *http.Request {
	r.Host = "site.example.test"
	return r.WithContext(context.Background())
}

// A restricted region end to end: the region rule decides it, the port gets it with ServeRegion, and the
// answer is written with the handler's `private, no-store`; a conditional request carried on two
// If-None-Match lines gets the 304. Off, the port is not told to serve it, so it hands it back.
func TestServeV1ModelVersionsRestrictedRegion(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up := versionServer(t, reg, true, nil)
		s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{}}
		s.RegionRules = []browsing.RegionRule{{Region: "GB", Effective: time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)}}
		s.V1ModelVersionsServeRegionEtag = on
		var got []v1models.VersionRequest
		s.serveModelVersionFn = func(_ context.Context, _ *v1models.Deps, req v1models.VersionRequest) (*v1models.VersionAnswer, error) {
			got = append(got, req)
			return &v1models.VersionAnswer{Body: versionBody, NoStore: req.RegionRestricted}, nil
		}
		w := httptest.NewRecorder()
		s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", map[string]string{"cf-ipcountry": "GB"}))
		if !on {
			// The port, not this stub, hands it back without ServeRegion
			// (v1models.TestServeModelVersionRegionHandedBackWithoutTheSwitch).
			if len(got) != 1 || !got[0].RegionRestricted || got[0].ServeRegion {
				t.Fatalf("off: port handed %+v, want one restricted request without ServeRegion", got)
			}
			continue
		}
		if up.count() != 0 || w.Code != http.StatusOK || w.Header().Get("Cache-Control") != v1DetailCC {
			t.Fatalf("on: handed back %d, code %d, Cache-Control %q", up.count(), w.Code, w.Header().Get("Cache-Control"))
		}
		if len(got) != 1 || !got[0].RegionRestricted || !got[0].ServeRegion {
			t.Fatalf("port handed %+v, want one restricted request with ServeRegion", got)
		}
		req := v1Request("/api/v1/model-versions/42", map[string]string{"cf-ipcountry": "GB"})
		req.Header["If-None-Match"] = []string{`"other"`, v1DetailETag}
		w = httptest.NewRecorder()
		s.ServeV1ModelVersionsHTTP(w, req)
		if w.Code != http.StatusNotModified || w.Body.Len() != 0 || up.count() != 0 {
			t.Fatalf("two If-None-Match lines: code %d body %q, handed back %d", w.Code, w.Body.String(), up.count())
		}
	}
}

// blockingPrimary answers no query until its context ends (a primary that does not answer).
type blockingPrimary struct{}

func (blockingPrimary) Query(ctx context.Context, _ string, _ ...any) (pgx.Rows, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// The `etag` check has its own deadline, apart from the request's: a primary that does not answer
// within it is answered as Node's catch answers a failed check (X-Expires), counted `timeout`, and the
// request is not held for its budget; a failed read is counted `error`, an answered one `ok`. A
// permission problem (no EXECUTE on the function) is an `error` on every check.
func TestV1ModelVersionsEtagCheckOutcomes(t *testing.T) {
	now := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	failing := &testkit.DB{Routes: []testkit.Route{{Match: "get_replication_status()", Rows: func([]any) (*testkit.Rows, error) {
		return nil, errors.New("permission denied for function get_replication_status")
	}}}}
	current := &testkit.DB{Routes: []testkit.Route{{Match: "get_replication_status()", Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"replay_lsn"}, []any{"0/20"}), nil
	}}}}
	for _, c := range []struct {
		name     string
		primary  v1models.Querier
		outcome  string
		xExpires bool
	}{
		{"answered, current", current, v1models.ReplicationCheckOK, false},
		{"a refused read", failing, v1models.ReplicationCheckError, true},
		{"no answer within the check's deadline", blockingPrimary{}, v1models.ReplicationCheckTimeout, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, _ := regionEtagServer(t, true, c.primary, now)
			s.Metrics = NewMetrics(reg)
			s.v1ModelVersionsEtagTimeout = 50 * time.Millisecond
			// The request's own deadline is far later: only the check's can end the wait.
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			req := mvRequest("/api/v1/model-versions/6001?etag=0%2F10", nil).WithContext(ctx)
			start := time.Now()
			comp, err := s.computeV1ModelVersions(ctx, req)
			if err != nil {
				t.Fatalf("handed back %v", err)
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Fatalf("the check held the request %v", elapsed)
			}
			if xe := headerOf(comp, "X-Expires"); (xe != nil) != c.xExpires || (xe != nil && *xe != "2026-06-15T12:01:00.000Z") {
				t.Errorf("X-Expires %v, want present %v", deref(xe), c.xExpires)
			}
			for _, o := range v1models.ReplicationCheckOutcomes {
				want := 0.0
				if o == c.outcome {
					want = 1
				}
				v, _ := metricValue(t, reg, "feed_go_v1_model_versions_etag_checks_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": o})
				if v != want {
					t.Errorf("outcome %s = %v, want %v", o, v, want)
				}
			}
		})
	}
	if V1ModelVersionsEtagTimeout != 200*time.Millisecond {
		t.Fatalf("the check's deadline is %v, want the documented 200ms", V1ModelVersionsEtagTimeout)
	}
}

// feed_go_v1_model_versions_etag_checks_total is seeded at 0 on the route for every outcome.
func TestV1ModelVersionsEtagChecksSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, o := range v1models.ReplicationCheckOutcomes {
		v, found := metricValue(t, reg, "feed_go_v1_model_versions_etag_checks_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": o})
		if !found || v != 0 {
			t.Errorf("outcome %s: %v (found %v), want an exported 0", o, v, found)
		}
	}
}

// gatedReplication answers the replication statement once gate closes, counting reads.
type gatedReplication struct {
	gate  chan struct{}
	calls atomic.Int32
}

func (g *gatedReplication) Query(ctx context.Context, _ string, _ ...any) (pgx.Rows, error) {
	g.calls.Add(1)
	select {
	case <-g.gate:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return testkit.NewRows([]string{"replay_lsn"}, []any{"0/20"}), nil
}

// Concurrent `etag` requests share one primary read (the route's ReplicationStatus): whatever the
// callers send, the primary sees one read a window, and the counter tells the read (ok) from the
// checks it answered (cached).
func TestV1ModelVersionsEtagChecksShareOneRead(t *testing.T) {
	g := &gatedReplication{gate: make(chan struct{})}
	reg := prometheus.NewRegistry()
	s, _ := regionEtagServer(t, true, g, time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	s.Metrics = NewMetrics(reg)
	// The route's shared read as v1ModelVersionsReplicationStatus builds it, counting the checks that
	// wait on the read in flight.
	var waiting atomic.Int32
	s.v1ModelVersionsReplication = &v1models.ReplicationStatus{Primary: g, Timeout: s.v1ModelVersionsEtagCheckTimeout(),
		OnWait: func() { waiting.Add(1) }}
	const n = 16
	var wg sync.WaitGroup
	errs := make(chan error, n)
	run := func() {
		defer wg.Done()
		req := mvRequest("/api/v1/model-versions/6001?etag=0%2F10", nil)
		comp, err := s.computeV1ModelVersions(req.Context(), req)
		if err == nil && headerOf(comp, "X-Expires") != nil {
			err = errors.New("X-Expires on replicas past the etag")
		}
		errs <- err
	}
	wg.Add(1)
	go run()
	for deadline := time.Now().Add(2 * time.Second); g.calls.Load() == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the first etag request's replication read never reached the primary in 2s")
		}
	}
	wg.Add(n - 1)
	for i := 1; i < n; i++ {
		go run()
	}
	// Rendezvous: the read stays open until every other request is waiting on it, or one has sent a
	// read of its own (a broken single-flight). A request arriving after the gate opened would be
	// answered by the held window and hide a broken single-flight; none can.
	for deadline := time.Now().Add(2 * time.Second); waiting.Load() < n-1 && g.calls.Load() < 2; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("after 2s only %d of %d requests were waiting on the read in flight", waiting.Load(), n-1)
		}
	}
	close(g.gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if got := g.calls.Load(); got != 1 {
		t.Fatalf("%d concurrent etag requests made %d primary reads, want 1", n, got)
	}
	for o, want := range map[string]float64{v1models.ReplicationCheckOK: 1, v1models.ReplicationCheckCached: n - 1} {
		if v, _ := metricValue(t, reg, "feed_go_v1_model_versions_etag_checks_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": o}); v != want {
			t.Errorf("outcome %s = %v, want %v", o, v, want)
		}
	}
}
