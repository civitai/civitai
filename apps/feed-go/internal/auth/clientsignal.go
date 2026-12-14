package auth

// The API-key client signals (src/server/auth/api-key-client-signals.ts), recorded for the requests
// this service answers, which the main app never sees and so never records
// (FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL; DESIGN.md §4.2.1). Signals only: nothing here refuses,
// challenges or changes an answer.
//
// The app calls recordPersonalApiKeyAuthentication after each bearer lookup (resolveSession,
// withBlockScope's hub-token path, the blocks and moderator endpoints) with the session
// getSessionFromBearerToken resolved. It reports only a personal API key: a session whose user is set,
// whose key is of type `User` and whose subject is `apiKey` (no OAuth client). Then, per edge-attested
// client address and fixed one-hour window, on the cache cluster:
//
//   - recordApiKeyClientAccount (api-key-client-accounts.ts), with API_KEY_CLIENT_ACCOUNTS_THRESHOLD:
//     MULTI HSETNX `caches:api-key-client-accounts:<window>:<address>` <userId> <apiKeyId>, EXPIRE
//     <window length>, HLEN, where the window is API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS long (one hour
//     unset); the request whose HSETNX added the threshold-th account reports (counter and log);
//   - checkApiKeyFromRejectedClient (privileged-route-rejections.ts), with
//     API_KEY_REJECTED_CLIENT_THRESHOLD: GET `caches:privileged-route-rejections:<window>:<address>`;
//     at or over the threshold, SET `caches:api-key-rejected-client-reported:<window>:<address>:<apiKeyId>`
//     `1` NX EX 3600, and the request that claims it reports.
//
// Both are written here with the same keys, values and expiries, on the same store (the cache cluster
// the principal and session caches are read from, under the same key prefix), so the app and this
// service add to one window. Neither is awaited: each request's signals run in one background
// goroutine, at most MaxClientSignalsInFlight at once (past it the request's signals are dropped and
// counted `busy`), each Redis call under DefaultClientSignalTimeout (see there for what it bounds).
// Recording twice for one request (the app also records when this service hands a request back)
// reports nothing twice: HSETNX adds an account once, and the reported marker is claimed once.

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
)

// Key prefixes (REDIS_KEYS.CACHES in packages/civitai-redis/src/client.ts), each followed by
// `:<window>:<address>` (ClientWindowKey).
const (
	// APIKeyClientAccountsKey is API_KEY_CLIENT_ACCOUNTS: a hash of accountId -> the first API key id that
	// account presented from the address in the window.
	APIKeyClientAccountsKey = "caches:api-key-client-accounts" //nolint:gosec // G101: a Redis key prefix, not a credential
	// PrivilegedRouteRejectionsKey is PRIVILEGED_ROUTE_REJECTIONS: the count of privileged-route refusals
	// the app issued to the address in the window. Read here, never written.
	PrivilegedRouteRejectionsKey = "caches:privileged-route-rejections"
	// APIKeyRejectedClientReportedKey is API_KEY_REJECTED_CLIENT_REPORTED, followed by `:<apiKeyId>`: the
	// set-if-absent marker that reports a key from an address once per window.
	APIKeyRejectedClientReportedKey = "caches:api-key-rejected-client-reported" //nolint:gosec // G101: a Redis key prefix, not a credential
)

// ClientWindow is CLIENT_WINDOW_SECONDS (src/server/auth/client-address-window.ts): the fixed window,
// counted from the epoch: the rejected-client signal's window and its marker's expiry. The
// multi-account signal uses AccountsWindow instead, which defaults to this.
const ClientWindow = time.Hour

// DefaultClientSignalTimeout is each Redis call's context deadline (the app's CLUSTER_CALL_DEADLINE_MS).
// The cache client is built without ContextTimeoutEnabled, so the deadline bounds the wait for a pooled
// connection; a command already on a connection is bounded by the client's own read and write
// timeouts.
const DefaultClientSignalTimeout = time.Second

