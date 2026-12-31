package server

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/beacon-go/internal/auth"
	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
	"github.com/civitai/civitai/apps/beacon-go/internal/golden"
)

type recordingWriter struct {
	mu   sync.Mutex
	rows []beacon.Write
	// room, when not 0, is how many rows Reserve still holds room for (tracker.Client's free queue
	// slots; negative: none); 0 means no limit.
	room int
	// singles and batches count the Enqueue and Reserve calls.
	singles, batches int
	// cancelled counts released reservations.
	cancelled int
}

func (w *recordingWriter) Enqueue(r beacon.Write) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.singles++
	w.rows = append(w.rows, r)
	return true
}

func (w *recordingWriter) Reserve(n int) (Reservation, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.batches++
	// room 0 is no limit; a negative room takes nothing (a full queue).
	limited := w.room != 0
	if limited {
		if n > w.room {
			return nil, false
		}
		w.room -= n
	}
	return &recordedReservation{w: w, n: n, limited: limited}, true
}

type recordedReservation struct {
	w       *recordingWriter
	n       int
	limited bool // the room was counted down, so Cancel gives it back
}

func (r *recordedReservation) Commit(rs []beacon.Write) {
	r.w.mu.Lock()
	defer r.w.mu.Unlock()
	if len(rs) != r.n {
		panic("commit of a different row count than reserved")
	}
	r.w.rows = append(r.w.rows, rs...)
}

func (r *recordedReservation) Cancel() {
	r.w.mu.Lock()
	defer r.w.mu.Unlock()
	r.w.cancelled++
	if r.limited {
		r.w.room += r.n
	}
}

type nilSessions struct{}

func (nilSessions) Resolve(context.Context, *http.Request) (*auth.SessionUser, error) {
	return nil, nil
}

func (nilSessions) HasSessionToken(*http.Request) bool { return false }

func newServer(t *testing.T, engine *beacon.Engine, proxy http.Handler) (*Server, *recordingWriter) {
	t.Helper()
	w := &recordingWriter{}
	return &Server{
		Engine: engine,
		Mode:   ModeServe,
		Writer: w,
		// The same recorder: a test tells the two kinds apart by Write.Sink.
		Inserts:     w,
		Proxy:       proxy,
		Metrics:     NewMetrics(prometheus.NewRegistry()),
		Log:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		ShadowQueue: make(chan struct{}, 2),
		// On, so the golden track-batch fixtures are served; TestTrackBatchSwitch covers off.
		TrackBatchServe: true,
	}, w
}

// TestServeGolden runs every non-fallback fixture through the public handler and checks the bytes on
// the wire: status, the compared headers, no sniffed Content-Type, the body, and the queued rows.
func TestServeGolden(t *testing.T) {
	served := 0
	for _, fx := range golden.LoadFixtures(t, golden.Dir) {
		if fx.Fallback != "" {
			continue
		}
		s, w := newServer(t, fx.Engine(), nil)
		hreq, _ := fx.HTTPRequest(t)
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, hreq)
		out := beacon.Outcome{Response: beacon.Response{Status: rec.Code, Body: rec.Body.String()}, Writes: rowsOf(w.rows)}
		for _, name := range beacon.ComparedHeaders {
			if v := rec.Header().Get(name); v != "" {
				out.Response.Headers = append(out.Response.Headers, beacon.Header{Name: name, Value: v})
			}
		}
		t.Run(fx.Endpoint+"/"+fx.Name, func(t *testing.T) {
			fx.CheckOutcome(t, out)
			// A track batch reserves once per writer it uses (the tracker rows, the impression inserts:
			// both are this one recorder here) and queues nothing one at a time; ping and pulse rows go
			// one at a time.
			if fx.Endpoint == beacon.EndpointTrackBatch {
				uses := 0
				for _, sink := range []beacon.WriteSink{beacon.SinkTracker, beacon.SinkClickHouse} {
					for _, r := range w.rows {
						if r.Sink == sink {
							uses++
							break
						}
					}
				}
				if w.singles != 0 || w.batches != uses || w.cancelled != 0 {
					t.Errorf("track-batch: %d Enqueue, %d Reserve, %d cancelled; want 0, %d, 0", w.singles, w.batches, w.cancelled, uses)
				}
			} else if w.batches != 0 || w.singles != len(w.rows) {
				t.Errorf("%s: %d Enqueue, %d Reserve calls for %d rows; want %d and 0", fx.Endpoint, w.singles, w.batches, len(w.rows), len(w.rows))
			}
		})
		served++
	}
	if served < 150 {
		t.Fatalf("only %d fixtures served", served)
	}
}

// rowsOf expands each direct insert back into its rows (one per line), as the Node sampler captures
// them.
func rowsOf(writes []beacon.Write) []beacon.Write {
	var out []beacon.Write
	for _, w := range writes {
		if w.Sink != beacon.SinkClickHouse {
			out = append(out, w)
			continue
		}
		for _, row := range bytes.Split(w.Body, []byte("\n")) {
			out = append(out, beacon.Write{Table: w.Table, Body: row, Sink: w.Sink, Insert: w.Insert})
		}
	}
	return out
}

func TestFallbackIsProxiedWithTheWholeBody(t *testing.T) {
	var got struct {
		path, body, auth string
	}
	backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got.path, got.body, got.auth = r.URL.Path, string(b), r.Header.Get("Authorization")
		w.WriteHeader(299)
	})
	engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true}
	s, w := newServer(t, engine, backend)
	body := `{"path":"/x"}`
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/ping?token=abc", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer k")
	rec := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, r)
	if rec.Code != 299 || got.body != body || got.path != "/api/internal/ping" || got.auth != "Bearer k" {
		t.Fatalf("proxied %d %+v", rec.Code, got)
	}
	if len(w.rows) != 0 {
		t.Fatal("a fallback must not write")
	}
	if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("ping", "serve", "query-string")); n != 1 {
		t.Fatalf("fallback counter %v", n)
	}
	if n := testutil.ToFloat64(s.Metrics.Requests.WithLabelValues("ping", "fallback")); n != 1 {
		t.Fatalf("requests counter %v", n)
	}
	// Any other path goes to the Node app too; without a proxy it is a 404.
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/other", nil))
	if rec.Code != 299 {
		t.Fatalf("other path: %d", rec.Code)
	}
	s.Proxy = nil
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/other", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("other path without a proxy: %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/pulse?x", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("a fallback without a proxy: %d", rec.Code)
	}
}

type panicky struct{}

func (panicky) Resolve(context.Context, *http.Request) (*auth.SessionUser, error) { panic("boom") }

func (panicky) HasSessionToken(*http.Request) bool { panic("boom") }

