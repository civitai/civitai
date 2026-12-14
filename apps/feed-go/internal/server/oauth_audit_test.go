package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// auditWriter records every Exec (the SQL, then the arguments) and fails each with err.
type auditWriter struct {
	mu    sync.Mutex
	calls [][]any
	err   error
}

func (w *auditWriter) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls = append(w.calls, append([]any{sql}, args...))
	if w.err != nil {
		return pgconn.CommandTag{}, w.err
	}
	return pgconn.NewCommandTag("INSERT 0 1"), nil
}

func (w *auditWriter) rows() [][]any {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([][]any(nil), w.calls...)
}

// The insert, as recordScopeInvocation's create writes an `external-oauth` row: literal.
const wantAuditSQL = `INSERT INTO "block_scope_invocations" ("user_id", "oauth_client_id", "source", "scope", "endpoint", "status_code") VALUES ($1, $2, 'external-oauth', $3, $4, $5)`

func auditCount(t *testing.T, reg *prometheus.Registry, result string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_oauth_audit_writes_total", map[string]string{EndpointLabel: EndpointInfinite, "result": result})
	if !found {
		t.Fatalf("feed_go_oauth_audit_writes_total{%s} not exported", result)
	}
	return v
}

// FEED_GO_INFINITE_OAUTH_AUDIT_WRITE: an OAuth client's key enforceTokenScope admits on
// image.getInfinite is answered here, as the key's user without the owner's or moderator's view, and
// exactly one external-OAuth scope-usage audit row is inserted after the answer: the user, the client,
// `MediaRead` (the procedure's requiredScope), `image.getInfinite` and the status (200 for an answer
// that settled ok, else the answer's status). A key the 403 refuses, a key with no client, and an
// answer handed back write no row (the app writes its own when it answers). A failed insert leaves
// the answer unchanged. Off: the `infinite-oauth-audit` hand-back, no row. Red before the change: every
// admitted OAuth call was the hand-back, and no row was ever written.
func TestInfiniteOAuthAuditWrite(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	mediaRead := []any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil}
	modelsRead := []any{94, 42, int64(4), nil, fresh, nil, "client-1", "Access", nil}
	noClient := []any{96, 42, auth.ScopeMediaRead, nil, fresh, nil, nil, "Access", nil}
	key42 := &feed.Viewer{ID: 42, IsModerator: false, CanSeeSongs: true}
	failed := errors.New("permission denied for table block_scope_invocations")
	handBack := fallback.New("input-something")
	for _, c := range []struct {
		name     string
		row      []any
		target   string
		origin   string
		audit    bool
		writeErr error
		compute  error // the compute's own outcome after the viewer step (nil: served)
		want     pathsWant
		auditRow []any // the row's arguments (nil: no row)
		result   string
	}{
		{"admitted, allowed Origin: served, one row at 200", mediaRead, infiniteTarget(`{"json":{"limit":10}}`), allowedOrigin, true, nil, nil,
			pathsWant{status: 200, keyUser: key42}, []any{42, "client-1", "MediaRead", "image.getInfinite", 200}, OAuthAuditWritten},
		{"admitted, foreign Origin: served, one row at 200", mediaRead, infiniteTarget(`{"json":{"limit":10}}`), "https://elsewhere.example", true, nil, nil,
			pathsWant{status: 200, keyUser: key42}, []any{42, "client-1", "MediaRead", "image.getInfinite", 200}, OAuthAuditWritten},
		{"admitted, no input: the schema's 400, one row at 400", mediaRead, infiniteTarget(""), allowedOrigin, true, nil, nil,
			pathsWant{status: 400, body: trpcErrorBody(noInputMessage, -32600, "BAD_REQUEST", 400, ProcedureInfinite)},
			[]any{42, "client-1", "MediaRead", "image.getInfinite", 400}, OAuthAuditWritten},
		{"admitted, the compute hands back: no row", mediaRead, infiniteTarget(`{"json":{"limit":10}}`), allowedOrigin, true, nil, handBack,
			pathsWant{status: 418, reason: "input-something"}, nil, ""},
		{"admitted, the insert fails: still served", mediaRead, infiniteTarget(`{"json":{"limit":10}}`), allowedOrigin, true, failed, nil,
			pathsWant{status: 200, keyUser: key42}, []any{42, "client-1", "MediaRead", "image.getInfinite", 200}, OAuthAuditFailed},
		{"without MediaRead: the 403, no row", modelsRead, infiniteTarget(`{"json":{"limit":10}}`), allowedOrigin, true, nil, nil,
			pathsWant{status: 403, body: infiniteForbiddenBody}, nil, ""},
		{"an Access token with no client: served, no row", noClient, infiniteTarget(`{"json":{"limit":10}}`), allowedOrigin, true, nil, nil,
			pathsWant{status: 200, keyUser: key42}, nil, ""},
		{"audit off: the hand-back, no row", mediaRead, infiniteTarget(`{"json":{"limit":10}}`), allowedOrigin, false, nil, nil,
			pathsWant{status: 418, reason: ReasonInfiniteOAuthAudit}, nil, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s, got := pathsServer(t, reg, true, true, up)
			s.Resolver.APIKeys.Primary = oauthRowDB(c.row)
			s.InfiniteServeOAuthKey = true
			w := &auditWriter{err: c.writeErr}
			if c.audit {
				s.OAuthAudit = w
			}
			if c.compute != nil {
				inner := s.computeInfiniteFn
				s.computeInfiniteFn = func(ctx context.Context, r *http.Request) (*computed, error) {
					if _, err := inner(ctx, r); err != nil {
						return nil, err
					}
					got.calls--
					return nil, c.compute
				}
			}
			r := methodRequest(http.MethodGet, c.target, nil, map[string]string{"Origin": c.origin, "Authorization": "Bearer k-cold-oauth"})
			rec := httptest.NewRecorder()
			infiniteRoute.serve(s, rec, r)
			s.WaitOAuthAudit()
			c.want.check(t, c.name, reg, rec, up, got)
			rows := w.rows()
			if c.auditRow == nil {
				if len(rows) != 0 {
					t.Fatalf("audit rows %v, want none", rows)
				}
				for _, res := range OAuthAuditResults {
					if v := auditCount(t, reg, res); v != 0 {
						t.Fatalf("%s = %v, want 0", res, v)
					}
				}
				return
			}
			if len(rows) != 1 || rows[0][0] != wantAuditSQL || !reflect.DeepEqual(rows[0][1:], c.auditRow) {
				t.Fatalf("audit rows %v, want one: %q %v", rows, wantAuditSQL, c.auditRow)
			}
			if v := auditCount(t, reg, c.result); v != 1 {
				t.Fatalf("%s = %v, want 1", c.result, v)
			}
		})
	}
}

