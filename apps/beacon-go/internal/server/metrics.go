package server

import (
	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
	"github.com/civitai/civitai/apps/beacon-go/internal/shadow"
	"github.com/civitai/civitai/apps/beacon-go/internal/tracker"
)

// EndpointLabel names the endpoint label. Not `endpoint`: that is a reserved scrape target label (set
// to the scrape port's name), which overwrites a series' own `endpoint` and moves ours to
// `exported_endpoint` — the same reason feed-go's series use `feed_endpoint`.
const EndpointLabel = "beacon_endpoint"

// Endpoints are the label values: one per beacon.
var Endpoints = []string{beacon.EndpointPing, beacon.EndpointPulse, beacon.EndpointTrackBatch}

// Tables are the tables the beacons write: the tracker tables, and `impressions` and `feedEvents`,
// inserted directly (their beacon_go_tracker_writes_total counts inserts, not rows: one per
// impression event, one per batch's feed rows; beacon_go_track_batch_insert_rows_total counts their
// rows by result).
var Tables = []string{beacon.TablePageViews, beacon.TableViews, beacon.TableModelViewSources, beacon.TableSearch, beacon.TableActions, beacon.TableImpressions, beacon.TableFeedEvents}

// TrackBatchTables are the tables a /api/track/batch batch writes: the `table` label of
// beacon_go_track_batch_rows_total.
var TrackBatchTables = []string{beacon.TableSearch, beacon.TableActions, beacon.TableImpressions, beacon.TableFeedEvents}

// TrackBatchRowPaths are the `path` label of beacon_go_track_batch_rows_total.
var TrackBatchRowPaths = []string{"shadow", "serve"}

// InsertTables are the tables written by direct ClickHouse insert: the `table` label of
// beacon_go_track_batch_insert_rows_total.
var InsertTables = []string{beacon.TableImpressions, beacon.TableFeedEvents}