func TestAPanicFallsBackAndIsCounted(t *testing.T) {
	proxied := false
	engine := &beacon.Engine{Sessions: panicky{}, TrackerEnabled: true}
	s, _ := newServer(t, engine, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied = true
		w.WriteHeader(200)
	}))
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/internal/ping", strings.NewReader(`{"path":"/"}`))
	r.Host = "a.test"
	r.Header.Set("Referer", "https://a.test/")
	r.Header.Set("CF-Connecting-IP", "192.0.2.1")
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), r)
	if !proxied || testutil.ToFloat64(s.Metrics.Panics.WithLabelValues("serve")) != 1 ||
		testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("ping", "serve", "panic")) != 1 {
		t.Fatal("a panic must fall back to the Node app and be counted")
	}
}

func TestWriteResponseSetsNoContentType(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteResponse(rec, beacon.Response{Status: 400, Body: "invalid request", Headers: []beacon.Header{{Name: "etag", Value: `"e"`}}})
	if _, ok := rec.Header()["Content-Type"]; ok && rec.Header().Get("Content-Type") != "" {
		t.Fatalf("content-type %q", rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("ETag") != `"e"` || rec.Body.String() != "invalid request" {
		t.Fatalf("%v %q", rec.Header(), rec.Body.String())
	}
	// Through a real server: net/http would sniff text/plain for this body.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		WriteResponse(w, beacon.Response{Status: 400, Body: "invalid request"})
	}))
	defer srv.Close()
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	if ct := res.Header.Get("Content-Type"); ct != "" {
		t.Fatalf("sniffed content-type %q", ct)
	}
}

// The shadow endpoint: 202 then a background compare; its verdict is counted and nothing is written.
func TestShadowEndpoint(t *testing.T) {
	var fx *golden.Fixture
	for _, f := range golden.LoadFixtures(t, golden.Dir) {
		if f.Endpoint == beacon.EndpointPulse && f.Name == "anon-basic" {
			fx = &f
		}
	}
	if fx == nil {
		t.Fatal("fixture pulse/anon-basic missing")
	}
	s, w := newServer(t, fx.Engine(), nil)
	mux := InternalMux(s, http.NotFoundHandler())
	post := func(body string) int {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodPost, ShadowPath(beacon.EndpointPulse), strings.NewReader(body)))
		return rec.Code
	}
	if code := post(fx.Shadow); code != http.StatusAccepted {
		t.Fatalf("sample: %d", code)
	}
	if code := post("{"); code != http.StatusBadRequest {
		t.Fatalf("invalid sample: %d", code)
	}
	// A mutated Node row is a mismatch.
	if code := post(strings.Replace(fx.Shadow, `\"entityId\":123`, `\"entityId\":124`, 1)); code != http.StatusAccepted {
		t.Fatalf("mutated sample: %d", code)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("pulse", "match")); got != 1 {
		t.Fatalf("match = %v", got)
	}
	if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("pulse", "invalid")); got != 1 {
		t.Fatalf("invalid = %v", got)
	}
	if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("pulse", "mismatch_writes")); got != 1 {
		t.Fatalf("mismatch_writes = %v", got)
	}
	if got := testutil.ToFloat64(s.Metrics.ShadowDiffs.WithLabelValues("pulse", "write:views:entityId")); got != 1 {
		t.Fatalf("diff counter = %v", got)
	}
	if len(w.rows) != 0 {
		t.Fatal("the shadow path wrote a row")
	}
	// After Close, a sample is dropped (and still answered 202).
	if code := post(fx.Shadow); code != http.StatusAccepted {
		t.Fatalf("after close: %d", code)
	}
	if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("pulse", "dropped")); got != 1 {
		t.Fatalf("dropped = %v", got)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, ShadowPath(beacon.EndpointPing), nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET: %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/healthz", nil))
	if rec.Code != 200 || rec.Body.String() != "ok" {
		t.Fatalf("healthz: %d %q", rec.Code, rec.Body.String())
	}
}

func TestShadowQueueFullDrops(t *testing.T) {
	s, _ := newServer(t, &beacon.Engine{Sessions: nilSessions{}}, nil)
	s.ShadowQueue <- struct{}{}
	s.ShadowQueue <- struct{}{}
	rec := httptest.NewRecorder()
	InternalMux(s, http.NotFoundHandler()).ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodPost, ShadowPath(beacon.EndpointPing), bytes.NewReader([]byte("{}"))))
	if rec.Code != http.StatusAccepted || testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("ping", "dropped")) != 1 {
		t.Fatalf("full queue: %d", rec.Code)
	}
}