// oauthAuditStatus is the app's audit status: 200 for a call that settled ok, else its error status.
func TestOAuthAuditStatus(t *testing.T) {
	for in, want := range map[int]int{200: 200, 204: 200, 304: 200, 399: 200, 400: 400, 403: 403, 429: 429, 500: 500, 503: 503} {
		if got := oauthAuditStatus(in); got != want {
			t.Errorf("oauthAuditStatus(%d) = %d, want %d", in, got, want)
		}
	}
}

// With FEED_GO_INFINITE_OAUTH_AUDIT_WRITE off and image.getInfinite in FEED_GO_HANDBACK_OFF, an admitted
// OAuth client's call (`infinite-oauth-audit`) is still handed back to the app, never the hand-back-off
// 503: the app answers it and writes its row. With NoHandbackHeader (the app's own forward) it is the 503,
// as every node-owned reason. Control: another infinite hand-back reason is the 503. Red before the
// change: the 503.
func TestInfiniteOAuthAuditHandBackOffIsNodeOwned(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	for _, c := range []struct {
		name      string
		noHandBck bool
		want      int
	}{
		{"a client's request", false, http.StatusTeapot},
		{"the app's own forward", true, http.StatusServiceUnavailable},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s, got := pathsServer(t, reg, true, true, up)
			s.Resolver.APIKeys.Primary = oauthRowDB([]any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil})
			s.InfiniteServeOAuthKey = true
			s.HandBackOff = map[string]bool{EndpointInfinite: true}
			headers := map[string]string{"Origin": allowedOrigin, "Authorization": "Bearer k-cold-oauth"}
			if c.noHandBck {
				headers[NoHandbackHeader] = "1"
			}
			r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil, headers)
			rec := httptest.NewRecorder()
			infiniteRoute.serve(s, rec, r)
			if rec.Code != c.want || got.calls != 0 {
				t.Fatalf("code %d computed %d, want %d, 0", rec.Code, got.calls, c.want)
			}
			if c.want == http.StatusTeapot && up.calls != 1 {
				t.Fatalf("proxied %d, want 1", up.calls)
			}
		})
	}
	// Control: an infinite reason that is not node-owned is the 503.
	if nodeOwnedReason(httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getInfinite", nil), EndpointInfinite, "bearer-key-uncacheable") {
		t.Fatal("bearer-key-uncacheable is node-owned on infinite, want only infinite-oauth-audit")
	}
}

