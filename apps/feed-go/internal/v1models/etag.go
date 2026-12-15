package v1models

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"
	"unicode"
)

// MixedAuthEndpoint's `etag` query (src/server/utils/endpoint-helpers.ts): a request whose
// `req.query.etag` is truthy and not "" has the first value checked against the read replicas'
// replay positions on the primary (checkNotUpToDate, packages/civitai-db/src/kv-helpers.ts), and an
// answer from replicas that are not up to date carries `X-Expires`, a minute from the check.

// sqlReplicationStatus is checkNotUpToDate's statement, word for word (dbWrite: the primary).
const sqlReplicationStatus = `SELECT replay_lsn::text FROM get_replication_status() where application_name like 'ro-c16-%'`

// The outcomes of one replication-status check (ReplicationCheck), as the route counts them.
const (
	// ReplicationCheckOK: the primary answered; the answer may still be "not up to date".
	ReplicationCheckOK = "ok"
	// ReplicationCheckError: the read failed (no EXECUTE on the function, the primary down, the
	// request gone); answered as Node's catch answers it, not up to date.
	ReplicationCheckError = "error"
	// ReplicationCheckTimeout: the primary did not answer within the check's own timeout; answered as
	// a failed read.
	ReplicationCheckTimeout = "timeout"
)

// ReplicationCheckOutcomes are every ReplicationCheck outcome, for seeding the route's counter.
var ReplicationCheckOutcomes = []string{ReplicationCheckOK, ReplicationCheckError, ReplicationCheckTimeout}

// ReplicationCheck is checkNotUpToDate(lsn) on primary, given at most timeout of its own (the request's
// deadline still applies): behind is true when any replica row is not at or past lsn
// (`roRes.some((row) => !lsnGTE(row.replay_lsn, lsn))`), and true when the read fails or times out, as
// Node's catch answers. A row whose replay_lsn is NULL makes Node's `lsn1.split` throw inside that
// try, so it reads true too; no row reads false. outcome is one of ReplicationCheckOutcomes.
func ReplicationCheck(ctx context.Context, primary Querier, lsn string, timeout time.Duration) (behind bool, outcome string) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	rows, err := queryRows(cctx, primary, sqlReplicationStatus)
	if err != nil {
		if ctx.Err() == nil && errors.Is(cctx.Err(), context.DeadlineExceeded) {
			return true, ReplicationCheckTimeout
		}
		return true, ReplicationCheckError
	}
	for _, r := range rows {
		replay, ok := r["replay_lsn"].(string)
		if !ok || !lsnGTE(replay, lsn) {
			return true, ReplicationCheckOK
		}
	}
	return false, ReplicationCheckOK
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
