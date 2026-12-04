package tracker

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// The insert is the Node client's: `INSERT INTO <table> FORMAT JSONEachRow` with the shared async
// settings, the rows as the body, basic auth; plus the dedup settings and a per-insert token
// (stripped here before the literal compare; TestClickHouseRetry pins it). A 500 is sent twice
// (InsertAttempts), a 400 once.
func TestClickHouseInsert(t *testing.T) {
	var n atomic.Int32
	var gotPath, gotQuery, gotUser, gotPass, gotType, gotBody string
	var gotAuth bool
	status := 200
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		b, _ := io.ReadAll(r.Body)
		q := r.URL.Query()
		if q.Get(DedupTokenParam) == "" {
			t.Errorf("no %s", DedupTokenParam)
		}
		q.Del(DedupTokenParam)
		gotPath, gotQuery, gotType, gotBody = r.URL.Path, q.Encode(), r.Header.Get("Content-Type"), string(b)
		gotUser, gotPass, gotAuth = r.BasicAuth()
		w.WriteHeader(status)
	}))
	defer srv.Close()
	cl := NewClickHouse(srv.URL+"/", "u", "p", srv.Client())
	cl.Sleep = noSleep
	body := "{\"userId\":0,\"entityType\":\"Post\",\"entityId\":1,\"sessionKey\":\"k\",\"surface\":\"home\"}\n{\"userId\":0,\"entityType\":\"Post\",\"entityId\":2,\"sessionKey\":\"k\",\"surface\":\"home\"}"
	if got := cl.Send(context.Background(), beacon.Write{Table: "impressions", Body: []byte(body)}); got != ResultOK {
		t.Fatalf("result %s", got)
	}
	const wantQuery = "async_insert=1&async_insert_deduplicate=1&deduplicate_blocks_in_dependent_materialized_views=1&output_format_json_quote_64bit_integers=0&query=INSERT+INTO+impressions+FORMAT+JSONEachRow&wait_for_async_insert=0"
	if gotPath != "/" || gotQuery != wantQuery || !gotAuth || gotUser != "u" || gotPass != "p" || gotType != "text/plain" || gotBody != body {
		t.Fatalf("POST %s?%s auth %v %q/%q type %q body %q", gotPath, gotQuery, gotAuth, gotUser, gotPass, gotType, gotBody)
	}
	// The feed events insert adds its own setting; impressions' query above has none.
	if got := cl.Send(context.Background(), beacon.Write{Table: "feedEvents", Body: []byte(`{"time":"x"}`)}); got != ResultOK {
		t.Fatalf("feedEvents result %s", got)
	}
	const wantFeedQuery = "async_insert=1&async_insert_deduplicate=1&deduplicate_blocks_in_dependent_materialized_views=1&input_format_skip_unknown_fields=1&output_format_json_quote_64bit_integers=0&query=INSERT+INTO+feedEvents+FORMAT+JSONEachRow&wait_for_async_insert=0"
	if gotQuery != wantFeedQuery || gotBody != `{"time":"x"}` {
		t.Fatalf("feedEvents POST ?%s body %q", gotQuery, gotBody)
	}
	for _, c := range []struct {
		status   int
		result   string
		attempts int32
	}{{500, ResultFailed, InsertAttempts}, {400, ResultRejected, 1}} {
		status = c.status
		before := n.Load()
		if got := cl.Send(context.Background(), beacon.Write{Table: "impressions", Body: []byte(body)}); got != c.result || n.Load()-before != c.attempts {
			t.Fatalf("status %d: %s after %d attempts", c.status, got, n.Load()-before)
		}
	}
}