func TestDiffFieldIsBounded(t *testing.T) {
	for in, want := range map[string]string{
		"status": "status", "header:vary": "header:vary", "write:views:details": "write:views:details",
		"write:pageViews:order": "write:pageViews:order", "write:views:surprise": "other", "header:x-new": "other",
		"write:feedEvents:time": "write:feedEvents:time", "write:feedEvents:personalHotLead": "write:feedEvents:personalHotLead",
		"write:feedEvents:table": "write:feedEvents:table", "write:feedEvents:surprise": "other",
		"hot-lead:go-true:node-false": "hot-lead:go-true:node-false", "hot-lead:go-null:node-other": "hot-lead:go-null:node-other",
		"hot-lead:go-true:node-true": "other", "hot-lead:go-yes:node-no": "other",
	} {
		if got := DiffField(in); got != want {
			t.Errorf("DiffField(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestReadErrorReporterRateLimitsLogs(t *testing.T) {
	var buf bytes.Buffer
	now := time.Unix(0, 0)
	c := prometheus.NewCounter(prometheus.CounterOpts{Name: "x"})
	f := &ReadErrorReporter{Log: slog.New(slog.NewTextHandler(&buf, nil)), Counter: c, Every: time.Second, Now: func() time.Time { return now }}
	f.Report(io.EOF)
	f.Report(io.EOF)
	now = now.Add(2 * time.Second)
	f.Report(io.EOF)
	if testutil.ToFloat64(c) != 3 || strings.Count(buf.String(), "revocation read failed; requests fall back") != 2 || !strings.Contains(buf.String(), "suppressed=1") {
		t.Fatalf("counter %v, log:\n%s", testutil.ToFloat64(c), buf.String())
	}
}

func TestListeners(t *testing.T) {
	p := PublicHTTPServer(":1", http.NotFoundHandler())
	i := InternalHTTPServer(":2", http.NotFoundHandler())
	if p.ReadHeaderTimeout != ReadHeaderTimeout || p.MaxHeaderBytes != MaxHeaderBytes || p.WriteTimeout != PublicWriteTimeout || i.ReadTimeout != InternalReadTimeout {
		t.Fatal("listener limits")
	}
}

// The send-duration histogram is seeded for both tables (a "none sent" table reads as a zero count,
// not an absent series) and the queue-depth gauge reads its source at each collection.
func TestTrackerSendAndQueueMetrics(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	depth := 7
	reg.MustRegister(TrackerQueueDepth(func() int { return depth }))
	m.TrackerSendSeconds.WithLabelValues(beacon.TableViews).Observe(0.003)
	const want = `
# HELP beacon_go_tracker_queue_depth Rows waiting in the tracker queue (serve mode only); a full queue drops the row (beacon_go_tracker_writes_total{result="dropped"}).
# TYPE beacon_go_tracker_queue_depth gauge
beacon_go_tracker_queue_depth 7
`
	if err := testutil.GatherAndCompare(reg, strings.NewReader(want), "beacon_go_tracker_queue_depth"); err != nil {
		t.Fatal(err)
	}
	depth = 2
	if got := testutil.ToFloat64(TrackerQueueDepth(func() int { return depth })); got != 2 {
		t.Fatalf("queue depth %v, want 2", got)
	}
	if n := testutil.CollectAndCount(m.TrackerSendSeconds); n != 7 {
		t.Fatalf("%d send-duration series, want one per table (pageViews, views, modelViewSources, search, actions, impressions, feedEvents)", n)
	}
	counts := map[string]uint64{}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != "beacon_go_tracker_send_seconds" {
			continue
		}
		for _, s := range mf.GetMetric() {
			counts[s.GetLabel()[0].GetValue()] = s.GetHistogram().GetSampleCount()
		}
	}
	if len(counts) != 7 || counts[beacon.TableModelViewSources] != 0 || counts[beacon.TableViews] != 1 || counts[beacon.TablePageViews] != 0 ||
		counts[beacon.TableSearch] != 0 || counts[beacon.TableActions] != 0 || counts[beacon.TableImpressions] != 0 ||
		counts[beacon.TableFeedEvents] != 0 {
		t.Fatalf("send-duration sample counts %v, want views 1 and pageViews, modelViewSources, search, actions, impressions, feedEvents 0", counts)
	}
}

// The public and shadow paths of each endpoint, literally: the Node sampler builds the shadow URL
// from the same routes (beaconGoShadowUrl), and ping / pulse keep the paths they had.
func TestRoutesAndShadowPaths(t *testing.T) {
	want := map[string][2]string{
		"ping":        {"/api/internal/ping", "/internal/shadow/api/internal/ping"},
		"pulse":       {"/api/internal/pulse", "/internal/shadow/api/internal/pulse"},
		"track-batch": {"/api/track/batch", "/internal/shadow/api/track/batch"},
	}
	if len(Endpoints) != len(want) || len(Routes) != len(want) {
		t.Fatalf("endpoints %v, routes %v", Endpoints, Routes)
	}
	for _, e := range Endpoints {
		if got := [2]string{Routes[e], ShadowPath(e)}; got != want[e] {
			t.Errorf("%s: %v, want %v", e, got, want[e])
		}
	}
}

const trackBatchBody = `[{"kind":"search","data":{"query":"q","index":"i"}},{"kind":"action","data":{"type":"AwardBounty_Click"}}]`

func trackBatchRequest(t *testing.T) *http.Request {
	t.Helper()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/track/batch", strings.NewReader(trackBatchBody))
	r.Host = "a.test"
	r.Header.Set("Origin", "https://a.test")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("User-Agent", "ua")
	r.Header.Set("Cf-Connecting-Ip", "192.0.2.1")
	return r
}

// BEACON_GO_TRACK_BATCH_SERVE off (the default): every /api/track/batch request is proxied with its
// whole body, counted as fallback `disabled`, and nothing is computed or written. On: served, and
// its rows queued.
func TestTrackBatchSwitch(t *testing.T) {
	var proxiedBody string
	proxied := 0
	backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		proxiedBody = string(b)
		proxied++
		w.WriteHeader(200)
	})
	engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true}
	s, w := newServer(t, engine, backend)
	s.TrackBatchServe = false
	rec := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, trackBatchRequest(t))
	if rec.Code != 200 || proxied != 1 || proxiedBody != trackBatchBody {
		t.Fatalf("off: %d, proxied %d, body %q", rec.Code, proxied, proxiedBody)
	}
	if len(w.rows) != 0 {
		t.Fatalf("off wrote %d rows", len(w.rows))
	}
	if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "disabled")); n != 1 {
		t.Fatalf("disabled fallbacks %v", n)
	}
	if n := testutil.ToFloat64(s.Metrics.Requests.WithLabelValues("track-batch", "fallback")); n != 1 {
		t.Fatalf("fallback requests %v", n)
	}
	// Off and no proxy (never in serve mode): 503, nothing written.
	s.Proxy = nil
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, trackBatchRequest(t))
	if rec.Code != http.StatusServiceUnavailable || len(w.rows) != 0 {
		t.Fatalf("off without a proxy: %d, %d rows", rec.Code, len(w.rows))
	}

	s.Proxy = backend
	s.TrackBatchServe = true
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, trackBatchRequest(t))
	if rec.Code != 200 || proxied != 1 {
		t.Fatalf("on: %d, proxied %d", rec.Code, proxied)
	}
	want := []beacon.Write{
		{Table: "search", Body: []byte(`{"userId":0,"ip":"192.0.2.1","userAgent":"ua","query":"q","index":"i","filters":""}`)},
		{Table: "actions", Body: []byte(`{"userId":0,"ip":"192.0.2.1","userAgent":"ua","type":"AwardBounty_Click","details":""}`)},
	}
	if len(w.rows) != len(want) {
		t.Fatalf("on: %d rows", len(w.rows))
	}
	for i := range want {
		if w.rows[i].Table != want[i].Table || !bytes.Equal(w.rows[i].Body, want[i].Body) {
			t.Errorf("row %d: %s %s", i, w.rows[i].Table, w.rows[i].Body)
		}
	}
	if n := testutil.ToFloat64(s.Metrics.Requests.WithLabelValues("track-batch", "served")); n != 1 {
		t.Fatalf("served %v", n)
	}
	// A batch with an impression is proxied whole, even when on.
	r := trackBatchRequest(t)
	imp := `[{"kind":"search","data":{"query":"q","index":"i"}},{"kind":"impression","data":{}}]`
	r.Body = io.NopCloser(strings.NewReader(imp))
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, r)
	if proxied != 2 || proxiedBody != imp || len(w.rows) != 2 {
		t.Fatalf("impression batch: proxied %d body %q rows %d", proxied, proxiedBody, len(w.rows))
	}
	if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "track-impression")); n != 1 {
		t.Fatalf("track-impression fallbacks %v", n)
	}
}