// Metrics are the beacon_go_* series. Every label takes values from a fixed set.
type Metrics struct {
	// Requests counts served-path requests by outcome: served | fallback | error.
	Requests *prometheus.CounterVec
	// RequestDuration is, per request counted in Requests, the seconds from the handler's start to
	// that count, by the same endpoint and outcome (Server.count does both, so per label pair its
	// _count equals Requests). A fallback's excludes the proxied Node round trip.
	RequestDuration *prometheus.HistogramVec
	// Fallbacks counts fallbacks (served and shadow) by reason (internal/fallback reasons).
	Fallbacks *prometheus.CounterVec
	// ShadowCompare counts shadow comparisons by result (shadow.Results).
	ShadowCompare *prometheus.CounterVec
	// ShadowDiffs counts, per mismatching sample, each field that differed (shadow.Verdict.Diffs,
	// folded onto a fixed set by DiffField).
	ShadowDiffs *prometheus.CounterVec
	// TrackerWrites counts rows sent to the tracker by table and result (tracker.Results).
	TrackerWrites *prometheus.CounterVec
	// TrackerSendSeconds is, per sent row, the time from a worker taking it to its result (every
	// attempt and the waits between them), by table. It is what the worker pool is sized against.
	TrackerSendSeconds *prometheus.HistogramVec
	// Panics counts recovered panics by where they happened: serve | shadow.
	Panics               *prometheus.CounterVec
	RevocationReadErrors prometheus.Counter
	JWKSRefresh          *prometheus.CounterVec
	JWKSStale            prometheus.Counter
	// SessionCookieSlot counts resolved sessions by the cookie slot they were read from (auth.CookieSlot).
	SessionCookieSlot *prometheus.CounterVec
	// TrackBatchAnswered counts the /api/track/batch batches this service answers, by path, the
	// optional sinks each one needs (beacon.SinkLabels) and result: `served` (serve), `match` |
	// `mismatch` (shadow, computed with every sink). With beacon_go_shadow_compare_total it gives the
	// served share a serve configuration would have: the batches whose sinks it switches on, over all
	// compared batches. A match ratio alone cannot say how much traffic it covers.
	TrackBatchAnswered *prometheus.CounterVec
	// TrackBatchRows counts /api/track/batch rows, once per row, by path and table: `serve`, the rows
	// of each batch served, counted when its writers' queues took them (an impression or feed insert
	// counts each of its rows), before any is sent; `shadow`, the rows this service computed for each
	// compared batch it would answer (a match or a mismatch, never a fallback). Beside the Node app's
	// own row counts it gives a balance per table: a served row is one Node did not write.
	//
	// What became of the served rows is counted by result where they are sent, so per table, once
	// every queued row has its result (the queues drained, or Close gave up and counted the rest as
	// dropped):
	//
	//	search, actions (one tracker POST per row):
	//	  rows_total{path="serve",table} == sum by (table) of beacon_go_tracker_writes_total{table,result}
	//	impressions, feedEvents (direct inserts of several rows):
	//	  rows_total{path="serve",table} == sum by (table) of TrackBatchInsertRows{table,result}
	//
	// beacon_go_tracker_writes_total cannot balance the inserted tables: it counts an insert once
	// whatever its row count. Each side is a per-pod counter, so the balance holds per pod and over
	// any window that starts and ends with the queues empty; in between the two differ by the rows
	// still queued or being sent.
	TrackBatchRows *prometheus.CounterVec
	// TrackBatchInsertRows counts the rows of the direct ClickHouse inserts (serve mode only), by
	// table (InsertTables) and the insert's result (tracker.Results): each insert adds its row count
	// once its result is known (ok; rejected, a 4xx; failed, a 5xx or a network error on both of
	// its attempts (tracker.InsertAttempts); dropped, the queue refused it, the writer had closed when its reservation
	// committed, or Close gave up on it queued or in flight). Only /api/track/batch writes these
	// tables, so it balances beacon_go_track_batch_rows_total{path="serve"} (see TrackBatchRows).
	TrackBatchInsertRows *prometheus.CounterVec
	// TrackBatchInsertRetries counts the direct ClickHouse inserts that were sent a second time (after
	// a 5xx or a transport error on the first attempt; tracker.InsertAttempts), by table and the
	// insert's final result (ok: the retry went through; rejected; failed: the retry failed too). One
	// count per insert, not per row. Its `failed` share is also in TrackBatchInsertRows{result="failed"}.
	TrackBatchInsertRetries *prometheus.CounterVec
}

// RetryResults are the results Send can give a retried insert (TrackBatchInsertRetries). Send never
// returns dropped; a retry cut short when Close gives up counts failed here, while the insert itself
// is counted dropped in TrackBatchInsertRows.
var RetryResults = []string{tracker.ResultOK, tracker.ResultRejected, tracker.ResultFailed}

// TrackBatchAnsweredResults are TrackBatchAnswered's results per path.
var TrackBatchAnsweredResults = map[string][]string{"serve": {"served"}, "shadow": {"match", "mismatch"}}

