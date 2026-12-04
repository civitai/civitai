package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
	"github.com/civitai/civitai/apps/beacon-go/internal/golden"
	"github.com/civitai/civitai/apps/beacon-go/internal/tracker"
)

// The served rows balance against the writers' per-row results (metrics.go, TrackBatchRows): one
// batch served through REAL writers (the tracker client and the ClickHouse insert client, wired to
// the metrics as main wires them) whose ClickHouse answers the impressions inserts 200 and the
// feedEvents insert 500. Once both writers drained, per table:
// rows_total{serve} == the per-row results (tracker writes for search, insert rows for the inserted
// tables), with literal values: search 1 ok; impressions 3 rows ok (2 inserts); feedEvents 2 rows
// failed (1 insert). beacon_go_tracker_writes_total alone counts the inserts (2 and 1), which is why
// it cannot balance the inserted tables.
func TestTrackBatchServedRowsBalanceTheWriters(t *testing.T) {
	trackerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }))
	defer trackerSrv.Close()
	ch := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if strings.Contains(r.URL.Query().Get("query"), beacon.TableFeedEvents) {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(200)
	}))
	defer ch.Close()

	engine := &beacon.Engine{Sessions: nilSessions{}, TrackerEnabled: true, Now: func() time.Time { return golden.GoldenNow },
		TrackBatchSinks: beacon.Sinks{Impressions: true, Feed: true, FeedRows: true},
		FeedSampleRate:  func() (float64, float64, bool) { return 1, 1, true }}
	s, _ := newServer(t, engine, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(299) }))
	m := s.Metrics
	tw := &tracker.Client{BaseURL: trackerSrv.URL, HTTP: trackerSrv.Client(),
		Record: func(table, result string) { m.TrackerWrites.WithLabelValues(table, result).Inc() }}
	iw := tracker.NewClickHouse(ch.URL, "u", "p", ch.Client())
	iw.Record = func(table, result string) { m.TrackerWrites.WithLabelValues(table, result).Inc() }
	iw.RecordRows = func(table, result string, rows int) {
		m.TrackBatchInsertRows.WithLabelValues(table, result).Add(float64(rows))
	}
	tw.Start(1, 8)
	iw.Start(1, 8)
	s.Writer, s.Inserts = tw, iw

	body := `[{"kind":"feed","data":{"event":"load","sessionKey":"s1","feed":"models","page":"/models"}},` +
		`{"kind":"search","data":{"query":"q","index":"i"}},` +
		`{"kind":"impression","data":{"sessionKey":"s1","surface":"models","entities":[{"entityType":"Post","entityId":1},{"entityType":"User","entityId":2}]}},` +
		`{"kind":"impression","data":{"sessionKey":"s1","surface":"models","entities":[{"entityType":"Post","entityId":3}]}},` +
		`{"kind":"feed","data":{"event":"click","sessionKey":"s1","feed":"models","page":"/models","entityType":"Model","entityId":9,"position":4,"pageIndex":1}}]`
	r := trackBatchRequest(t)
	r.Body = io.NopCloser(strings.NewReader(body))
	rec := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(rec, r)
	if rec.Code != 200 {
		t.Fatalf("not served: %d", rec.Code)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, w := range []*tracker.Client{tw, iw} {
		if a, err := w.Close(ctx); err != nil || a.Total() != 0 {
			t.Fatalf("drain: %+v %v", a, err)
		}
	}

	served := func(table string) float64 {
		return testutil.ToFloat64(m.TrackBatchRows.WithLabelValues("serve", table))
	}
	writes := func(table, result string) float64 {
		return testutil.ToFloat64(m.TrackerWrites.WithLabelValues(table, result))
	}
	insertRows := func(table, result string) float64 {
		return testutil.ToFloat64(m.TrackBatchInsertRows.WithLabelValues(table, result))
	}
	for _, c := range []struct {
		table                       string
		served                      float64
		ok, rejected, failed, drops float64
		perRow                      func(table, result string) float64
	}{
		{"search", 1, 1, 0, 0, 0, writes},
		{"actions", 0, 0, 0, 0, 0, writes},
		{"impressions", 3, 3, 0, 0, 0, insertRows},
		{"feedEvents", 2, 0, 0, 2, 0, insertRows},
	} {
		got := []float64{c.perRow(c.table, "ok"), c.perRow(c.table, "rejected"), c.perRow(c.table, "failed"), c.perRow(c.table, "dropped")}
		if served(c.table) != c.served || got[0] != c.ok || got[1] != c.rejected || got[2] != c.failed || got[3] != c.drops {
			t.Errorf("%s: served %v, per-row ok/rejected/failed/dropped %v, want %v and %v/%v/%v/%v",
				c.table, served(c.table), got, c.served, c.ok, c.rejected, c.failed, c.drops)
		}
		if sum := got[0] + got[1] + got[2] + got[3]; sum != served(c.table) {
			t.Errorf("%s: served %v rows, writers settled %v", c.table, served(c.table), sum)
		}
	}
	// Per insert, not per row.
	if writes("impressions", "ok") != 2 || writes("feedEvents", "failed") != 1 {
		t.Errorf("inserts: impressions ok %v, feedEvents failed %v; want 2 and 1", writes("impressions", "ok"), writes("feedEvents", "failed"))
	}
}