// A served batch whose rows the tracker queue cannot all take is proxied whole to the Node app
// (fallback `track-queue-full`) with nothing queued; with room for exactly its rows it is served.
// trackBatchBody computes 2 rows.
func TestTrackBatchQueueFullFallsBackWhole(t *testing.T) {
	cases := []struct {
		name      string
		room      int
		proxied   int
		code      int
		rows      int
		fallbacks float64
		served    float64
	}{
		{"one slot short", 1, 1, 299, 0, 1, 0},
		{"exactly the room", 2, 0, 200, 2, 0, 1},
	}
	for _, c := range cases {
		var proxiedBody string
		proxied := 0
		backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			proxiedBody = string(b)
			proxied++
			w.WriteHeader(299)
		})
		engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true}
		s, w := newServer(t, engine, backend)
		w.room = c.room
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, trackBatchRequest(t))
		if rec.Code != c.code || proxied != c.proxied || len(w.rows) != c.rows || w.batches != 1 || w.singles != 0 {
			t.Errorf("%s: %d, proxied %d, %d rows, %d Reserve, %d Enqueue", c.name, rec.Code, proxied, len(w.rows), w.batches, w.singles)
		}
		if c.proxied == 1 && proxiedBody != trackBatchBody {
			t.Errorf("%s: proxied body %q, want the whole request", c.name, proxiedBody)
		}
		if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "track-queue-full")); n != c.fallbacks {
			t.Errorf("%s: track-queue-full fallbacks %v, want %v", c.name, n, c.fallbacks)
		}
		if n := testutil.ToFloat64(s.Metrics.Requests.WithLabelValues("track-batch", "fallback")); n != c.fallbacks {
			t.Errorf("%s: fallback requests %v, want %v", c.name, n, c.fallbacks)
		}
		if n := testutil.ToFloat64(s.Metrics.Requests.WithLabelValues("track-batch", "served")); n != c.served {
			t.Errorf("%s: served %v, want %v", c.name, n, c.served)
		}
	}
}

// A track-batch shadow sample is computed and compared and NEVER written, matching or not, with the
// serve switch on or off; the writer stays untouched.
func TestTrackBatchShadowNeverWrites(t *testing.T) {
	var match, mismatch, impression *golden.Fixture
	for _, f := range golden.LoadFixtures(t, golden.Dir) {
		if f.Endpoint != beacon.EndpointTrackBatch {
			continue
		}
		switch f.Name {
		case "mixed-order":
			match = &f
		case "action-signed-in":
			mismatch = &f
		case "experiment-exposure":
			// Still a fallback in shadow, where every ported sink is on (impressions are answered now).
			impression = &f
		}
	}
	if match == nil || mismatch == nil || impression == nil {
		t.Fatal("track-batch fixtures missing")
	}
	for _, serveOn := range []bool{false, true} {
		s, w := newServer(t, match.Engine(), nil)
		s.TrackBatchServe = serveOn
		// Room for all three samples at once, so none is dropped for a full queue.
		s.ShadowQueue = make(chan struct{}, 8)
		mux := InternalMux(s, http.NotFoundHandler())
		post := func(body string) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodPost, ShadowPath(beacon.EndpointTrackBatch), strings.NewReader(body)))
			if rec.Code != http.StatusAccepted {
				t.Fatalf("sample: %d", rec.Code)
			}
		}
		post(match.Shadow)
		// Node's signed-in row against this engine's signed-out session: a userId mismatch.
		post(mismatch.Shadow)
		post(impression.Shadow)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := s.Close(ctx); err != nil {
			t.Fatal(err)
		}
		cancel()
		for result, want := range map[string]float64{"match": 1, "mismatch_writes": 1, "fallback": 1} {
			if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("track-batch", result)); got != want {
				t.Errorf("serve %v: %s = %v, want %v", serveOn, result, got, want)
			}
		}
		if got := testutil.ToFloat64(s.Metrics.ShadowDiffs.WithLabelValues("track-batch", "write:actions:userId")); got != 1 {
			t.Errorf("serve %v: write:actions:userId = %v", serveOn, got)
		}
		if got := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "shadow", "track-action-unported")); got != 1 {
			t.Errorf("serve %v: shadow track-action-unported = %v", serveOn, got)
		}
		if len(w.rows) != 0 {
			t.Fatalf("serve %v: the shadow path wrote %d rows", serveOn, len(w.rows))
		}
	}
}

// trackBatchFixtures are the named track-batch golden fixtures.
func trackBatchFixtures(t *testing.T, names ...string) map[string]golden.Fixture {
	t.Helper()
	want := map[string]bool{}
	for _, n := range names {
		want[n] = true
	}
	out := map[string]golden.Fixture{}
	for _, f := range golden.LoadFixtures(t, golden.Dir) {
		if f.Endpoint == beacon.EndpointTrackBatch && want[f.Name] {
			out[f.Name] = f
		}
	}
	if len(out) != len(names) {
		t.Fatalf("fixtures found %d of %v", len(out), names)
	}
	return out
}

// allSinkCombos is every combination of the serve sink switches.
func allSinkCombos() []beacon.Sinks {
	out := make([]beacon.Sinks, 0, 8)
	for _, imp := range []bool{false, true} {
		for _, feed := range []bool{false, true} {
			for _, rows := range []bool{false, true} {
				out = append(out, beacon.Sinks{Impressions: imp, Feed: feed, FeedRows: rows})
			}
		}
	}
	return out
}

