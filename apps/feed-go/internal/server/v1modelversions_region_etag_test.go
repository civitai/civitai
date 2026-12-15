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
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG (DESIGN.md §37.2): the route answers a restricted region,
// an `etag` query and every conditional request instead of handing them back. The `etag` and
// `conditional` cases are held to testdata/golden/v1-model-versions/region-etag.json, whose expects are
// the REAL Node app's (src/tests/api/v1/model-versions/region-etag-golden.test.ts: MixedAuthEndpoint
// over Next's parsed query and checkNotUpToDate; Node's http parser and Next's fresh). Red on the base
// for every served case: each was handed back (`v1-model-versions-etag`, `-conditional`, `-region`),
// which the switch-off arms here still pin.

type regionEtagGolden struct {
	Now  string `json:"now"`
	Etag struct {
		Cases []struct {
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
	s.serveModelVersionFn = func(_ context.Context, _ *v1models.Deps, req v1models.VersionRequest) (*v1models.VersionAnswer, error) {
		got = append(got, req)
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
	if len(g.Etag.Cases) != 19 || len(outcomes) != 3 {
		t.Fatalf("fixture: %d cases, %d outcomes; want 19 and 3", len(g.Etag.Cases), len(outcomes))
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