// MaxClientSignalsInFlight bounds the requests whose signals run at once in one process. The signals
// share the cache client's connection pool with the request path (go-redis's default, 10 per
// GOMAXPROCS per node), so the bound stays well under it: a slow cache node can tie up at most this
// many of its connections in signals, never the pool.
const MaxClientSignalsInFlight = 8

// maxTextualAddressLength is client-ip.ts's MAX_TEXTUAL_ADDRESS_LENGTH.
const maxTextualAddressLength = 45

// The results of a request's signals (feed_go_api_key_client_signal_total's `result`): recorded (each
// enabled signal's Redis calls answered), error (one failed or passed its deadline: nothing more done
// for it), busy (MaxClientSignalsInFlight reached: dropped), no_session (the key's user, read in the
// background where the request had not read it, stands for no session or could not be read: nothing
// recorded, as the app records nothing for a null session).
const (
	ClientSignalRecorded  = "recorded"
	ClientSignalError     = "error"
	ClientSignalBusy      = "busy"
	ClientSignalNoSession = "no_session"
)

// ClientSignalResults lists every result, for seeding the counter.
var ClientSignalResults = []string{ClientSignalRecorded, ClientSignalError, ClientSignalBusy, ClientSignalNoSession}

// The reports (feed_go_api_key_client_signal_reports_total's `signal`), each also logged under the
// app's log name: the app's civitai_api_key_multi_account_client_total and
// civitai_api_key_used_by_rejected_client_total, for the windows this service reported.
const (
	ClientSignalMultiAccount   = "multi_account"
	ClientSignalRejectedClient = "rejected_client"
)

// ClientSignalReports lists every report, for seeding the counter.
var ClientSignalReports = []string{ClientSignalMultiAccount, ClientSignalRejectedClient}

// ClientSignals records the API-key client signals. A nil *ClientSignals on the Resolver
// (FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL off) records nothing.
type ClientSignals struct {
	// Redis is the cache cluster; Prefix its key prefix (CACHE_KEY_NAMESPACE outside production), as
	// for the principal cache.
	Redis  redis.UniversalClient
	Prefix string
	// AccountsThreshold is API_KEY_CLIENT_ACCOUNTS_THRESHOLD, RejectedThreshold
	// API_KEY_REJECTED_CLIENT_THRESHOLD (the app's own variables); 0 turns that signal off, as unset does
	// in the app.
	AccountsThreshold int
	RejectedThreshold int
	// AccountsWindow is API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS: the multi-account signal's own window
	// (0 = ClientWindow).
	AccountsWindow time.Duration
	// Timeout bounds each Redis call (0 = DefaultClientSignalTimeout).
	Timeout time.Duration
	// Now is the wall clock the window is read at (nil = time.Now).
	Now func() time.Time
	// Observe counts each request's signals by result (ClientSignalResults); Report each report
	// (ClientSignalReports). nil: not counted.
	Observe func(result string)
	Report  func(signal string)
	// Log receives each report's line (nil: not logged).
	Log *slog.Logger

	inFlight atomic.Int32
	running  sync.WaitGroup
}

// Wait waits for the signals started so far (a draining shutdown; tests).
func (s *ClientSignals) Wait() {
	s.running.Wait()
}

func (s *ClientSignals) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *ClientSignals) timeout() time.Duration {
	if s.Timeout > 0 {
		return s.Timeout
	}
	return DefaultClientSignalTimeout
}

func (s *ClientSignals) observe(result string) {
	if s.Observe != nil {
		s.Observe(result)
	}
}