// The impression and feed shadow samples are computed with every sink and compared, NEVER written
// (neither writer is touched), with the route switch on or off and in every combination of the sink
// switches; the answered ones are counted by the sinks they need and their rows by table (computed,
// never served), and an answered batch for which Node awarded view points is a mismatch.
func TestTrackBatchSinksShadowNeverWrites(t *testing.T) {
	fx := trackBatchFixtures(t, "impression-mixed-batch", "feed-unsampled", "feed-with-impression",
		"event-points-window-hatted", "feed-sampled", "search-no-filters")
	combos := allSinkCombos()
	if len(combos) != 8 {
		t.Fatalf("%d sink combinations", len(combos))
	}
	for _, serveOn := range []bool{false, true} {
		for _, sinks := range combos {
			base := fx["impression-mixed-batch"]
			engine := base.Engine()
			engine.TrackBatchSinks = sinks
			// k1 unsampled, tab-0 sampled.
			engine.FeedSampleRate = func() (float64, float64, bool) { return 0.25, 0.25, true }
			s, w := newServer(t, engine, nil)
			s.TrackBatchServe = serveOn
			s.ShadowQueue = make(chan struct{}, 16)
			mux := InternalMux(s, http.NotFoundHandler())
			for _, name := range []string{"impression-mixed-batch", "feed-unsampled", "feed-with-impression", "event-points-window-hatted", "feed-sampled", "search-no-filters"} {
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodPost, ShadowPath(beacon.EndpointTrackBatch), strings.NewReader(fx[name].Shadow)))
				if rec.Code != http.StatusAccepted {
					t.Fatalf("%s: %d", name, rec.Code)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if err := s.Close(ctx); err != nil {
				t.Fatal(err)
			}
			cancel()
			label := func(path, sinks, result string) float64 {
				return testutil.ToFloat64(s.Metrics.TrackBatchAnswered.WithLabelValues(path, sinks, result))
			}
			// The window fixture's clock is not this engine's: answered here, so Node's hatted view is
			// what makes it a mismatch.
			// feed-sampled (tab-0, a signed-out viewer) is answered with its feed row, which matches
			// Node's but for the clock both sides stamp.
			for k, want := range map[[2]string]float64{
				{"core", "match"}: 1, {"impressions", "match"}: 1, {"feed", "match"}: 1,
				{"impressions-feed", "match"}: 1, {"impressions", "mismatch"}: 1, {"feed-rows", "match"}: 1,
			} {
				if got := label("shadow", k[0], k[1]); got != want {
					t.Errorf("serve %v sinks %+v: shadow %v = %v, want %v", serveOn, sinks, k, got, want)
				}
			}
			for result, want := range map[string]float64{"match": 5, "mismatch_writes": 1, "fallback": 0} {
				if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("track-batch", result)); got != want {
					t.Errorf("serve %v sinks %+v: %s = %v, want %v", serveOn, sinks, result, got, want)
				}
			}
			if got := testutil.ToFloat64(s.Metrics.ShadowDiffs.WithLabelValues("track-batch", "points:views")); got != 1 {
				t.Errorf("points:views = %v", got)
			}
			if got := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "shadow", "track-feed-sampled")); got != 0 {
				t.Errorf("shadow track-feed-sampled = %v", got)
			}
			if len(w.rows) != 0 || w.singles != 0 || w.batches != 0 {
				t.Fatalf("serve %v sinks %+v: the shadow path wrote %d rows (%d enqueues, %d reservations)", serveOn, sinks, len(w.rows), w.singles, w.batches)
			}
			for _, sk := range beacon.SinkLabels {
				if got := label("serve", sk, "served"); got != 0 {
					t.Errorf("a shadow sample counted as served (%s)", sk)
				}
			}
			// Rows computed for the six answered batches, by table; none served. Literal: search 1
			// (mixed) + 1 (feed-unsampled) + 1 (feed-sampled) + 1 (search-no-filters); impressions 3
			// (mixed) + 1 + 1; actions 1 (mixed); feedEvents 1 (feed-sampled).
			for table, want := range map[string]float64{"search": 4, "actions": 1, "impressions": 5, "feedEvents": 1} {
				if got := testutil.ToFloat64(s.Metrics.TrackBatchRows.WithLabelValues("shadow", table)); got != want {
					t.Errorf("serve %v sinks %+v: shadow rows %s = %v, want %v", serveOn, sinks, table, got, want)
				}
				if got := testutil.ToFloat64(s.Metrics.TrackBatchRows.WithLabelValues("serve", table)); got != 0 {
					t.Errorf("serve %v sinks %+v: serve rows %s = %v from shadow samples", serveOn, sinks, table, got)
				}
			}
		}
	}
}

// Serve mode with the impressions sink on: the batch is served, its tracker rows go to the tracker
// writer one by one and each impression event goes to the insert writer as ONE JSONEachRow insert.
// With the sink off the same batch is proxied whole.
func TestTrackBatchServeImpressions(t *testing.T) {
	proxied := 0
	backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied++; w.WriteHeader(200) })
	engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true, Now: func() time.Time { return golden.GoldenNow }}
	s, _ := newServer(t, engine, backend)
	tw, iw := &recordingWriter{}, &recordingWriter{}
	s.Writer, s.Inserts = tw, iw
	body := `[{"kind":"impression","data":{"sessionKey":"s","surface":"home","entities":[{"entityType":"Post","entityId":1},{"entityType":"User","entityId":2}]}},` +
		`{"kind":"search","data":{"query":"q","index":"i"}},` +
		`{"kind":"impression","data":{"sessionKey":"t","surface":"tag","entities":[{"entityType":"Bounty","entityId":3}]}}]`
	req := func() *http.Request {
		r := trackBatchRequest(t)
		r.Body = io.NopCloser(strings.NewReader(body))
		return r
	}
	rec := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, req())
	if proxied != 1 || len(tw.rows) != 0 || len(iw.rows) != 0 {
		t.Fatalf("sink off: proxied %d, tracker %d, inserts %d", proxied, len(tw.rows), len(iw.rows))
	}
	if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "track-impression")); n != 1 {
		t.Fatalf("track-impression fallbacks %v", n)
	}
	engine.TrackBatchSinks.Impressions = true
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, req())
	if rec.Code != 200 || proxied != 1 {
		t.Fatalf("sink on: %d, proxied %d", rec.Code, proxied)
	}
	if len(tw.rows) != 1 || tw.rows[0].Table != "search" || tw.rows[0].Sink != beacon.SinkTracker {
		t.Fatalf("tracker rows %+v", tw.rows)
	}
	want := []beacon.Write{
		{Table: "impressions", Sink: beacon.SinkClickHouse, Insert: 0, Body: []byte(`{"userId":0,"entityType":"Post","entityId":1,"sessionKey":"s","surface":"home"}` + "\n" +
			`{"userId":0,"entityType":"User","entityId":2,"sessionKey":"s","surface":"home"}`)},
		{Table: "impressions", Sink: beacon.SinkClickHouse, Insert: 1, Body: []byte(`{"userId":0,"entityType":"Bounty","entityId":3,"sessionKey":"t","surface":"tag"}`)},
	}
	if len(iw.rows) != len(want) {
		t.Fatalf("%d inserts", len(iw.rows))
	}
	for i := range want {
		if iw.rows[i].Table != want[i].Table || iw.rows[i].Insert != want[i].Insert || !bytes.Equal(iw.rows[i].Body, want[i].Body) {
			t.Errorf("insert %d: %+v %s", i, iw.rows[i], iw.rows[i].Body)
		}
	}
	if n := testutil.ToFloat64(s.Metrics.TrackBatchAnswered.WithLabelValues("serve", "impressions", "served")); n != 1 {
		t.Fatalf("served impressions %v", n)
	}
	// Step 1's batches are counted as `core`.
	rec = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, trackBatchRequest(t))
	if n := testutil.ToFloat64(s.Metrics.TrackBatchAnswered.WithLabelValues("serve", "core", "served")); n != 1 || rec.Code != 200 {
		t.Fatalf("served core %v (%d)", n, rec.Code)
	}
}