// NewMetrics registers the series on reg and seeds every fixed label combination at 0, so "none"
// reads as 0 rather than as an absent series.
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		Requests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_requests_total",
			Help: "Beacon requests on the public listener, by endpoint and outcome (served | fallback | error).",
		}, []string{EndpointLabel, "outcome"}),
		RequestDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "beacon_go_request_duration_seconds",
			Help:    "Seconds from a public beacon request's start to its beacon_go_requests_total count, by endpoint and outcome (served | fallback | error); a fallback's excludes the proxied Node round trip.",
			Buckets: RequestDurationBuckets,
		}, []string{EndpointLabel, "outcome"}),
		Fallbacks: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_fallback_total",
			Help: "Requests this service would not answer itself (served: proxied to the Node app; shadow: counted), by endpoint, path (serve | shadow) and reason.",
		}, []string{EndpointLabel, "path", "reason"}),
		ShadowCompare: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_shadow_compare_total",
			Help: "Shadow samples by endpoint and result: match, mismatch_{status,headers,body,writes} (response and tracker write payloads compared byte for byte), fallback, invalid, error, dropped.",
		}, []string{EndpointLabel, "result"}),
		ShadowDiffs: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_shadow_diffs_total",
			Help: "Fields that differed in mismatching shadow samples, by endpoint and field.",
		}, []string{EndpointLabel, "field"}),
		TrackerWrites: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_tracker_writes_total",
			Help: "Rows sent to the ClickHouse tracker (serve mode only), by table and result (ok | rejected | failed | dropped).",
		}, []string{"table", "result"}),
		TrackerSendSeconds: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "beacon_go_tracker_send_seconds",
			Help:    "Per row sent to the ClickHouse tracker (serve mode only): seconds from a worker taking it to its result, every attempt and retry wait included, by table.",
			Buckets: TrackerSendBuckets,
		}, []string{"table"}),
		Panics: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_panics_total",
			Help: "Recovered panics, by where (serve | shadow).",
		}, []string{"where"}),
		RevocationReadErrors: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "beacon_go_revocation_read_errors_total",
			Help: "Revocation registry reads that failed; each such request falls back (revocation-unavailable).",
		}),
		JWKSRefresh: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_jwks_refresh_total",
			Help: "Periodic JWKS refreshes, by result (ok | error).",
		}, []string{"result"}),
		JWKSStale: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "beacon_go_jwks_stale_total",
			Help: "Times the JWKS key set was dropped for staleness (sessions verify as signed out until a fetch succeeds).",
		}),
		SessionCookieSlot: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_session_cookie_slot_total",
			Help: "Sessions resolved from a session cookie, by the cookie slot they were read from (host | shared).",
		}, []string{"slot"}),
		TrackBatchAnswered: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_track_batch_answered_total",
			Help: "/api/track/batch batches this service answers, by path (serve | shadow), the optional sinks the batch needs (core | impressions | feed | impressions-feed | feed-rows | impressions-feed-rows) and result (serve: served; shadow: match | mismatch).",
		}, []string{"path", "sinks", "result"}),
		TrackBatchRows: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_track_batch_rows_total",
			Help: "/api/track/batch rows, one count per row, by path (serve: rows of served batches its writers took; shadow: rows computed for compared batches this service would answer) and table (search | actions | impressions | feedEvents).",
		}, []string{"path", "table"}),
		TrackBatchInsertRows: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_track_batch_insert_rows_total",
			Help: "Rows of the direct ClickHouse inserts (serve mode only), by table (impressions | feedEvents) and the insert's result (ok | rejected | failed | dropped), counted once the result is known. Per table it sums to beacon_go_track_batch_rows_total{path=\"serve\"} once the queue is drained.",
		}, []string{"table", "result"}),
		TrackBatchInsertRetries: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "beacon_go_track_batch_insert_retries_total",
			Help: "Direct ClickHouse inserts (serve mode only) sent a second time after a 5xx or a transport error, by table (impressions | feedEvents) and the insert's final result (ok | rejected | failed). One per insert.",
		}, []string{"table", "result"}),
	}
	reg.MustRegister(m.Requests, m.RequestDuration, m.Fallbacks, m.ShadowCompare, m.ShadowDiffs, m.TrackerWrites, m.TrackerSendSeconds, m.Panics,
		m.RevocationReadErrors, m.JWKSRefresh, m.JWKSStale, m.SessionCookieSlot, m.TrackBatchAnswered, m.TrackBatchRows,
		m.TrackBatchInsertRows, m.TrackBatchInsertRetries)
	for _, table := range InsertTables {
		for _, r := range tracker.Results {
			m.TrackBatchInsertRows.WithLabelValues(table, r)
		}
		for _, r := range RetryResults {
			m.TrackBatchInsertRetries.WithLabelValues(table, r)
		}
	}
	for _, path := range TrackBatchRowPaths {
		for _, table := range TrackBatchTables {
			m.TrackBatchRows.WithLabelValues(path, table)
		}
	}
	for path, results := range TrackBatchAnsweredResults {
		for _, sinks := range beacon.SinkLabels {
			for _, r := range results {
				m.TrackBatchAnswered.WithLabelValues(path, sinks, r)
			}
		}
	}
	for _, s := range []string{"host", "shared"} {
		m.SessionCookieSlot.WithLabelValues(s)
	}
	for _, e := range Endpoints {
		for _, o := range []string{"served", "fallback", "error"} {
			m.Requests.WithLabelValues(e, o)
			m.RequestDuration.WithLabelValues(e, o)
		}
		for _, r := range shadow.Results {
			m.ShadowCompare.WithLabelValues(e, r)
		}
	}
	for _, t := range Tables {
		for _, r := range tracker.Results {
			m.TrackerWrites.WithLabelValues(t, r)
		}
		m.TrackerSendSeconds.WithLabelValues(t)
	}
	for _, w := range []string{"serve", "shadow"} {
		m.Panics.WithLabelValues(w)
	}
	for _, r := range []string{"ok", "error"} {
		m.JWKSRefresh.WithLabelValues(r)
	}
	return m
}

