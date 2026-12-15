package v1models

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync"
	"time"
	"unicode"
)

// MixedAuthEndpoint's `etag` query (src/server/utils/endpoint-helpers.ts): a request whose
// `req.query.etag` is truthy and not "" has the first value checked against the read replicas'
// replay positions on the primary (checkNotUpToDate, packages/civitai-db/src/kv-helpers.ts), and an
// answer from replicas that are not up to date carries `X-Expires`, a minute from the check.

// sqlReplicationStatus is checkNotUpToDate's statement, word for word (dbWrite: the primary).
const sqlReplicationStatus = `SELECT replay_lsn::text FROM get_replication_status() where application_name like 'ro-c16-%'`

// The outcomes of one replication-status check (ReplicationStatus.Check), as the route counts them.
const (
	// ReplicationCheckOK: this check read the primary, which answered; the answer may still be "not
	// up to date".
	ReplicationCheckOK = "ok"
	// ReplicationCheckError: this check's read failed (no EXECUTE on the function, the primary down),
	// or its request ended while waiting for the read in flight; answered as Node's catch answers it,
	// not up to date.
	ReplicationCheckError = "error"
	// ReplicationCheckTimeout: this check's read got no answer within the check's own timeout;
	// answered as a failed read.
	ReplicationCheckTimeout = "timeout"
	// ReplicationCheckCached: this check read no database: it used the read held for the window, or
	// waited for the one in flight (whatever that read's outcome, which its own check counted).
	ReplicationCheckCached = "cached"
)

// ReplicationCheckOutcomes are every ReplicationStatus.Check outcome, for seeding the route's counter.
var ReplicationCheckOutcomes = []string{ReplicationCheckOK, ReplicationCheckError, ReplicationCheckTimeout, ReplicationCheckCached}

// ReplicationStatusWindow is how long one read of the replicas' replay positions answers every check.
// The rows are the same for every caller, and each `etag` request would otherwise read the primary
// (a small pool shared with other routes) at a rate the caller decides. One second keeps the
// positions about as fresh as a client polling with an `etag` can tell apart, and bounds the reads to
// one a second per pod whatever the request rate.
const ReplicationStatusWindow = time.Second

// ReplicationStatus is checkNotUpToDate's read of the replicas' replay positions on Primary, shared:
// one read answers every check for ReplicationStatusWindow, and the checks that arrive while a read
// is in flight wait for it (single-flight) instead of starting their own. A failed or timed-out read
// is held for the window too (each check in it answered as Node's catch answers a failure), never
// past it. The zero value is not usable: set Primary and Timeout.
type ReplicationStatus struct {
	Primary Querier
	// Timeout is one read's own deadline, apart from any request's.
	Timeout time.Duration
	// Window replaces ReplicationStatusWindow when positive (tests).
	Window time.Duration
	// Now is the clock the window is read on (nil: time.Now).
	Now func() time.Time

	mu     sync.Mutex
	held   *replicationRead // the last read, answering checks until held.at+window
	flight chan struct{}    // closed when the read in flight is held; nil when none is
	reads  int              // reads sent to the primary
	// OnWait, when set (tests only), is called by each check that is about to wait for the read in
	// flight, so a test can hold the read until every caller is waiting on it.
	OnWait func()
}

// replicationRead is one read's result: the replay positions (nil for SQL NULL), or its failure.
type replicationRead struct {
	at      time.Time
	replays []*string
	outcome string
}

// Reads is the number of reads this cache sent to the primary (tests).
func (s *ReplicationStatus) Reads() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reads
}

func (s *ReplicationStatus) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *ReplicationStatus) window() time.Duration {
	if s.Window > 0 {
		return s.Window
	}
	return ReplicationStatusWindow
}

// Check is checkNotUpToDate(lsn): behind is true when any replica's position is not at or past lsn
// (`roRes.some((row) => !lsnGTE(row.replay_lsn, lsn))`), and true when the read failed or timed out,
// as Node's catch answers. A NULL position makes Node's `lsn1.split` throw inside that try, so it reads
// true too; no row reads false. outcome is one of ReplicationCheckOutcomes. The positions may be up to
// the window old where Node reads them per request: an older position is at most behind, so the
// divergence only ever adds an X-Expires Node might not have sent in that second.
func (s *ReplicationStatus) Check(ctx context.Context, lsn string) (behind bool, outcome string) {
	s.mu.Lock()
	if h := s.held; s.flight == nil && h != nil && s.now().Sub(h.at) < s.window() {
		s.mu.Unlock()
		return h.behind(lsn), ReplicationCheckCached
	}
	if ch := s.flight; ch != nil {
		onWait := s.OnWait
		s.mu.Unlock()
		if onWait != nil {
			onWait()
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return true, ReplicationCheckError
		}
		s.mu.Lock()
		h := s.held
		s.mu.Unlock()
		return h.behind(lsn), ReplicationCheckCached
	}
	ch := make(chan struct{})
	s.flight = ch
	s.reads++
	s.mu.Unlock()

	// The read answers the checks waiting on it too, so this request's own end does not cancel it;
	// its own deadline does.
	h := s.read(context.WithoutCancel(ctx))
	s.mu.Lock()
	s.held, s.flight = h, nil
	s.mu.Unlock()
	close(ch)
	return h.behind(lsn), h.outcome
}