// Serve mode with the feed rows sink: a batch of sampled feed sessions (rate 1) of a signed-out
// viewer is served, its feed rows going to the insert writer as ONE JSONEachRow insert beside the
// impression's, and beacon_go_track_batch_rows_total{path="serve"} counts each row once. With the
// sink off the same batch is proxied whole and nothing is counted; with the insert queue one insert
// short it is proxied too (track-queue-full) and nothing is counted either.
func TestTrackBatchServeFeedRows(t *testing.T) {
	proxied := 0
	backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied++; w.WriteHeader(200) })
	engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true, Now: func() time.Time { return golden.GoldenNow },
		TrackBatchSinks: beacon.Sinks{Impressions: true, Feed: true},
		FeedSampleRate:  func() (float64, float64, bool) { return 1, 1, true }}
	s, _ := newServer(t, engine, backend)
	tw, iw := &recordingWriter{}, &recordingWriter{}
	s.Writer, s.Inserts = tw, iw
	body := `[{"kind":"feed","data":{"event":"load","sessionKey":"s1","feed":"models","page":"/models","sort":"Newest","filters":{"period":"Week","query":"x"}}},` +
		`{"kind":"search","data":{"query":"q","index":"i"}},` +
		`{"kind":"impression","data":{"sessionKey":"s1","surface":"models","entities":[{"entityType":"Post","entityId":1},{"entityType":"User","entityId":2}]}},` +
		`{"kind":"feed","data":{"event":"click","sessionKey":"s1","feed":"models","page":"/models","entityType":"Model","entityId":9,"position":4,"pageIndex":1}}]`
	req := func() *http.Request {
		r := trackBatchRequest(t)
		r.Body = io.NopCloser(strings.NewReader(body))
		return r
	}
	rows := func(table string) float64 {
		return testutil.ToFloat64(s.Metrics.TrackBatchRows.WithLabelValues("serve", table))
	}
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), req())
	if proxied != 1 || len(tw.rows) != 0 || len(iw.rows) != 0 || tw.batches != 0 || iw.batches != 0 {
		t.Fatalf("rows sink off: proxied %d, tracker %d, inserts %d", proxied, len(tw.rows), len(iw.rows))
	}
	if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "track-feed-sampled")); n != 1 {
		t.Fatalf("track-feed-sampled fallbacks %v", n)
	}
	for _, table := range TrackBatchTables {
		if n := rows(table); n != 0 {
			t.Fatalf("rows sink off: %s rows %v", table, n)
		}
	}
	engine.TrackBatchSinks.FeedRows = true
	rec := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, req())
	if rec.Code != 200 || proxied != 1 {
		t.Fatalf("rows sink on: %d, proxied %d", rec.Code, proxied)
	}
	if len(tw.rows) != 1 || tw.rows[0].Table != "search" {
		t.Fatalf("tracker rows %+v", tw.rows)
	}
	want := []beacon.Write{
		{Table: "impressions", Sink: beacon.SinkClickHouse, Insert: 0, Body: []byte(`{"userId":0,"entityType":"Post","entityId":1,"sessionKey":"s1","surface":"models"}` + "\n" +
			`{"userId":0,"entityType":"User","entityId":2,"sessionKey":"s1","surface":"models"}`)},
		{Table: "feedEvents", Sink: beacon.SinkClickHouse, Insert: 0, Body: []byte(
			`{"time":"2026-05-28 21:26:40.000","event":"load","userId":0,"memberType":"undefined","sessionKey":"s1","feed":"models","page":"/models","sort":"Newest","pageIndex":0,"filters":{"period":"Week"},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}` + "\n" +
				`{"time":"2026-05-28 21:26:40.000","event":"click","userId":0,"memberType":"undefined","sessionKey":"s1","feed":"models","page":"/models","sort":"","pageIndex":1,"filters":{},"entityType":"Model","entityId":9,"position":4,"seenIds":[],"personalHotLead":null}`)},
	}
	if len(iw.rows) != len(want) {
		t.Fatalf("%d inserts: %+v", len(iw.rows), iw.rows)
	}
	for i := range want {
		if iw.rows[i].Table != want[i].Table || iw.rows[i].Insert != want[i].Insert || iw.rows[i].Sink != want[i].Sink || iw.rows[i].Rows != 2 || !bytes.Equal(iw.rows[i].Body, want[i].Body) {
			t.Errorf("insert %d: %+v\n%s", i, iw.rows[i], iw.rows[i].Body)
		}
	}
	if n := testutil.ToFloat64(s.Metrics.TrackBatchAnswered.WithLabelValues("serve", "impressions-feed-rows", "served")); n != 1 {
		t.Fatalf("served impressions-feed-rows %v", n)
	}
	// Each row once: the two impression rows (one insert), the two feed rows (one insert).
	for table, n := range map[string]float64{"search": 1, "actions": 0, "impressions": 2, "feedEvents": 2} {
		if got := rows(table); got != n {
			t.Errorf("serve rows %s = %v, want %v", table, got, n)
		}
	}
	// The insert queue has room for one of the batch's two inserts: proxied whole, nothing queued,
	// nothing counted.
	tw2, iw2 := &recordingWriter{}, &recordingWriter{room: 1}
	s.Writer, s.Inserts = tw2, iw2
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), req())
	if proxied != 2 || len(tw2.rows) != 0 || len(iw2.rows) != 0 || tw2.cancelled != 1 {
		t.Fatalf("insert queue short: proxied %d, tracker %d, inserts %d, released %d", proxied, len(tw2.rows), len(iw2.rows), tw2.cancelled)
	}
	for table, n := range map[string]float64{"search": 1, "actions": 0, "impressions": 2, "feedEvents": 2} {
		if got := rows(table); got != n {
			t.Errorf("after the short queue: serve rows %s = %v, want %v", table, got, n)
		}
	}
}