// EdgeClientIP is getEdgeAttestedClientIp (src/server/utils/client-ip.ts): the address the edge
// stamped in `cf-connecting-ip`, accepted only beside a non-empty `cf-ray`, and normalized as
// normalizeIp does (an IPv6 address in its canonical text, an IPv4-mapped one as its dotted quad); ""
// for none. Never the transport peer. Stricter than the app where Go and JavaScript could read a value
// differently, so it never reads an address the app would not: a `cf-connecting-ip` sent more than once
// (Node joins the lines with ", ", which is no address) or holding a byte outside printable ASCII after
// the ASCII whitespace is trimmed is none, and so is a `cf-ray` with no printable ASCII character.
func EdgeClientIP(h http.Header) string {
	ray := false
	for _, v := range h.Values("Cf-Ray") {
		for i := 0; i < len(v) && !ray; i++ {
			ray = v[i] > 0x20 && v[i] < 0x7f
		}
	}
	if !ray {
		return ""
	}
	values := h.Values("Cf-Connecting-Ip")
	if len(values) != 1 {
		return ""
	}
	v := strings.Trim(values[0], " \t\n\v\f\r")
	if v == "" || len(v) > maxTextualAddressLength || strings.Contains(v, "%") {
		return ""
	}
	for i := 0; i < len(v); i++ {
		if v[i] < 0x21 || v[i] > 0x7e {
			return ""
		}
	}
	a, err := netip.ParseAddr(v)
	if err != nil {
		return ""
	}
	// netip's text is RFC 5952's, which the WHATWG serialiser canonicalizeIpv6 uses also writes, and an
	// IPv4 address parses only in the form it prints. An IPv4-mapped address folds to its dotted quad.
	return a.Unmap().String()
}

// ClientWindowOf is clientWindow's window: the fixed hour now falls in, counted from the epoch
// (`Math.floor(Date.now() / 3600000)`).
func ClientWindowOf(now time.Time) int64 {
	return ClientWindowFor(now, ClientWindow)
}

// ClientWindowFor is clientWindow's window for a window of the given length (its `windowSeconds`):
// `Math.floor(now / (windowSeconds * 1000))`. A length under a millisecond is the hour.
func ClientWindowFor(now time.Time, length time.Duration) int64 {
	size := length.Milliseconds()
	if size <= 0 {
		size = ClientWindow.Milliseconds()
	}
	ms := now.UnixMilli()
	w := ms / size
	if ms < 0 && ms%size != 0 {
		w-- // Math.floor, not truncation
	}
	return w
}

// accountsWindow is the multi-account signal's window length: AccountsWindow, else the hour.
func (s *ClientSignals) accountsWindow() time.Duration {
	if s.AccountsWindow > 0 {
		return s.AccountsWindow
	}
	return ClientWindow
}

// ClientWindowKey is clientWindowKey: `<prefix>:<window>:<address>[:<suffix>…]`, without the store's
// key prefix.
func ClientWindowKey(prefix string, window int64, ip string, suffix ...string) string {
	parts := append([]string{prefix, strconv.FormatInt(window, 10), ip}, suffix...)
	return strings.Join(parts, ":")
}

type signalClientKey struct{}

// withSignalClient (nil-safe: a nil Resolver is called on memoized and list paths) puts the request's edge-attested address (EdgeClientIP) on ctx, where noteKey
// reads it, when the signals are on, and the personal-key auth labels when those metrics are wired
// (withKeyAuthRequest), when the request is a public one: never on a shadow, probe or
// eval-capture sample (its credential is a placeholder, and the app answered and recorded the real
// request).
func (r *Resolver) withSignalClient(ctx context.Context, req *http.Request) context.Context {
	if r == nil || (r.ClientSignals == nil && r.PersonalKeyAuth == nil) || req == nil || credentialsRedacted(ctx) || credentialsRedacted(req.Context()) || sampleRead(ctx) {
		return ctx
	}
	if _, sample := sampleCredentialOf(req); sample {
		return ctx
	}
	// The personal-key auth metrics read the same public requests (keytransport.go).
	ctx = r.withKeyAuthRequest(ctx, req)
	if r.ClientSignals == nil {
		return ctx
	}
	ip := EdgeClientIP(req.Header)
	if ip == "" {
		return ctx
	}
	return context.WithValue(ctx, signalClientKey{}, ip)
}

