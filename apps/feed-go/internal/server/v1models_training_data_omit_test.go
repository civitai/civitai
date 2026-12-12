package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT through the public routes (DESIGN.md §16.8): a model
// with a Training Data file, while the Node app's published Training Data rules are another build's,
// is answered on a hand-back-off route with the file left out (200, X-Feed-Go-Served: go), counted as
// outcome training_data_omitted, never as served nor as a fallback, and never replayed for parity. A
// route that hands back to the app, or the switch off, keeps the `v1-models-training-data-drift`
// fallback. Red before the change: every case below handed back (the 503 on a hand-back-off route).

// tdOmitServer is the public model routes (serveV1Server) over trainingDataModelServer's world (model
// 5001, version 6001: a Model file a.safetensors and a Training Data file d.zip), the published rules
// live (nil: none), the switch omit, and the routes listed in FEED_GO_HANDBACK_OFF handBackOff. The
// world's Training Data read fails and records each read (reads).
func tdOmitServer(t *testing.T, reg *prometheus.Registry, omit bool, live map[string]string, handBackOff ...string) (*Server, *v1Upstream, *[][]int, *testkit.Redis) {
	t.Helper()
	now := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	world, _, reads := trainingDataModelServer(t, now, true)
	s, up, _ := serveV1Server(t, reg, true)
	s.computeV1ModelsFn = nil
	s.Resolver = world.Resolver
	s.V1Models = world.V1Models
	s.V1Models.Deps.Config.TrainingDataDriftOmit = omit
	cache := testkit.NewRedis()
	if live != nil {
		cache.SetHash(v1models.KeyTrainingDataRulesLive, live)
	}
	s.V1Models.Rules = &v1models.TrainingDataRules{Redis: cache}
	s.HandBackOff = map[string]bool{}
	for _, e := range handBackOff {
		s.HandBackOff[e] = true
	}
	return s, up, reads, cache
}

var anotherBuildsRules = map[string]string{"0000000000000000000000000000000000000000000000000000000000000000;rules=1": "1"}

func TestServeV1ModelsTrainingDataDriftOmitted(t *testing.T) {
	for _, c := range []struct {
		endpoint, target string
	}{
		{EndpointV1ModelsID, "/api/v1/models/5001"},
		{EndpointV1Models, "/api/v1/models?limit=2"},
	} {
		t.Run(c.endpoint, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, reads, cache := tdOmitServer(t, reg, true, anotherBuildsRules, c.endpoint)
			w := httptest.NewRecorder()
			v1Handler(s, c.target)(w, v1Request(c.target, nil))
			body := w.Body.String()
			if w.Code != http.StatusOK || up.count() != 0 || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("code=%d proxied=%d served-by=%q body=%s, want Go's 200", w.Code, up.count(), w.Header().Get(ServedByHeader), body)
			}
			if strings.Contains(body, "Training Data") || strings.Contains(body, "d.zip") || strings.Contains(body, `"id":7002`) {
				t.Fatalf("a Training Data file is listed: %s", body)
			}
			if !strings.Contains(body, "a.safetensors") {
				t.Fatalf("the Model file is not listed: %s", body)
			}
			if len(*reads) != 0 || cache.Calls != 1 {
				t.Errorf("Training Data reads %v, published-rules reads %d; want none and 1", *reads, cache.Calls)
			}
			if n := v1Count(t, reg, c.endpoint, "feed_go_requests_total", map[string]string{"outcome": OutcomeTrainingDataOmitted}); n != 1 {
				t.Errorf("training_data_omitted = %v, want 1", n)
			}
			for _, o := range []string{"served", "served_empty", "fallback", "error"} {
				if n := v1Count(t, reg, c.endpoint, "feed_go_requests_total", map[string]string{"outcome": o}); n != 0 {
					t.Errorf("%s = %v, want 0", o, n)
				}
			}
			if n := v1Count(t, reg, c.endpoint, "feed_go_fallback_total", map[string]string{"reason": "v1-models-training-data-drift"}); n != 0 {
				t.Errorf("v1-models-training-data-drift = %v, want 0", n)
			}
		})
	}
}