// Every rows series is seeded at 0 (path × table), and only those exist before any batch.
func TestTrackBatchRowsSeeded(t *testing.T) {
	m := NewMetrics(prometheus.NewRegistry())
	if n := testutil.CollectAndCount(m.TrackBatchRows); n != 8 {
		t.Fatalf("%d rows series, want 8", n)
	}
	for _, path := range []string{"shadow", "serve"} {
		for _, table := range []string{"search", "actions", "impressions", "feedEvents"} {
			if got := testutil.ToFloat64(m.TrackBatchRows.WithLabelValues(path, table)); got != 0 {
				t.Errorf("%s %s = %v", path, table, got)
			}
		}
	}
	if n := testutil.CollectAndCount(m.TrackerWrites); n != 7*4 {
		t.Fatalf("%d tracker writes series, want 7 tables × 4 results", n)
	}
	if n := testutil.CollectAndCount(m.TrackBatchInsertRows); n != 2*4 {
		t.Fatalf("%d insert rows series, want 2 tables × 4 results", n)
	}
	if n := testutil.CollectAndCount(m.TrackBatchInsertRetries); n != 2*3 {
		t.Fatalf("%d insert retries series, want 2 tables × 3 results", n)
	}
	for _, table := range []string{"impressions", "feedEvents"} {
		for _, r := range []string{"ok", "rejected", "failed"} {
			if got := testutil.ToFloat64(m.TrackBatchInsertRetries.WithLabelValues(table, r)); got != 0 {
				t.Errorf("insert retries %s %s = %v", table, r, got)
			}
		}
	}
	for _, table := range []string{"impressions", "feedEvents"} {
		for _, r := range []string{"ok", "rejected", "failed", "dropped"} {
			if got := testutil.ToFloat64(m.TrackBatchInsertRows.WithLabelValues(table, r)); got != 0 {
				t.Errorf("insert rows %s %s = %v", table, r, got)
			}
		}
	}
}

// A batch is queued in both writers or in neither: when the insert queue cannot take the batch's
// impression inserts, the tracker rows already reserved are released, nothing is queued, and the
// whole request goes to Node (`track-queue-full`); the same when the tracker queue is the short one.
func TestTrackBatchQueuedInBothWritersOrNeither(t *testing.T) {
	body := `[{"kind":"search","data":{"query":"q","index":"i"}},` +
		`{"kind":"impression","data":{"sessionKey":"s","entities":[{"entityType":"Post","entityId":1}]}},` +
		`{"kind":"impression","data":{"sessionKey":"s","entities":[{"entityType":"Post","entityId":2}]}}]`
	for _, c := range []struct {
		name                 string
		trackerRoom, insRoom int
		served               bool
		trackerReserves      int
	}{
		{"insert queue one short", 5, 1, false, 1},
		{"tracker queue full", 0, 5, false, 1},
		{"both have room", 1, 2, true, 1},
	} {
		proxied := 0
		backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied++; w.WriteHeader(299) })
		engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true, TrackBatchSinks: beacon.Sinks{Impressions: true},
			Now: func() time.Time { return golden.GoldenNow }}
		s, _ := newServer(t, engine, backend)
		tw, iw := &recordingWriter{room: c.trackerRoom}, &recordingWriter{room: c.insRoom}
		if c.trackerRoom == 0 {
			// room 0 is "no limit" in the recorder: a full queue is one that takes nothing.
			tw.room = -1
		}
		s.Writer, s.Inserts = tw, iw
		r := trackBatchRequest(t)
		r.Body = io.NopCloser(strings.NewReader(body))
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, r)
		if c.served {
			if rec.Code != 200 || proxied != 0 || len(tw.rows) != 1 || len(iw.rows) != 2 || tw.cancelled+iw.cancelled != 0 {
				t.Errorf("%s: %d proxied %d, %d tracker rows, %d inserts, %d cancelled", c.name, rec.Code, proxied, len(tw.rows), len(iw.rows), tw.cancelled+iw.cancelled)
			}
			continue
		}
		if rec.Code != 299 || proxied != 1 || len(tw.rows) != 0 || len(iw.rows) != 0 {
			t.Errorf("%s: %d proxied %d, %d tracker rows, %d inserts", c.name, rec.Code, proxied, len(tw.rows), len(iw.rows))
		}
		if c.insRoom < 2 && tw.cancelled != 1 {
			t.Errorf("%s: the tracker reservation was not released (%d)", c.name, tw.cancelled)
		}
		if tw.batches != c.trackerReserves {
			t.Errorf("%s: %d tracker reservations", c.name, tw.batches)
		}
		if n := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "track-queue-full")); n != 1 {
			t.Errorf("%s: track-queue-full %v", c.name, n)
		}
	}
}

func TestInsertOf(t *testing.T) {
	got := InsertOf([]beacon.Write{{Table: "impressions", Body: []byte(`{"a":1}`), Insert: 4}, {Table: "impressions", Body: []byte(`{"a":2}`), Insert: 4}})
	if got.Table != "impressions" || got.Sink != beacon.SinkClickHouse || got.Insert != 4 || got.Rows != 2 || string(got.Body) != "{\"a\":1}\n{\"a\":2}" {
		t.Fatalf("%+v %q", got, got.Body)
	}
}

// A served request with rows for a writer this process was not given falls back whole (`no-writer`)
// instead of answering 200 and dropping them: a track batch with tracker rows and no tracker writer,
// one with impression inserts and no insert writer (its tracker rows are not reserved either), and a
// ping or pulse row with no tracker writer. A request with no rows for the missing writer is served.
func TestServeNoWriterFallsBack(t *testing.T) {
	search := `[{"kind":"search","data":{"query":"q","index":"i"}}]`
	mixed := `[{"kind":"search","data":{"query":"q","index":"i"}},` +
		`{"kind":"impression","data":{"sessionKey":"s","entities":[{"entityType":"Post","entityId":1}]}}]`
	for _, c := range []struct {
		name               string
		body               string
		noTracker, noInsrt bool
		served             bool
	}{
		{"tracker rows, no tracker writer", search, true, false, false},
		{"impression inserts, no insert writer", mixed, false, true, false},
		{"tracker rows only, no insert writer", search, false, true, true},
	} {
		proxied := 0
		backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied++; w.WriteHeader(299) })
		engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true, TrackBatchSinks: beacon.Sinks{Impressions: true},
			Now: func() time.Time { return golden.GoldenNow }}
		s, _ := newServer(t, engine, backend)
		tw, iw := &recordingWriter{}, &recordingWriter{}
		s.Writer, s.Inserts = tw, iw
		if c.noTracker {
			s.Writer = nil
		}
		if c.noInsrt {
			s.Inserts = nil
		}
		r := trackBatchRequest(t)
		r.Body = io.NopCloser(strings.NewReader(c.body))
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, r)
		fellBack := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("track-batch", "serve", "no-writer"))
		if c.served {
			if rec.Code != 200 || proxied != 0 || len(tw.rows) != 1 || fellBack != 0 {
				t.Errorf("%s: %d proxied %d, %d tracker rows, no-writer %v", c.name, rec.Code, proxied, len(tw.rows), fellBack)
			}
			continue
		}
		if rec.Code != 299 || proxied != 1 || len(tw.rows)+len(iw.rows) != 0 || tw.batches+iw.batches != 0 || fellBack != 1 {
			t.Errorf("%s: %d proxied %d, %d+%d rows, %d+%d reservations, no-writer %v", c.name, rec.Code, proxied,
				len(tw.rows), len(iw.rows), tw.batches, iw.batches, fellBack)
		}
	}
	// Ping and pulse: every served fixture with a row falls back with no tracker writer.
	pings := 0
	for _, fx := range golden.LoadFixtures(t, golden.Dir) {
		if fx.Endpoint == beacon.EndpointTrackBatch || fx.Fallback != "" || len(fx.Expect.Writes) == 0 {
			continue
		}
		proxied := 0
		backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied++; w.WriteHeader(299) })
		s, _ := newServer(t, fx.Engine(), backend)
		s.Writer = nil
		hreq, _ := fx.HTTPRequest(t)
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, hreq)
		if rec.Code != 299 || proxied != 1 || testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues(fx.Endpoint, "serve", "no-writer")) != 1 {
			t.Errorf("%s/%s: %d proxied %d", fx.Endpoint, fx.Name, rec.Code, proxied)
		}
		pings++
	}
	if pings < 10 {
		t.Fatalf("only %d ping/pulse fixtures with a row", pings)
	}
}