// With FEED_GO_INFINITE_OAUTH_AUDIT_WRITE on and image.getInfinite in FEED_GO_HANDBACK_OFF, an admitted
// OAuth client's call whose compute then falls back (a reason that is not node-owned) is the hand-back-off
// 503, which this service writes (X-Feed-Go-Served: go) with the reason in HandbackReasonHeader: no audit
// row, as the app writes none for a call it never answered and this one never settled. Kills the
// hand-back-reason guard in writeOAuthAudit (the 503 carries X-Feed-Go-Served: go, so no other check
// stops the row).
func TestInfiniteOAuthAuditHandBackOff503WritesNoRow(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	reg := prometheus.NewRegistry()
	up := &proxyRecorder{}
	s, got := pathsServer(t, reg, true, true, up)
	s.Resolver.APIKeys.Primary = oauthRowDB([]any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil})
	s.InfiniteServeOAuthKey = true
	s.HandBackOff = map[string]bool{EndpointInfinite: true}
	w := &auditWriter{}
	s.OAuthAudit = w
	admitted := false
	inner := s.computeInfiniteFn
	s.computeInfiniteFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		if _, err := inner(ctx, r); err != nil {
			return nil, err
		}
		admitted = true
		return nil, fallback.New("input-something")
	}
	r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil,
		map[string]string{"Origin": allowedOrigin, "Authorization": "Bearer k-cold-oauth"})
	rec := httptest.NewRecorder()
	infiniteRoute.serve(s, rec, r)
	s.WaitOAuthAudit()
	if !admitted || got.calls != 1 {
		t.Fatalf("admitted %v computed %d, want the key admitted and computed once", admitted, got.calls)
	}
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get(ServedByHeader) != ServedByGo ||
		rec.Header().Get(HandbackReasonHeader) != "input-something" || up.calls != 0 {
		t.Fatalf("code %d served %q reason %q proxied %d, want the hand-back-off 503 (go, input-something, 0)",
			rec.Code, rec.Header().Get(ServedByHeader), rec.Header().Get(HandbackReasonHeader), up.calls)
	}
	if rows := w.rows(); len(rows) != 0 {
		t.Fatalf("audit rows %v on the hand-back-off 503, want none", rows)
	}
	for _, res := range OAuthAuditResults {
		if v := auditCount(t, reg, res); v != 0 {
			t.Fatalf("%s = %v, want 0", res, v)
		}
	}
}

// With FEED_GO_INFINITE_OAUTH_AUDIT_WRITE on, an admitted OAuth client's call whose client goes away
// before anything is written (the `canceled` fallback: neither answered nor proxied) writes no audit
// row. On the route this is stopped twice: no status was written (the w.status == 0 guard), and serve
// sets X-Feed-Go-Served: go only just before it writes, so the served-by check rejects it too; deleting
// the status guard alone leaves the route case green. The second part reaches that guard alone: an
// answer marked go with nothing written is no row.
func TestInfiniteOAuthAuditClientGoneWritesNoRow(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	reg := prometheus.NewRegistry()
	up := &proxyRecorder{}
	s, got := pathsServer(t, reg, true, true, up)
	s.Resolver.APIKeys.Primary = oauthRowDB([]any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil})
	s.InfiniteServeOAuthKey = true
	w := &auditWriter{}
	s.OAuthAudit = w
	ctx, leave := context.WithCancel(context.Background())
	defer leave()
	inner := s.computeInfiniteFn
	s.computeInfiniteFn = func(c context.Context, r *http.Request) (*computed, error) {
		out, err := inner(c, r)
		if err != nil {
			return nil, err
		}
		leave() // the client goes away once the key is admitted, before any answer is written
		<-c.Done()
		return out, nil
	}
	r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil,
		map[string]string{"Origin": allowedOrigin, "Authorization": "Bearer k-cold-oauth"}).WithContext(ctx)
	rec := httptest.NewRecorder()
	infiniteRoute.serve(s, rec, r)
	s.WaitOAuthAudit()
	if got.calls != 1 || up.calls != 0 || rec.Body.Len() != 0 {
		t.Fatalf("computed %d proxied %d body %q, want the key admitted, nothing proxied or written", got.calls, up.calls, rec.Body.String())
	}
	if rows := w.rows(); len(rows) != 0 {
		t.Fatalf("audit rows %v for a client that left, want none", rows)
	}
	for _, res := range OAuthAuditResults {
		if v := auditCount(t, reg, res); v != 0 {
			t.Fatalf("%s = %v, want 0", res, v)
		}
	}

	// The status guard alone: an admitted row, the answer marked go, no status written.
	_, a := withOAuthAudit(context.Background())
	a.admit(42, "client-1")
	sw := &statusWriter{ResponseWriter: httptest.NewRecorder()}
	sw.Header().Set(ServedByHeader, ServedByGo)
	s.writeOAuthAudit(context.Background(), a, sw, EndpointInfinite, ProcedureInfinite)
	s.WaitOAuthAudit()
	if rows := w.rows(); len(rows) != 0 {
		t.Fatalf("audit rows %v with no status written, want none", rows)
	}
	// Control: the same row once a status is written is written, so the case above stops at the guard.
	sw.WriteHeader(http.StatusOK)
	s.writeOAuthAudit(context.Background(), a, sw, EndpointInfinite, ProcedureInfinite)
	s.WaitOAuthAudit()
	if rows := w.rows(); len(rows) != 1 {
		t.Fatalf("audit rows %v after a written 200, want one", rows)
	}
}