// The same request with the switch off, or on a route that is not hand-back-off, keeps the drift
// fallback: the 503 on a hand-back-off route, a hand-back to the Node app otherwise. The no-hand-back
// header makes the request's own fallback the 503, so the switch answers it without Training Data.
// Exactly this build's rules is no drift: the listing goes on to the replica (whose read fails in
// this world: `v1-models-training-data-unread`), never omitted.
func TestServeV1ModelsTrainingDataDriftKeepsTheFallback(t *testing.T) {
	this := map[string]string{v1models.TrainingDataSQLHash: "1"}
	for _, c := range []struct {
		name        string
		omit        bool
		live        map[string]string
		handBackOff bool
		header      bool
		code        int
		proxied     int
		reason      string
		reads       int
	}{
		{"switch off, hand-back-off route", false, anotherBuildsRules, true, false, http.StatusServiceUnavailable, 0, "v1-models-training-data-drift", 0},
		{"switch on, a route that hands back", true, anotherBuildsRules, false, false, http.StatusTeapot, 1, "v1-models-training-data-drift", 0},
		{"switch off, a route that hands back", false, anotherBuildsRules, false, false, http.StatusTeapot, 1, "v1-models-training-data-drift", 0},
		{"switch on, the no-hand-back header", true, anotherBuildsRules, false, true, http.StatusOK, 0, "", 0},
		{"switch on, exactly this build's rules", true, this, true, false, http.StatusServiceUnavailable, 0, "v1-models-training-data-unread", 1},
	} {
		for _, r := range []struct{ endpoint, target string }{
			{EndpointV1ModelsID, "/api/v1/models/5001"},
			{EndpointV1Models, "/api/v1/models?limit=2"},
		} {
			reg := prometheus.NewRegistry()
			var off []string
			if c.handBackOff {
				off = []string{r.endpoint}
			}
			s, up, reads, _ := tdOmitServer(t, reg, c.omit, c.live, off...)
			headers := map[string]string{}
			if c.header {
				headers[NoHandbackHeader] = "1"
			}
			w := httptest.NewRecorder()
			v1Handler(s, r.target)(w, v1Request(r.target, headers))
			if w.Code != c.code || up.count() != c.proxied || len(*reads) != c.reads {
				t.Errorf("%s, %s: code=%d proxied=%d reads=%v, want %d %d %d", c.name, r.endpoint, w.Code, up.count(), *reads, c.code, c.proxied, c.reads)
			}
			omitted := v1Count(t, reg, r.endpoint, "feed_go_requests_total", map[string]string{"outcome": OutcomeTrainingDataOmitted})
			if c.reason == "" {
				if omitted != 1 || strings.Contains(w.Body.String(), "Training Data") {
					t.Errorf("%s, %s: omitted=%v body=%s, want the answer without Training Data", c.name, r.endpoint, omitted, w.Body.String())
				}
				continue
			}
			if omitted != 0 {
				t.Errorf("%s, %s: training_data_omitted = %v, want 0", c.name, r.endpoint, omitted)
			}
			if n := v1Count(t, reg, r.endpoint, "feed_go_fallback_total", map[string]string{"reason": c.reason}); n != 1 {
				t.Errorf("%s, %s: fallback %s = %v, want 1", c.name, r.endpoint, c.reason, n)
			}
		}
	}
}

// An answer without its Training Data files is not Node's while Node lists one: the serve-side
// parity sampler never replays it (skipped_training_data_omitted, counted after the draw), so it is
// never counted as a match nor a mismatch. Control: the same route's ordinary answer is replayed. The
// route is model-versions, the one replayed route that can omit them: the model list, where this skip
// was first pinned, is no longer replayed (its Node implementation is deleted,
// modellist_node_deleted_test.go).
func TestServeParitySkipsTrainingDataOmitted(t *testing.T) {
	reg := prometheus.NewRegistry()
	ans := v1models.VersionAnswer{Body: versionBody, TrainingDataOmitted: true}
	s, _ := versionServer(t, reg, true, &ans)
	node := restAnswer(http.StatusOK, v1DetailBody, v1PublicCC, v1DetailETag)
	s.Parity = &ServeParity{V1Upstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second,
		Rates: map[string]float64{EndpointV1ModelVersions: 1}, Random: func() float64 { return 0 }}
	w := httptest.NewRecorder()
	s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", nil))
	s.shadows.Wait()
	if w.Code != http.StatusOK || node.callCount() != 0 {
		t.Fatalf("code=%d replays=%d, want Go's 200 and no replay", w.Code, node.callCount())
	}
	if v := v1ParityOutcome(t, reg, EndpointV1ModelVersions, ParitySkippedTrainingDataOmitted); v != 1 {
		t.Errorf("serve_parity{skipped_training_data_omitted} = %v, want 1", v)
	}
	if v := v1ParityTotal(t, reg, EndpointV1ModelVersions); v != 1 {
		t.Errorf("serve_parity total = %v, want 1 (the skip alone)", v)
	}
	for _, r := range []string{"match", "fields", "membership", "match_empty"} {
		if v := compareCount(t, reg, EndpointV1ModelVersions, r, SourceServeParity); v != 0 {
			t.Errorf("compare{%s,serve-parity} = %v, want 0", r, v)
		}
	}
	if n := v1Count(t, reg, EndpointV1ModelVersions, "feed_go_requests_total", map[string]string{"outcome": OutcomeTrainingDataOmitted}); n != 1 {
		t.Errorf("training_data_omitted = %v, want 1", n)
	}
	// Control: an ordinary answer on the same server is replayed and compared.
	ans.TrainingDataOmitted = false
	s.ServeV1ModelVersionsHTTP(httptest.NewRecorder(), v1Request("/api/v1/model-versions/42", nil))
	s.shadows.Wait()
	if node.callCount() != 1 || v1ParityOutcome(t, reg, EndpointV1ModelVersions, ParityCompared) != 1 {
		t.Errorf("control: replays=%d compared=%v, want 1 and 1", node.callCount(), v1ParityOutcome(t, reg, EndpointV1ModelVersions, ParityCompared))
	}
}
