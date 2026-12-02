package tracker

import (
	"crypto/rand"
	"net/http"
	"net/url"
	"strings"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// ClickHouseSettings are the settings the Node app's shared client sends with every request
// (packages/civitai-clickhouse/src/client.ts createClickhouseClient's clickhouse_settings): an
// asynchronous insert that does not wait for the flush, so the server batches the many small inserts.
var ClickHouseSettings = [][2]string{
	{"async_insert", "1"},
	{"wait_for_async_insert", "0"},
	{"output_format_json_quote_64bit_integers", "0"},
}

// DedupSettings make a retried insert idempotent (beacon-go only; the Node client neither retries nor
// deduplicates). Every attempt of one insert carries the same insert_deduplication_token
// (DedupTokenParam, one random value per insert), so when an attempt that failed in transport or with
// a 5xx had in fact been applied, the retry's block is dropped as a duplicate:
//   - async_insert_deduplicate=1: deduplicate async inserts (off in the server's profile; under
//     deduplicate_insert=backward_compatible_choice this turns it on). The dedup window for async
//     inserts is the server's replicated_deduplication_window_for_async_inserts (the last 10000
//     deduplicated async inserts, within 7 days; read 2026-12-02, the tables do not override it).
//     Only inserts that ask for dedup (beacon-go's) fill it, and the retry comes at most ~11 s
//     after the attempt it repeats, so the window holds while beacon-go sends fewer than ~900
//     inserts per second to a table (not measured at 100%).
//   - deduplicate_blocks_in_dependent_materialized_views=1: the same for the blocks the insert pushes
//     into materialized views (impressions -> daily_impressions_mv -> daily_impressions). A block
//     dropped as a duplicate at the source is not pushed to its views at all, which is what keeps a
//     retry from counting twice in daily_impressions; this setting only adds the view-side check for
//     an insert applied to the table but not to the view, a failure a client of
//     wait_for_async_insert=0 never sees and so never retries. Set anyway because it is the
//     documented recipe for retried inserts (operator-approved settings, 2026-12-02).
//
// Not free: with dedup on, every insert (not only a retry) records its block id for the window, and
// the extra settings give beacon-go's inserts their own async-insert buffer, apart from Node's.
//
// The token is random, not a hash of the rows: two different inserts with identical rows are both
// kept, exactly as Node keeps them.
var DedupSettings = [][2]string{
	{"async_insert_deduplicate", "1"},
	{"deduplicate_blocks_in_dependent_materialized_views", "1"},
}

// DedupTokenParam is the per-insert setting that names the insert for deduplication.
const DedupTokenParam = "insert_deduplication_token" //nolint:gosec // G101: a ClickHouse setting name, not a credential

// InsertAttempts is how many times one direct insert is sent: once, and once more after a 5xx or a
// transport error (the request may not have been applied; DedupSettings make it safe to resend). A
// 4xx is never resent (the server refused the insert).
const InsertAttempts = 2

// NewDedupToken is one insert's insert_deduplication_token: 128 bits from crypto/rand.
func NewDedupToken() string { return rand.Text() }

// InsertSettings are the settings one table's Node insert adds to the shared ones (its own
// `clickhouse_settings`): the feed events recorder inserts with `input_format_skip_unknown_fields: 1`
// (feedEventsRecorder in src/server/services/feed-events.service.ts), so a row lands on a table the
// newest columns have not reached yet. Tracker.impressions adds none.
var InsertSettings = map[string][][2]string{
	beacon.TableFeedEvents: {{"input_format_skip_unknown_fields", "1"}},
}

// ClickHouseInsertURL is the HTTP interface request the Node client's `insert({table, values,
// format: 'JSONEachRow', clickhouse_settings})` makes: `INSERT INTO <table> FORMAT JSONEachRow` as
// the query, the shared settings and the table's own (InsertSettings) as parameters, plus
// DedupSettings and the insert's dedup token. The table name comes from this service's own constants,
// never a request.
func ClickHouseInsertURL(host, table, token string) string {
	q := url.Values{}
	q.Set("query", "INSERT INTO "+table+" FORMAT JSONEachRow")
	for _, s := range ClickHouseSettings {
		q.Set(s[0], s[1])
	}
	for _, s := range InsertSettings[table] {
		q.Set(s[0], s[1])
	}
	for _, s := range DedupSettings {
		q.Set(s[0], s[1])
	}
	q.Set(DedupTokenParam, token)
	return strings.TrimRight(host, "/") + "/?" + q.Encode()
}

// NewClickHouse is a Client that inserts each Write into its table directly (CLICKHOUSE_HOST, with
// CLICKHOUSE_USERNAME / CLICKHOUSE_PASSWORD as basic auth, as the Node client sends them). A Write's
// Body is the insert's JSONEachRow body (one row per line). Up to InsertAttempts: Send builds the URL
// once per Write, so the one retry after a 5xx or a transport error carries the same dedup token as
// the attempt it repeats (the Node client's insert is not retried; it logs and drops). Start it like
// any Client.
func NewClickHouse(host, username, password string, hc *http.Client) *Client {
	return &Client{
		BaseURL:  host,
		HTTP:     hc,
		Attempts: InsertAttempts,
		URL:      func(w beacon.Write) string { return ClickHouseInsertURL(host, w.Table, NewDedupToken()) },
		Prepare: func(r *http.Request) {
			r.Header.Set("Content-Type", "text/plain")
			r.SetBasicAuth(username, password)
		},
	}
}