// RequestDurationBuckets span a request answered in well under a millisecond to the compute budget
// (DefaultComputeBudget, 2s): feed-go's feed_go_request_duration_seconds progression, with two
// sub-5ms buckets, since a beacon is usually answered in under 100ms.
var RequestDurationBuckets = []float64{0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5}

// TrackerSendBuckets span one fast POST (milliseconds) to three attempts that each hit the per-attempt
// timeout (tracker.AttemptTimeout) plus the retry waits.
var TrackerSendBuckets = []float64{0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 35}

// countRows adds each write of a /api/track/batch batch to TrackBatchRows under path and its table.
// The tables are this service's own constants (TrackBatchTables), never a request's.
func (m *Metrics) countRows(path string, writes []beacon.Write) {
	for _, w := range writes {
		m.TrackBatchRows.WithLabelValues(path, w.Table).Inc()
	}
}

// TrackerQueueDepth is the beacon_go_tracker_queue_depth gauge (serve mode only): the rows waiting in
// the tracker queue, read from depth at each scrape.
func TrackerQueueDepth(depth func() int) prometheus.GaugeFunc {
	return prometheus.NewGaugeFunc(prometheus.GaugeOpts{
		Name: "beacon_go_tracker_queue_depth",
		Help: "Rows waiting in the tracker queue (serve mode only); a full queue drops the row (beacon_go_tracker_writes_total{result=\"dropped\"}).",
	}, func() float64 { return float64(depth()) })
}

// diffFields is the fixed set a diff is counted under; anything else is `other`.
var diffFields = func() map[string]bool {
	m := map[string]bool{"status": true, "body": true, "writes:count": true, shadow.DiffPointsViews: true}
	for _, d := range shadow.HotLeadDiffs {
		m[d] = true
	}
	for _, h := range beacon.ComparedHeaders {
		m["header:"+h] = true
	}
	rows := map[string][]string{
		beacon.TablePageViews:        {"userId", "memberType", "ip", "pageId", "path", "host", "country", "ads", "duration", "windowWidth", "windowHeight"},
		beacon.TableViews:            {"userId", "ip", "userAgent", "type", "entityType", "entityId", "ads", "nsfw", "details", "nsfwLevel", "browsingLevel"},
		beacon.TableModelViewSources: {"modelId", "source"},
		beacon.TableSearch:           {"userId", "ip", "userAgent", "query", "index", "filters"},
		beacon.TableActions:          {"userId", "ip", "userAgent", "type", "reason", "details"},
		beacon.TableImpressions:      {"userId", "entityType", "entityId", "sessionKey", "surface"},
		beacon.TableFeedEvents:       {"time", "event", "userId", "memberType", "sessionKey", "feed", "page", "sort", "pageIndex", "filters", "entityType", "entityId", "position", "seenIds", "personalHotLead"},
	}
	for table, keys := range rows {
		for _, k := range append(keys, "table", "order", "unparsed") {
			m["write:"+table+":"+k] = true
		}
	}
	return m
}()

// DiffField folds a Verdict diff onto the fixed label set.
func DiffField(d string) string {
	if diffFields[d] {
		return d
	}
	return "other"
}
