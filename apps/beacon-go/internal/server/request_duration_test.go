package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
	"github.com/civitai/civitai/apps/beacon-go/internal/golden"
)

// TestRequestDurationMatchesRequests drives every endpoint down every outcome path of the public
// handler (served; fallback, both from the track-batch switch and from fallBack; error, a body the
// client stopped sending) and checks that beacon_go_request_duration_seconds is observed under the
// same beacon_endpoint and outcome as beacon_go_requests_total, once per count: per label pair its
// _count equals the counter, and both equal the number of requests sent down that path. Each pair
// gets a different number of requests (1..9), so an observation under the wrong label shows.
func TestRequestDurationMatchesRequests(t *testing.T) {
	reg := prometheus.NewRegistry()
	w := &recordingWriter{}
	backend := http.HandlerFunc(func(rw http.ResponseWriter, _ *http.Request) { rw.WriteHeader(299) })
	s := &Server{
		Mode:            ModeServe,
		Writer:          w,
		Inserts:         w,
		Proxy:           backend,
		Metrics:         NewMetrics(reg),
		Log:             slog.New(slog.NewTextHandler(io.Discard, nil)),
		ShadowQueue:     make(chan struct{}, 2),
		TrackBatchServe: true,
	}
	plain := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true}

	// One served golden fixture per endpoint for ping and pulse (TestServeGolden pins that each is
	// served); track-batch is served from trackBatchRequest.
	servedFx := map[string]golden.Fixture{}
	for _, fx := range golden.LoadFixtures(t, golden.Dir) {
		if _, ok := servedFx[fx.Endpoint]; !ok && fx.Fallback == "" && fx.Endpoint != beacon.EndpointTrackBatch {
			servedFx[fx.Endpoint] = fx
		}
	}

	send := func(engine *beacon.Engine, r *http.Request) int {
		s.Engine = engine
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, r)
		return rec.Code
	}
	brokenBody := func(r *http.Request) *http.Request {
		r.Body = io.NopCloser(iotest.ErrReader(errors.New("client went away")))
		return r
	}
	paths := map[string]map[string]func(i int){
		beacon.EndpointPing: {
			"served": func(int) {
				fx := servedFx[beacon.EndpointPing]
				r, _ := fx.HTTPRequest(t)
				if code := send(fx.Engine(), r); code == 299 {
					t.Fatalf("ping fixture %s was proxied", fx.Name)
				}
			},
			"fallback": func(int) {
				r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/ping?x", strings.NewReader(`{"path":"/x"}`))
				if code := send(plain, r); code != 299 {
					t.Fatalf("ping fallback: %d", code)
				}
			},
			"error": func(int) {
				send(plain, brokenBody(httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/ping", nil)))
			},
		},
		beacon.EndpointPulse: {
			"served": func(int) {
				fx := servedFx[beacon.EndpointPulse]
				r, _ := fx.HTTPRequest(t)
				if code := send(fx.Engine(), r); code == 299 {
					t.Fatalf("pulse fixture %s was proxied", fx.Name)
				}
			},
			"fallback": func(int) {
				r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/pulse?x", strings.NewReader(`{}`))
				if code := send(plain, r); code != 299 {
					t.Fatalf("pulse fallback: %d", code)
				}
			},
			"error": func(int) {
				send(plain, brokenBody(httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/pulse", nil)))
			},
		},
		beacon.EndpointTrackBatch: {
			"served": func(int) {
				if code := send(plain, trackBatchRequest(t)); code != 200 {
					t.Fatalf("track-batch served: %d", code)
				}
			},
			// Alternately the switch-off path (serve's own count) and an impression batch (fallBack's).
			"fallback": func(i int) {
				r := trackBatchRequest(t)
				s.TrackBatchServe = i%2 == 0
				defer func() { s.TrackBatchServe = true }()
				if s.TrackBatchServe {
					r.Body = io.NopCloser(strings.NewReader(`[{"kind":"impression","data":{}}]`))
				}
				if code := send(plain, r); code != 299 {
					t.Fatalf("track-batch fallback: %d", code)
				}
			},
			"error": func(int) {
				send(plain, brokenBody(trackBatchRequest(t)))
			},
		},
	}

	outcomes := []string{"served", "fallback", "error"}
	want := map[[2]string]uint64{}
	for i, e := range Endpoints {
		for j, o := range outcomes {
			n := 1 + i*len(outcomes) + j
			want[[2]string{e, o}] = uint64(n) //nolint:gosec // G115: 1..9
			for k := 0; k < n; k++ {
				paths[e][o](k)
			}
		}
	}

	families, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	// series is what the test reads of one histogram (client_model stays an indirect dependency).
	type series struct {
		count  uint64
		sum    float64
		bounds []float64
	}
	counters := map[[2]string]uint64{}
	hists := map[[2]string]*series{}
	for _, mf := range families {
		for _, m := range mf.GetMetric() {
			var key [2]string
			for _, l := range m.GetLabel() {
				switch l.GetName() {
				case EndpointLabel:
					key[0] = l.GetValue()
				case "outcome":
					key[1] = l.GetValue()
				}
			}
			switch mf.GetName() {
			case "beacon_go_requests_total":
				counters[key] = uint64(m.GetCounter().GetValue())
			case "beacon_go_request_duration_seconds":
				h := m.GetHistogram()
				if h == nil {
					t.Fatalf("beacon_go_request_duration_seconds is a %s, want a histogram", mf.GetType())
				}
				sr := &series{count: h.GetSampleCount(), sum: h.GetSampleSum()}
				for _, b := range h.GetBucket() {
					sr.bounds = append(sr.bounds, b.GetUpperBound())
				}
				hists[key] = sr
			}
		}
	}
	if len(hists) == 0 {
		t.Fatal("beacon_go_request_duration_seconds is not registered")
	}
	if len(hists) != len(want) || len(counters) != len(want) {
		t.Errorf("%d histogram and %d counter series, want %d each (endpoint x outcome, seeded)", len(hists), len(counters), len(want))
	}
	wantBounds := []float64{0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5}
	for key, n := range want {
		if counters[key] != n {
			t.Errorf("requests_total%v = %d, want %d", key, counters[key], n)
		}
		h := hists[key]
		if h == nil {
			t.Errorf("no request_duration_seconds series for %v", key)
			continue
		}
		if h.count != n {
			t.Errorf("request_duration_seconds_count%v = %d, want %d (requests_total %d)", key, h.count, n, counters[key])
		}
		if !slices.Equal(h.bounds, wantBounds) {
			t.Errorf("%v buckets %v, want %v", key, h.bounds, wantBounds)
		}
		if key[1] == "served" && h.sum <= 0 {
			t.Errorf("%v: served durations sum to %v, want > 0", key, h.sum)
		}
	}
}
