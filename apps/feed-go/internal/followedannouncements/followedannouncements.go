// Package followedannouncements answers `announcement.getFollowedAnnouncements` (getFollowedAnnouncements,
// src/server/services/creator-announcement.service.ts) for the case almost every call is: a viewer who
// follows nobody with a live announcement. The bell asks on every signed-in page, and Node answers that
// viewer `{ items: [], nextCursor: undefined }`, either from its live-author short-circuit (behind the
// CREATOR_FEED_SHORTCIRCUIT switch, over a per-pod memo of the live authors) or from the feed query
// itself, which finds no row.
//
// This port reads one statement on the replica, at the request's instant: does any announcement exist
// that is not profile-only, is enabled and live (startsAt <= now or null, endsAt >= now or null, the
// window activeAnnouncementWhere(now) reads), is in the request's domain (when it has one), and whose
// author the viewer follows. Every one of those is a condition of Node's feed query
// (followedAnnouncementsWhere); the query's other conditions (the author not banned, no mute, no block
// or hide either way) only remove rows. So no such row means Node's query has no row, and the answer is
// Empty; any row is handed back, and the feed, its covers and author identity are Node's. Nothing is
// written. DESIGN.md §44.
package followedannouncements

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Hand-back reasons of this package (the route's own are in internal/server/emptyreads.go).
const (
	// ReasonCursor: a `cursor` was sent, so the client is paging a feed that had rows. The app answers
	// it.
	ReasonCursor = "followed-announcements-cursor"
	// ReasonLimit: a `limit` in the schema's range that is not an integer. Node's answer then depends on
	// which of its paths runs (the feed query refuses a fractional take); the app answers it.
	ReasonLimit = "followed-announcements-limit"
	// ReasonPresent: a live announcement by an author the viewer follows exists. Whether the viewer is
	// shown it (mutes, blocks, bans) and the item itself are Node's.
	ReasonPresent = "followed-announcements-present"
	// ReasonRead: the statement failed; the app answers it.
	ReasonRead = "followed-announcements-read"
)

// Reasons are every hand-back reason the package returns (input-invalid and input-unknown-key are the
// route's), for the route's seeded series.
var Reasons = []string{ReasonCursor, ReasonLimit, ReasonPresent, ReasonRead}

// SQL asks whether the viewer ($1) follows an author with a live, feedable announcement at the instant
// $2 (both bounds read the same instant, as activeAnnouncementWhere(now) does). It is this port's own
// statement, not Node's: each condition is one of followedAnnouncementsWhere's, so its answer is false
// whenever Node's feed query has no row.
const SQL = `select exists (select 1 from "Announcement" inner join "UserEngagement" on "UserEngagement"."targetUserId" = "Announcement"."userId" where "UserEngagement"."userId" = $1 and "UserEngagement"."type" = 'Follow' and "Announcement"."profileOnly" = false and "Announcement"."disabled" = false and ("Announcement"."startsAt" <= $2 or "Announcement"."startsAt" is null) and ("Announcement"."endsAt" >= $2 or "Announcement"."endsAt" is null))`

// DomainSQL is SQL for a request with a domain color: $3 is `[all, color]`, the overlap Prisma's
// `domain: { hasSome: [all, color] }` reads.
const DomainSQL = `select exists (select 1 from "Announcement" inner join "UserEngagement" on "UserEngagement"."targetUserId" = "Announcement"."userId" where "UserEngagement"."userId" = $1 and "UserEngagement"."type" = 'Follow' and "Announcement"."profileOnly" = false and "Announcement"."disabled" = false and ("Announcement"."startsAt" <= $2 or "Announcement"."startsAt" is null) and ("Announcement"."endsAt" >= $2 or "Announcement"."endsAt" is null) and "Announcement"."domain"::text[] && $3::text[])`

// Querier runs one statement on the replica (the pool Node's dbRead reads).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

var errInvalid = fallback.New("input-invalid")

// inputKeys are the schema's keys and `authed`, which the web client adds to a signed-in browser's input
// and zod strips.
var inputKeys = map[string]bool{"limit": true, "cursor": true, "domain": true, "authed": true}

// domains are DomainColor's values, the set the schema's `domain` takes.
var domains = map[string]bool{"red": true, "green": true, "blue": true, "all": true}

// ParseInput reads the procedure's input (`{ limit = 20, cursor?, domain? }`, `.default({ limit: 20 })`)
// as zod reads it; raw is trpc.ParseInput's (numbers as json.Number), nil for an absent input, which the
// default answers. A sent `domain` is checked and then not used: applyRequestDomainColor overwrites it
// with the request host's color. Handed back:
//
//   - `input-unknown-key`: a key other than the schema's and `authed` (zod strips it; the client never
//     sends one);
//   - `input-invalid`: a `limit` that is not a finite JSON number in [1, 50], a `cursor` that is not a
//     number, a `domain` that is not one of DomainColor's values (null included: the schema's 400);
//   - ReasonLimit: a fractional `limit` in range;
//   - ReasonCursor: any numeric `cursor`.
func ParseInput(raw map[string]any) error {
	for k := range raw {
		if !inputKeys[k] {
			return fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	if v, ok := raw["limit"]; ok {
		f, ok := number(v)
		if !ok || f < 1 || f > 50 {
			return errInvalid
		}
		if f != math.Trunc(f) {
			return fallback.New(ReasonLimit)
		}
	}
	if v, ok := raw["cursor"]; ok {
		if _, ok := number(v); !ok {
			return errInvalid
		}
		return fallback.New(ReasonCursor)
	}
	if v, ok := raw["domain"]; ok {
		d, ok := v.(string)
		if !ok || !domains[d] {
			return errInvalid
		}
	}
	return nil
}

// number is a JSON number's finite value.
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	}
	return 0, false
}

// Empty is Node's answer when the feed has no row: `{ items: [], nextCursor: undefined }`, in that key
// order (superjson writes the undefined as null with its annotation; devalue as undefined).
func Empty() superjson.Object {
	return superjson.Object{{Key: "items", Val: []any{}}, {Key: "nextCursor", Val: superjson.Undefined{}}}
}

// Serve is getFollowedAnnouncements for viewerID on the request's domain color ("" for none: no domain
// condition, as Node's) at now, answered Empty when the viewer follows no author with a live, feedable
// announcement. Handed back: ReasonPresent (one exists), ReasonRead (the statement failed).
func Serve(ctx context.Context, q Querier, viewerID int, domain string, now time.Time) (superjson.Object, error) {
	sql := SQL
	args := []any{viewerID, now.UTC()}
	if domain != "" {
		sql = DomainSQL
		args = append(args, []string{"all", domain})
	}
	present, err := exists(ctx, q, sql, args)
	if err != nil {
		return nil, fallback.Wrap(ReasonRead, err)
	}
	if present {
		return nil, fallback.New(ReasonPresent)
	}
	return Empty(), nil
}

var errNoRow = errors.New("select exists answered no row")

// exists reads the one boolean row of an `exists` statement.
func exists(ctx context.Context, q Querier, sql string, args []any) (bool, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return false, err
		}
		return false, errNoRow
	}
	var present bool
	if err := rows.Scan(&present); err != nil {
		return false, err
	}
	return present, rows.Err()
}
