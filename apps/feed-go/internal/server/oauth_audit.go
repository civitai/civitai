package server

// The external-OAuth scope-usage audit row on image.getInfinite (FEED_GO_INFINITE_OAUTH_AUDIT_WRITE,
// default off; Server.OAuthAudit) and, through the same pool, on image.getGenerationData
// (FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY). The app's enforceTokenScope (src/server/services/oauth/
// enforce-token-scope.ts) wraps every call it admits from an OAuth client's key (a session whose
// subject is `oauth`, with a user) and, once the procedure settles, calls maybeRecordOauthScopeUsage
// (src/server/services/oauth/oauth-scope-audit.ts), which fires recordScopeInvocation
// (src/server/services/blocks/user-app-surface.service.ts) and forgets it:
//
//	dbWrite.blockScopeInvocation.create({ data: { userId, oauthClientId, source: 'external-oauth',
//	  scope: tokenScopeToAuditName(requiredScope), endpoint: path.slice(0, 512), statusCode } })
//
// one row per call, never deduplicated or debounced; `id` and `invoked_at` are the column defaults.
// The status is 200 for a call that settled ok, else the error's HTTP status. A refused call (the 403
// to a key without the procedure's scope) throws before the wrap and records nothing. A failed insert
// is logged and swallowed: the call's answer never waits for it or changes because of it.
//
// Here the same row is written for an image.getInfinite or image.getGenerationData call this service
// answers itself (X-Feed-Go-Served: go, no hand-back reason) after keyScopeViewer admitted an OAuth
// client's key: the procedure path is the call's (`image.getInfinite`, `image.getGenerationData`), and
// both procedures' requiredScope is TokenScope.MediaRead (`MediaRead`). The
// status is the one written: below 400, the call settled ok (200); otherwise that status, as the app's
// error answer and its audit status are the same TRPCError's. A call handed back is written nothing:
// the app writes its own row when it answers it. The write runs after the answer, detached from the
// request, bounded in time and in number (MaxOAuthAuditInFlight); a failure is logged and counted.

import (
	"context"
	"net/http"
	"sync"
	"time"
)

// sqlOAuthScopeInvocation is recordScopeInvocation's insert for an `external-oauth` call: the columns
// the app sets, every other one its default.
const sqlOAuthScopeInvocation = `INSERT INTO "block_scope_invocations" ("user_id", "oauth_client_id", "source", "scope", "endpoint", "status_code") VALUES ($1, $2, 'external-oauth', $3, $4, $5)`

// OAuthAuditScopeMediaRead is tokenScopeToAuditName(TokenScope.MediaRead): the requiredScope of
// image.getInfinite and image.getGenerationData, the scope every admitted call exercises.
const OAuthAuditScopeMediaRead = "MediaRead"

// MaxOAuthAuditInFlight bounds the audit inserts running at once; past it a row is not written (counted
// `busy`), as a failed insert is not.
const MaxOAuthAuditInFlight = 64

// DefaultOAuthAuditTimeout bounds one insert.
const DefaultOAuthAuditTimeout = 2 * time.Second

// The results of feed_go_oauth_audit_writes_total.
const (
	OAuthAuditWritten = "written"
	OAuthAuditFailed  = "failed"
	OAuthAuditBusy    = "busy"
)

// OAuthAuditResults are the results, in the order the counter is seeded.
var OAuthAuditResults = []string{OAuthAuditWritten, OAuthAuditFailed, OAuthAuditBusy}

// oauthAudit is one request's pending audit row: set when keyScopeViewer admits an OAuth client's key
// (admit), written after the answer (writeOAuthAudit). A request resolves its key once (auth.
// WithResolved), so every admission names the same key.
type oauthAudit struct {
	mu       sync.Mutex
	set      bool
	userID   int
	clientID string
}

type oauthAuditKey struct{}

// withOAuthAudit returns ctx carrying a fresh pending audit row.
func withOAuthAudit(ctx context.Context) (context.Context, *oauthAudit) {
	a := &oauthAudit{}
	return context.WithValue(ctx, oauthAuditKey{}, a), a
}

// oauthAuditOf is ctx's pending audit row, or nil when the request writes none.
func oauthAuditOf(ctx context.Context) *oauthAudit {
	a, _ := ctx.Value(oauthAuditKey{}).(*oauthAudit)
	return a
}

// admit records the admitted key's user and client.
func (a *oauthAudit) admit(userID int, clientID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.set, a.userID, a.clientID = true, userID, clientID
}

func (a *oauthAudit) row() (userID int, clientID string, ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.userID, a.clientID, a.set
}

// statusWriter records the status written through it (200 for a body written without one).
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// oauthAuditStatus is the audit row's status for an answer written with status: 200 for a call that
// settled ok (any status below 400), else that status.
func oauthAuditStatus(status int) int {
	if status < http.StatusBadRequest {
		return http.StatusOK
	}
	return status
}

// writeOAuthAudit writes a's row for the answer w carries on endpoint (the call's procedure path,
// procedure), when keyScopeViewer admitted an OAuth client's key and this service wrote the answer (not
// a hand-back, not the hand-back-off 503, not a request whose client left before anything was
// written).
func (s *Server) writeOAuthAudit(ctx context.Context, a *oauthAudit, w *statusWriter, endpoint, procedure string) {
	userID, clientID, ok := a.row()
	if !ok || s.OAuthAudit == nil || w.status == 0 {
		return
	}
	h := w.Header()
	if h.Get(ServedByHeader) != ServedByGo || h.Get(HandbackReasonHeader) != "" {
		return
	}
	status := oauthAuditStatus(w.status)
	if s.oauthAuditInFlight.Add(1) > MaxOAuthAuditInFlight {
		s.oauthAuditInFlight.Add(-1)
		s.countOAuthAudit(endpoint, OAuthAuditBusy)
		return
	}
	bg := context.WithoutCancel(ctx)
	s.oauthAuditWrites.Add(1)
	go func() {
		defer s.oauthAuditWrites.Done()
		defer s.oauthAuditInFlight.Add(-1)
		wctx, cancel := context.WithTimeout(bg, DefaultOAuthAuditTimeout)
		defer cancel()
		if _, err := s.OAuthAudit.Exec(wctx, sqlOAuthScopeInvocation, userID, clientID, OAuthAuditScopeMediaRead,
			procedure, status); err != nil {
			s.countOAuthAudit(endpoint, OAuthAuditFailed)
			if s.Log != nil {
				s.Log.Warn("oauth scope-usage audit write failed", "endpoint", procedure, "error", err.Error())
			}
			return
		}
		s.countOAuthAudit(endpoint, OAuthAuditWritten)
	}()
}

// WaitOAuthAudit waits for the audit writes started so far (a draining shutdown; tests).
func (s *Server) WaitOAuthAudit() {
	s.oauthAuditWrites.Wait()
}

func (s *Server) countOAuthAudit(endpoint, result string) {
	if s.Metrics != nil && s.Metrics.OAuthAuditWrites != nil {
		s.Metrics.OAuthAuditWrites.WithLabelValues(endpoint, result).Inc()
	}
}