// rollDueFixture is ping/fallback-roll-due: a shared-slot session whose token was issued long before
// GoldenNow minus UPDATE_AGE_MS, so getServerAuthSession would roll it.
func rollDueFixture(t *testing.T) *golden.Fixture {
	t.Helper()
	for _, f := range golden.LoadFixtures(t, golden.Dir) {
		if f.Endpoint == beacon.EndpointPing && f.Name == "fallback-roll-due" {
			return &f
		}
	}
	t.Fatal("fixture ping/fallback-roll-due missing")
	return nil
}

// A ping whose session token is due a rolling refresh. With BEACON_GO_PING_SERVE_ROLL_DUE off (the
// default) it is proxied to the Node app as `session-roll-due`, unchanged from before the switch. On,
// it is answered here: Node's status, headers, body and pageViews row (literals written from ping.ts
// and PublicEndpoint, and the fixture's recorded Node answer), with no Set-Cookie and nothing proxied.
func TestPingServeRollDue(t *testing.T) {
	fx := rollDueFixture(t)
	const row = `{"userId":1001,"memberType":"gold","ip":"203.0.113.7","pageId":"/models/[id]/[[...slug]]",` +
		`"path":"/models/123/some-slug","host":"www.example.test","country":"US","ads":true,"duration":12345,` +
		`"windowWidth":1920,"windowHeight":1080}`
	wantHeaders := map[string]string{
		"Access-Control-Allow-Origin":  "*",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
		"Access-Control-Allow-Methods": "POST",
		"Vary":                         "Authorization, Cookie",
		"Cache-Control":                "max-age=0, private, no-cache",
	}
	for _, on := range []bool{false, true} {
		proxied := 0
		backend := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			proxied++
			w.WriteHeader(299)
		})
		engine := fx.Engine()
		engine.PingServeRollDue = on
		s, w := newServer(t, engine, backend)
		hreq, _ := fx.HTTPRequest(t)
		rec := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(rec, hreq)
		fellBack := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("ping", "serve", "session-roll-due"))
		served := testutil.ToFloat64(s.Metrics.Requests.WithLabelValues("ping", "served"))
		if !on {
			if rec.Code != 299 || proxied != 1 || fellBack != 1 || served != 0 || len(w.rows) != 0 {
				t.Fatalf("off: status %d, proxied %d, session-roll-due %v, served %v, %d rows; want 299, 1, 1, 0, 0",
					rec.Code, proxied, fellBack, served, len(w.rows))
			}
			continue
		}
		if rec.Code != http.StatusOK || proxied != 0 || fellBack != 0 || served != 1 {
			t.Fatalf("on: status %d, proxied %d, session-roll-due %v, served %v; want 200, 0, 0, 1", rec.Code, proxied, fellBack, served)
		}
		if b := rec.Body.String(); b != "" {
			t.Errorf("on: body %q, want empty", b)
		}
		for k, v := range wantHeaders {
			if got := rec.Header().Get(k); got != v {
				t.Errorf("on: %s = %q, want %q", k, got, v)
			}
		}
		if v, ok := rec.Header()["Set-Cookie"]; ok {
			t.Errorf("on: Set-Cookie %q; this service never sets cookies", v)
		}
		if len(w.rows) != 1 || w.rows[0].Table != beacon.TablePageViews || string(w.rows[0].Body) != row {
			t.Fatalf("on: rows %+v, want one pageViews row %s", w.rows, row)
		}
		out := beacon.Outcome{Response: beacon.Response{Status: rec.Code, Body: rec.Body.String()}, Writes: w.rows}
		for _, name := range beacon.ComparedHeaders {
			if v := rec.Header().Get(name); v != "" {
				out.Response.Headers = append(out.Response.Headers, beacon.Header{Name: name, Value: v})
			}
		}
		fx.CheckOutcome(t, out)
	}
}

// The shadow comparison keeps counting a roll-due ping as `session-roll-due` with the serve switch on
// or off: Node's sampled answer to it carries the roll's Set-Cookie, which a served answer never has.
// The fixture's recorded Node answer has none (its generator has no hub), so a served computation
// would read as a match here: only the fallback count tells the two apart.
func TestPingServeRollDueShadowStillFallsBack(t *testing.T) {
	fx := rollDueFixture(t)
	for _, on := range []bool{false, true} {
		engine := fx.Engine()
		engine.PingServeRollDue = on
		s, w := newServer(t, engine, nil)
		mux := InternalMux(s, http.NotFoundHandler())
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodPost, ShadowPath(beacon.EndpointPing), strings.NewReader(fx.Shadow)))
		if rec.Code != http.StatusAccepted {
			t.Fatalf("on %v: sample %d", on, rec.Code)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := s.Close(ctx); err != nil {
			t.Fatal(err)
		}
		cancel()
		if got := testutil.ToFloat64(s.Metrics.Fallbacks.WithLabelValues("ping", "shadow", "session-roll-due")); got != 1 {
			t.Errorf("on %v: shadow session-roll-due = %v, want 1", on, got)
		}
		if got := testutil.ToFloat64(s.Metrics.ShadowCompare.WithLabelValues("ping", "match")); got != 0 {
			t.Errorf("on %v: shadow match = %v, want 0", on, got)
		}
		if len(w.rows) != 0 {
			t.Fatalf("on %v: the shadow path wrote %d rows", on, len(w.rows))
		}
	}
}
