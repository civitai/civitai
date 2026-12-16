package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
	"github.com/civitai/civitai/apps/beacon-go/internal/config"
	"github.com/civitai/civitai/apps/beacon-go/internal/server"
)

// insertWriter's failure path end to end: a 503 then a 200 logs ONE structured line for the failed
// attempt (table, attempt, status, class, pod; exactly those fields, so no row content can ride along),
// retries once, and counts the retried insert as ok under beacon_go_track_batch_insert_retries_total
// while its rows count ok. Red at the base (no retry, no log line, no counter).
func TestInsertWriterLogsAndRetries(t *testing.T) {
	const privateRow = `{"userId":4242,"sessionKey":"do-not-log-me"}`
	calls := 0
	ch := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer ch.Close()
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	metrics := server.NewMetrics(prometheus.NewRegistry())
	w := insertWriter(&config.Config{ClickHouseHost: ch.URL, ClickHouseUsername: "u", ClickHousePassword: "p", ClickHouseWorkers: 1, ClickHouseQueue: 2}, metrics, log)
	if !w.Enqueue(beacon.Write{Table: beacon.TableFeedEvents, Body: []byte(privateRow), Sink: beacon.SinkClickHouse, Rows: 1}) {
		t.Fatal("insert refused")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := w.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("%d POSTs, want 2", calls)
	}
	if strings.Contains(buf.String(), "do-not-log-me") || strings.Contains(buf.String(), "4242") {
		t.Fatalf("row content logged: %s", buf.String())
	}
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 1 {
		t.Fatalf("%d log lines, want 1: %s", len(lines), buf.String())
	}
	var rec map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &rec); err != nil {
		t.Fatal(err)
	}
	pod := podName()
	want := map[string]any{"level": "WARN", "msg": "clickhouse insert attempt failed", "table": "feedEvents",
		"attempt": float64(1), "max_attempts": float64(2), "status": float64(503), "class": "http_503", "pod": pod, "suppressed": float64(0)}
	delete(rec, "time")
	if len(rec) != len(want) {
		t.Fatalf("log fields %v, want exactly %v", rec, want)
	}
	for k, v := range want {
		if rec[k] != v {
			t.Fatalf("log %s = %v, want %v (line %s)", k, rec[k], v, lines[0])
		}
	}
	if n := testutil.ToFloat64(metrics.TrackBatchInsertRetries.WithLabelValues(beacon.TableFeedEvents, "ok")); n != 1 {
		t.Fatalf("retries ok %v, want 1", n)
	}
	if n := testutil.ToFloat64(metrics.TrackBatchInsertRows.WithLabelValues(beacon.TableFeedEvents, "ok")); n != 1 {
		t.Fatalf("ok rows %v, want 1", n)
	}
}

// During an outage every attempt fails: one (table, class) pair logs at most one line per second,
// the next line carrying how many were skipped; another table or class is not held back by it.
func TestInsertFailureLoggerThrottles(t *testing.T) {
	var buf bytes.Buffer
	now := time.Unix(1000, 0)
	logf := insertFailureLogger(slog.New(slog.NewJSONHandler(&buf, nil)), "pod-a", func() time.Time { return now })
	for range 5 {
		logf("impressions", 1, 503, nil)
	}
	logf("feedEvents", 1, 503, nil)
	logf("impressions", 2, 502, nil)
	now = now.Add(insertFailureEvery)
	logf("impressions", 1, 503, nil)
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	got := make([]string, 0, len(lines))
	for _, l := range lines {
		var rec map[string]any
		if err := json.Unmarshal([]byte(l), &rec); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%v/%v/%v", rec["table"], rec["class"], rec["suppressed"]))
	}
	want := "[impressions/http_503/0 feedEvents/http_503/0 impressions/http_502/0 impressions/http_503/4]"
	if fmt.Sprint(got) != want {
		t.Fatalf("lines %v, want %s", got, want)
	}
}