// personal is the credential recordPersonalApiKeyAuthentication reports, as far as the key decides
// it: getSessionFromBearerToken answers it with a session (no client-credentials, runner, delegate or
// session-exchange scope bit), and the session's apiKeyType is `User` with an `apiKey` subject (no
// OAuth client: a cached entry never has one, and a row the app never caches, apiKey.uncacheable, is an
// OAuth client's key or an `Access` token).
func (k *cachedAPIKey) personal() bool {
	return k != nil && !k.uncacheable && k.typ == apiKeyTypeUser && k.id > 0 &&
		k.scope&scopeMintOnly == 0
}

// keyStandsForSession reports whether getBearerTokenUser is known to return a user for the key: keyUser
// answered a user. Any refusal is not: a system account's write key (`bearer-system-account`) is
// decided by the app from the primary, which may return no user, and on a route that hands such a
// request back the app records it itself when it does.
func keyStandsForSession(u *SessionUser, err error) bool {
	return err == nil && u != nil
}

// noteKey records the signals for a request whose API key's principal was read (apiKey) on a public
// request (withSignalClient), when the key is personal and stands for a session. read reports whether
// the request read the key's user (keyUser's answer u, err); if it did not, the user is read in the
// background, from the session cache only (never the hub), and a key whose user cannot be read there
// records nothing. Never blocks, never changes the request.
func (r *Resolver) noteKey(ctx context.Context, apiKey *cachedAPIKey, read bool, u *SessionUser, err error) {
	if r == nil {
		return
	}
	r.noteKeyAuth(ctx, apiKey, read, u, err)
	s := r.ClientSignals
	if s == nil || sampleRead(ctx) || !apiKey.personal() {
		return
	}
	ip, ok := ctx.Value(signalClientKey{}).(string)
	if !ok || ip == "" {
		return
	}
	if read && !keyStandsForSession(u, err) {
		return
	}
	now := s.now()
	windows := signalWindows{accounts: ClientWindowFor(now, s.accountsWindow()), rejected: ClientWindowOf(now)}
	if s.inFlight.Add(1) > MaxClientSignalsInFlight {
		s.inFlight.Add(-1)
		s.observe(ClientSignalBusy)
		return
	}
	bg := context.WithoutCancel(ctx)
	key := *apiKey
	s.running.Add(1)
	go func() {
		defer s.running.Done()
		defer s.inFlight.Add(-1)
		if !read {
			uctx, cancel := context.WithTimeout(withSampleRead(bg), s.timeout())
			u, err := r.keyUser(uctx, &key)
			cancel()
			if !keyStandsForSession(u, err) {
				s.observe(ClientSignalNoSession)
				return
			}
		}
		s.record(bg, ip, windows, key.userID, key.id)
	}()
}

// signalWindows are the request's window ids: the multi-account signal's (its own length,
// API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS) and the rejected-client signal's (always the hour).
type signalWindows struct{ accounts, rejected int64 }

// record runs the enabled signals for one personal key's request, in the app's order.
func (s *ClientSignals) record(ctx context.Context, ip string, windows signalWindows, userID, apiKeyID int) {
	var failed bool
	if s.AccountsThreshold > 0 && s.recordAccount(ctx, ip, windows.accounts, userID, apiKeyID) != nil {
		failed = true
	}
	if s.RejectedThreshold > 0 && s.checkRejected(ctx, ip, windows.rejected, userID, apiKeyID) != nil {
		failed = true
	}
	if failed {
		s.observe(ClientSignalError)
		return
	}
	s.observe(ClientSignalRecorded)
}