func (s *ReplicationStatus) read(ctx context.Context) *replicationRead {
	cctx, cancel := context.WithTimeout(ctx, s.Timeout)
	defer cancel()
	rows, err := queryRows(cctx, s.Primary, sqlReplicationStatus)
	h := &replicationRead{outcome: ReplicationCheckOK}
	switch {
	case err != nil && errors.Is(cctx.Err(), context.DeadlineExceeded):
		h.outcome = ReplicationCheckTimeout
	case err != nil:
		h.outcome = ReplicationCheckError
	default:
		for _, r := range rows {
			if replay, ok := r["replay_lsn"].(string); ok {
				h.replays = append(h.replays, &replay)
			} else {
				h.replays = append(h.replays, nil)
			}
		}
	}
	// Held from the read's end: a slow read still answers the next window in full.
	h.at = s.now()
	return h
}

// behind is the `.some(...)` over this read for lsn; a failed read is behind for every lsn.
func (h *replicationRead) behind(lsn string) bool {
	if h.outcome != ReplicationCheckOK {
		return true
	}
	for _, r := range h.replays {
		if r == nil || !lsnGTE(*r, lsn) {
			return true
		}
	}
	return false
}

// lsnGTE is kv-helpers.ts' lsnGTE: each side split on "/", its first two parts read with
// parseInt(part, 16) (a missing part is parseInt(undefined) = NaN), compared as JS numbers (every
// comparison with NaN is false).
func lsnGTE(lsn1, lsn2 string) bool {
	a1, b1 := lsnParts(lsn1)
	a2, b2 := lsnParts(lsn2)
	return a1 > a2 || (a1 == a2 && b1 >= b2)
}

func lsnParts(lsn string) (float64, float64) {
	parts := strings.Split(lsn, "/")
	a := parseIntHex(parts[0])
	b := math.NaN()
	if len(parts) > 1 {
		b = parseIntHex(parts[1])
	}
	return a, b
}

// parseIntHex is JS's parseInt(s, 16): leading StrWhiteSpaceChar trimmed, one optional sign, one
// optional 0x/0X prefix, then the longest run of hex digits (none: NaN). A run past 2^53 is rounded
// here digit by digit; lsnGTE compares such a value only with a replica's 32-bit part, which it
// exceeds either way.
func parseIntHex(s string) float64 {
	s = strings.TrimLeftFunc(s, jsWhiteSpace)
	sign := 1.0
	if s != "" && (s[0] == '-' || s[0] == '+') {
		if s[0] == '-' {
			sign = -1
		}
		s = s[1:]
	}
	if len(s) >= 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X') {
		s = s[2:]
	}
	v, n := 0.0, 0
	for ; n < len(s); n++ {
		d, ok := hexDigit(s[n])
		if !ok {
			break
		}
		v = v*16 + float64(d)
	}
	if n == 0 {
		return math.NaN()
	}
	return sign * v
}

func hexDigit(c byte) (int, bool) {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0'), true
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10, true
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10, true
	}
	return 0, false
}

// jsWhiteSpace is ECMAScript's StrWhiteSpaceChar: WhiteSpace (TAB, VT, FF, ZWNBSP and every Zs) and
// LineTerminator (LF, CR, LS, PS).
func jsWhiteSpace(r rune) bool {
	switch r {
	case '\t', '\v', '\f', '\n', '\r', '\uFEFF', '\u2028', '\u2029':
		return true
	}
	return unicode.Is(unicode.Zs, r)
}

// XExpires is `dayjs().add(1, 'minute').toISOString()` at now: UTC, milliseconds, a `Z`.
func XExpires(now time.Time) string {
	return now.Add(time.Minute).UTC().Format("2006-01-02T15:04:05.000Z")
}