// recordAccount is recordApiKeyClientAccount: HSETNX, EXPIRE and HLEN in one MULTI, so concurrent
// requests (here or in the app) each see their own count; the request that added the threshold-th
// account reports, with the accounts and key ids the window holds (never a key or its hash).
func (s *ClientSignals) recordAccount(ctx context.Context, ip string, window int64, userID, apiKeyID int) error {
	key := s.Prefix + ClientWindowKey(APIKeyClientAccountsKey, window, ip)
	cctx, cancel := context.WithTimeout(ctx, s.timeout())
	defer cancel()
	var added *redis.BoolCmd
	var accounts *redis.IntCmd
	if _, err := s.Redis.TxPipelined(cctx, func(p redis.Pipeliner) error {
		added = p.HSetNX(cctx, key, strconv.Itoa(userID), strconv.Itoa(apiKeyID))
		p.Expire(cctx, key, s.accountsWindow())
		accounts = p.HLen(cctx, key)
		return nil
	}); err != nil {
		return err
	}
	if !added.Val() || accounts.Val() != int64(s.AccountsThreshold) {
		return nil
	}
	s.report(ClientSignalMultiAccount)
	hctx, hcancel := context.WithTimeout(ctx, s.timeout())
	defer hcancel()
	seen, err := s.Redis.HGetAll(hctx, key).Result()
	if err != nil {
		return err // counted, not logged: the app's bounded HGETALL throws before its log line too
	}
	type account struct {
		UserID   int `json:"userId"`
		APIKeyID int `json:"apiKeyId"`
	}
	list := make([]account, 0, len(seen))
	for u, k := range seen {
		uid, _ := strconv.Atoi(u)
		kid, _ := strconv.Atoi(k)
		list = append(list, account{UserID: uid, APIKeyID: kid})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].UserID < list[j].UserID })
	s.log(ctx, "api-key-multi-account-client", slog.String("clientIp", ip), slog.Int("threshold", s.AccountsThreshold),
		slog.Int("windowSeconds", int(s.accountsWindow().Seconds())), slog.Any("accounts", list))
	return nil
}

// checkRejected is checkApiKeyFromRejectedClient: the address's refusal count in the window, and at or
// over the threshold the once-per-address-and-key marker; the request that claims it reports.
func (s *ClientSignals) checkRejected(ctx context.Context, ip string, window int64, userID, apiKeyID int) error {
	gctx, gcancel := context.WithTimeout(ctx, s.timeout())
	defer gcancel()
	v, err := s.Redis.Get(gctx, s.Prefix+ClientWindowKey(PrivilegedRouteRejectionsKey, window, ip)).Result()
	if errors.Is(err, redis.Nil) {
		return nil // Number(null) is 0: under any threshold
	}
	if err != nil {
		return err
	}
	// The app's Number() of the INCR'd string; anything else is NaN there, under any threshold.
	count, perr := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	if perr != nil || count < int64(s.RejectedThreshold) {
		return nil
	}
	marker := s.Prefix + ClientWindowKey(APIKeyRejectedClientReportedKey, window, ip, strconv.Itoa(apiKeyID))
	sctx, scancel := context.WithTimeout(ctx, s.timeout())
	defer scancel()
	var claim *redis.BoolCmd
	if _, err := s.Redis.Pipelined(sctx, func(p redis.Pipeliner) error {
		claim = p.SetNX(sctx, marker, "1", ClientWindow)
		return nil
	}); err != nil && !errors.Is(err, redis.Nil) {
		return err
	}
	if !claim.Val() {
		return nil
	}
	s.report(ClientSignalRejectedClient)
	s.log(ctx, "api-key-used-by-rejected-client", slog.String("clientIp", ip), slog.Int("userId", userID),
		slog.Int("apiKeyId", apiKeyID), slog.Int64("rejections", count), slog.Int("threshold", s.RejectedThreshold),
		slog.Int("windowSeconds", int(ClientWindow.Seconds())))
	return nil
}

func (s *ClientSignals) report(signal string) {
	if s.Report != nil {
		s.Report(signal)
	}
}

func (s *ClientSignals) log(ctx context.Context, name string, attrs ...slog.Attr) {
	if s.Log == nil {
		return
	}
	s.Log.LogAttrs(ctx, slog.LevelWarn, name, attrs...)
}
