// Package remixgallery answers `placement.getRemixGalleryCardSummaries` (getRemixGalleryCardSummaries,
// src/server/services/remix-gallery.service.ts): the remix counts, preview thumbnails and spark
// storylines a surface's feed cards show, for one viewer. It reads the replica with Node's own
// statements (sql.go) and the shared caches Node reads; it writes only what Node's fills write, each
// behind its own switch (Deps.HostsWriter, and the hidden-preferences write-back of Deps.HiddenFill and
// Deps.BlockedByFill). DESIGN.md §22.
package remixgallery

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Querier runs one statement on the replica (the Kysely read pool's database).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// HiddenPrefs reads a viewer's hidden and blocked users (modelfeed.PackedHiddenPrefs): the ids of
// HiddenUsers, BlockedByUsers and BlockedUsers.getCached in that order, ok false when any of the three
// is not cached.
type HiddenPrefs interface {
	HiddenUserIDs(ctx context.Context, userID int) (ids []int, ok bool, err error)
}

// HostsKey is REDIS_KEYS.CACHES.REMIX_GALLERY_HOSTS: the createCachedObject holding, per host image,
// `{ hostId }` when it has any remix-gallery placement and a notFound marker when it has none
// (remix-gallery-hosts.cache.ts).
const HostsKey = "packed:caches:remix-gallery-hosts"

// Deps are what ServeCards reads.
type Deps struct {
	// Replica answers the three statements (sql.go).
	Replica Querier
	// Hosts reads the HostsKey entries; never written here (a miss is answered from the replica with
	// Node's lookup statement, and not cached).
	Hosts *hydrate.PackedReader
	// Hidden reads a signed-in viewer's excluded users (nil: every signed-in request that lists
	// storylines is handed back).
	Hidden HiddenPrefs
	// HiddenFill, when set (FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS), answers a viewer whose hidden
	// or blocked users Hidden finds not cached as Node's getCached does: the three fields read again from
	// the hash and each missing one filled from the database and written back (hiddenprefs.UserIDs, the
	// hidden-preferences route's fill), instead of the `remix-gallery-hidden-prefs-miss` hand-back. Nil
	// hands it back.
	HiddenFill *hiddenprefs.Deps
	// BlockedByFill is HiddenFill for the visibility's blocked-by list
	// (FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS): nil hands a miss back as
	// `remix-visibility-prefs-miss`.
	BlockedByFill *hiddenprefs.Deps
	// HostsWriter, when set (FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK), writes a looked-up miss back to the
	// hosts cache as Node's fetch writes it (writeHosts); nil writes nothing.
	HostsWriter redis.UniversalClient
	// Primary answers the statements Node sends to the primary (the visibility's target, space and
	// subscription reads); nil hands the visibility back.
	Primary Querier
	// BlockedBy reads a signed-in viewer's blocked-by list for the visibility's host check (nil: every
	// signed-in visibility call on another user's host is handed back, `remix-visibility-prefs-miss`).
	BlockedBy BlockedBy
	// Now stamps a written entry's cachedAt (nil: clock.Now).
	Now func() time.Time
	// TierKey is the product metadata key the visibility reads the space owner's cap tier under:
	// TIER_METADATA_KEY as config reads it, given only with FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER.
	// "" (the default) reads no tier, so an answer the owner's tier would change is the
	// `remix-visibility-tier` hand-back; so is any key other than `tier` (placement.CapTiers).
	TierKey string
	// ServeOwnerView answers the host's owner on the visibility (FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER,
	// default off): their listable pending count and the ceiling their gallery accepts. Off, the owner is
	// the `remix-visibility-owner` hand-back.
	ServeOwnerView bool
}

// maxIDs is the schema's `.max(100)` on imageIds.
const maxIDs = 100

// maxSafeInteger is Number.MAX_SAFE_INTEGER: past it a JSON number is not the integer its digits spell.
const maxSafeInteger = 1<<53 - 1

// maxExcluded is MAX_EXCLUDED_USER_IDS (src/server/utils/excluded-user-ids.ts).
const maxExcluded = 30000

// transportKeys are the keys the site's tRPC client adds to a signed-in browser's object input
// (`authed`, authedCacheBypassLink) that getRemixGalleryCardSummariesSchema and
// getRemixGalleryVisibilitySchema strip, whatever their value: ignored, as the resolvers never see
// them.
var transportKeys = map[string]bool{"authed": true}

// CardsInput is a parsed getRemixGalleryCardSummariesSchema input.
type CardsInput struct {
	// IDs are `imageIds` as sent (positive integers, duplicates kept).
	IDs []int
	// Level is `browsingLevel` as sent (nil: absent).
	Level *int
}

// ParseCardsInput reads the input getRemixGalleryCardSummariesSchema accepts (raw is trpc.ParseInput's,
// numbers as json.Number). Every shape it does not answer exactly is handed back:
//
//   - `input-unknown-key`: a key outside the schema other than `authed` (transportKeys, ignored);
//     zod strips it, and the web client never sends one;
//   - `input-invalid`: `imageIds` absent, not an array of 1 to 100 positive integers, or one past
//     Number.MAX_SAFE_INTEGER; a `browsingLevel` that is not a JSON number, or not an integer from 0 to
//     2^31-1 (the middleware turns a numeric string into a number and a JSON null into the domain cap,
//     and JS bitwise reads a level past int32 modulo 2^32: none is modelled).
func ParseCardsInput(raw map[string]any) (CardsInput, error) {
	for k := range raw {
		if k != "imageIds" && k != "browsingLevel" && !transportKeys[k] {
			return CardsInput{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["imageIds"].([]any)
	if !ok || len(list) < 1 || len(list) > maxIDs {
		return CardsInput{}, fallback.New("input-invalid")
	}
	in := CardsInput{IDs: make([]int, len(list))}
	for i, v := range list {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f < 1 || f > maxSafeInteger {
			return CardsInput{}, fallback.New("input-invalid")
		}
		in.IDs[i] = int(f)
	}
	if v, present := raw["browsingLevel"]; present {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f < 0 || f > math.MaxInt32 {
			return CardsInput{}, fallback.New("input-invalid")
		}
		l := int(f)
		in.Level = &l
	}
	return in, nil
}

// number is a JSON number's value.
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, true
	}
	return 0, false
}

// CardsLevel is the level the service is called with, for a viewer who is not a moderator:
// applyDomainFeature (stripBlockedForNonModerator, then clampToDomainCap on the raw input when the
// domain has a cap: an absent level becomes the cap), then the schema's default (PG) where nothing set
// it, then viewerBrowsingLevel (held to SFW on the green domain).
func (in CardsInput) CardsLevel(domainCap int, green bool) int {
	return routerLevel(in.Level, browsing.PG, domainCap, green)
}

// routerLevel is the level a placement procedure's service is called with, for a viewer who is not a
// moderator: applyDomainFeature on the raw input (an absent level becomes the domain's cap where it
// has one), the schema's default where nothing set it, then viewerBrowsingLevel.
func routerLevel(input *int, def, domainCap int, green bool) int {
	req := 0
	if input != nil {
		req = browsing.OnlySelectable(*input)
	}
	var level int
	switch {
	case domainCap != 0:
		level = browsing.ClampToCap(req, domainCap)
	case input == nil:
		level = def
	default:
		level = req
	}
	if green {
		level &= browsing.SFWLevels
	}
	return level
}

// CardsRequest is one call.
type CardsRequest struct {
	Input CardsInput
	// Level is CardsInput.CardsLevel for the request.
	Level int
	// ViewerID is the signed-in viewer (0: none). A moderator, an API key's user and a banned session
	// are the caller's to hand back.
	ViewerID int
	// Storylines is the router's `features.storylines && features.remixGallery` for the viewer: the
	// spark storylines are listed only when it holds.
	Storylines bool
}

// isPgInt4 is isPgInt4 for a positive id.
func isPgInt4(id int) bool { return id <= math.MaxInt32 }

// unique is `[...new Set(ids)]`: each id once, first occurrence first.
func unique(ids []int) []int {
	seen := make(map[int]bool, len(ids))
	out := make([]int, 0, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// ServeCards answers the call as getRemixGalleryCardSummaries does: `{ [hostId]: { count, entries,
// storylines? } }` with the host ids ascending (JS integer-key order). The two reads run concurrently,
// as Node's Promise.all does. Handed back:
//
//   - `remix-gallery-hidden-prefs-miss` / `-failed`: a signed-in viewer's hidden or blocked users not
//     cached / unreadable (Node reads the database and fills the hash; done here only with
//     Deps.HiddenFill, whose own `hidden-prefs-fill-failed` and `hidden-prefs-shape` stand), checked
//     only where Node reads them (storylines listed, an int4 id asked);
//   - `remix-gallery-excluded-cap`: more than MAX_EXCLUDED_USER_IDS excluded ids, where Node's cap
//     could drop some (not modelled);
//   - `remix-gallery-previews`: a storyline's previews not the jsonb array of {url, type, nsfwLevel}
//     objects the statement builds;
//   - `remix-gallery-value`: a string holding U+2028 / U+2029 or invalid UTF-8 (JSON.stringify writes
//     those otherwise than the writer here).
func ServeCards(ctx context.Context, d *Deps, req CardsRequest) (superjson.Object, error) {
	ids := unique(req.Input.IDs)
	int4 := make([]int, 0, len(ids))
	for _, id := range ids {
		if isPgInt4(id) {
			int4 = append(int4, id)
		}
	}
	levels := browsing.OnlySelectable(req.Level)

	var (
		entries    map[int]*summary
		storylines map[int]*storylineSummary
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		entries, err = entrySummaries(gctx, d, ids, int4, levels)
		return err
	})
	if req.Storylines {
		g.Go(func() (err error) {
			storylines, err = storylineSummaries(gctx, d, int4, levels, req.ViewerID)
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	for host, s := range storylines {
		e, ok := entries[host]
		if !ok {
			e = &summary{}
			entries[host] = e
		}
		e.storylines = s
	}
	return cardsValue(entries)
}

// summary is one host's RemixGalleryCardSummary.
type summary struct {
	count      int64
	entries    []entryRow
	storylines *storylineSummary
}

type entryRow struct {
	imageID, nsfwLevel int
	url, typ           string
	username           *string
}

type storylineSummary struct {
	count   int64
	entries []storylineRow
}

type storylineRow struct {
	storylineID int
	title       string
	username    *string
	previews    []preview
}

// preview is one jsonb_build_object('url', 'type', 'nsfwLevel') value.
type preview struct {
	URL       *string      `json:"url"`
	Type      *string      `json:"type"`
	NsfwLevel *json.Number `json:"nsfwLevel"`
}

// hostsWithEntries is getRemixGalleryHostsWithEntries over ids (already unique and int4): the HostsKey
// entries, a notFound marker read as no placement; every other miss (no key, a debounce marker, an
// unreadable value or a failed read) answered with the lookup's statement, as the fetch's lookup does,
// and written back only with HostsWriter (writeHosts). Node collects each entry's own `hostId`.
func hostsWithEntries(ctx context.Context, d *Deps, ids []int) (map[int]bool, error) {
	out := map[int]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	b := hydrate.NewBatch()
	rd := d.Hosts.Queue(b, HostsKey, ids, 0)
	b.Exec(ctx)
	got, writable := rd.EntriesAndWritable()
	for _, e := range got {
		if e.NotFound {
			continue
		}
		if h, ok := hydrate.Int(e.Value["hostId"]); ok {
			out[h] = true
		}
	}
	miss := hydrate.Missing(ids, got)
	if len(miss) == 0 {
		return out, nil
	}
	sql, args := hostsSQL(miss)
	rows, err := d.Replica.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[int]bool{}
	for rows.Next() {
		var h int
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		out[h] = true
		found[h] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	writeHosts(ctx, d, miss, writable, found)
	return out, nil
}

// hostsTTL is REMIX_GALLERY_HOSTS_TTL (CacheTTL.day): the EX of a written entry and of a notFound
// marker (the cache sets no notFoundTtl, and staleWhileRevalidate is off, so EX is the ttl itself).
const hostsTTL = 24 * time.Hour

// writeHosts is the write half of createCachedObject's fetch for the hosts cache
// (packages/civitai-redis/src/cached-array.ts, `fillIfAbsent: true`): each looked-up miss Node would
// write (writable: no key or an undecodable value; never a debounce marker's id, Node's dontCache, nor
// a failed read) gets `{ hostId, cachedAt }` when the lookup found it and `{ hostId, notFound: true,
// cachedAt }` when not, packed as msgpackr packs them, SET NX with the day's EX: a key a bust or another
// fill holds is left alone. Best effort, as Node's: a failed write leaves the miss to the next read.
func writeHosts(ctx context.Context, d *Deps, miss []int, writable, found map[int]bool) {
	if d.HostsWriter == nil || len(writable) == 0 {
		return
	}
	now := clock.Now
	if d.Now != nil {
		now = d.Now
	}
	at := now().UTC().Truncate(time.Millisecond)
	_, _ = d.HostsWriter.Pipelined(ctx, func(p redis.Pipeliner) error {
		for _, id := range miss {
			if !writable[id] {
				continue
			}
			v := jspack.O("hostId", id, "cachedAt", at)
			if !found[id] {
				v = jspack.O("hostId", id, "notFound", true, "cachedAt", at)
			}
			p.SetNX(ctx, d.Hosts.Prefix+HostsKey+":"+strconv.Itoa(id), jspack.Pack(v), hostsTTL)
		}
		return nil
	})
}

// entrySummaries is getRemixEntrySummaries: ids (unique, in order) narrowed to the hosts with any
// placement, then the statement over them.
func entrySummaries(ctx context.Context, d *Deps, ids, int4 []int, levels int) (map[int]*summary, error) {
	with, err := hostsWithEntries(ctx, d, int4)
	if err != nil {
		return nil, err
	}
	hosts := make([]int, 0, len(with))
	for _, id := range ids {
		if with[id] {
			hosts = append(hosts, id)
		}
	}
	out := map[int]*summary{}
	if len(hosts) == 0 {
		return out, nil
	}
	sql, args := entriesSQL(hosts, levels)
	rows, err := d.Replica.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			host  int
			e     entryRow
			total int64
		)
		if err := rows.Scan(&host, &e.imageID, &e.url, &e.typ, &e.nsfwLevel, &e.username, &total); err != nil {
			return nil, err
		}
		s, ok := out[host]
		if !ok {
			s = &summary{count: total}
			out[host] = s
		}
		s.entries = append(s.entries, e)
	}
	return out, rows.Err()
}

// excludedIDs is getViewerExcludedIds for a signed-in viewer: the hidden users, then a block either
// way, each once in first-seen order (the Set Node spreads into the statement).
func excludedIDs(ctx context.Context, d *Deps, viewerID int) ([]int, error) {
	if d.Hidden == nil {
		return nil, fallback.New("remix-gallery-hidden-prefs-miss")
	}
	ids, ok, err := d.Hidden.HiddenUserIDs(ctx, viewerID)
	if err != nil {
		return nil, fallback.Wrap("remix-gallery-hidden-prefs-failed", err)
	}
	if !ok {
		if d.HiddenFill == nil {
			return nil, fallback.New("remix-gallery-hidden-prefs-miss")
		}
		lists, err := hiddenprefs.UserIDs(ctx, d.HiddenFill, viewerID,
			hiddenprefs.FieldHiddenUsers, hiddenprefs.FieldBlockedByUsers, hiddenprefs.FieldBlockedUsers)
		if err != nil {
			return nil, fillErr(err, "remix-gallery-hidden-prefs-miss", "remix-gallery-hidden-prefs-failed")
		}
		ids = append(append(append([]int(nil), lists[0]...), lists[1]...), lists[2]...)
	}
	if len(ids) > maxExcluded {
		return nil, fallback.New("remix-gallery-excluded-cap")
	}
	return unique(ids), nil
}

// fillErr is a hiddenprefs.UserIDs fallback as the route names it: a field the fill cannot read (off,
// or a block list with no primary pool) is the route's own miss, a failed hash read its own read
// failure; the fill's other reasons (hidden-prefs-fill-failed, hidden-prefs-shape) stand.
func fillErr(err error, miss, failed string) error {
	switch fallback.Reason(err) {
	case hiddenprefs.ReasonFieldMiss:
		return fallback.Wrap(miss, err)
	case hiddenprefs.ReasonHashFailed:
		return fallback.Wrap(failed, err)
	}
	return err
}

// storylineSummaries is getSparkStorylineSummaries over the request's int4 ids.
func storylineSummaries(ctx context.Context, d *Deps, ids []int, levels, viewerID int) (map[int]*storylineSummary, error) {
	out := map[int]*storylineSummary{}
	if len(ids) == 0 {
		return out, nil
	}
	excluded := []int{}
	if viewerID != 0 {
		var err error
		if excluded, err = excludedIDs(ctx, d, viewerID); err != nil {
			return nil, err
		}
	}
	sql, args := storylinesSQL(ids, levels, excluded)
	rows, err := d.Replica.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			r        storylineRow
			host     int
			total    int64
			previews []byte
		)
		if err := rows.Scan(&r.storylineID, &r.title, &host, &r.username, &total, &previews); err != nil {
			return nil, err
		}
		if r.previews, err = decodePreviews(previews); err != nil {
			return nil, err
		}
		s, ok := out[host]
		if !ok {
			s = &storylineSummary{count: total}
			out[host] = s
		}
		s.entries = append(s.entries, r)
	}
	return out, rows.Err()
}

// decodePreviews reads the previews column: a JSON array of objects holding exactly url, type and
// nsfwLevel, each non-null (the statement builds nothing else).
func decodePreviews(b []byte) ([]preview, error) {
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.UseNumber()
	dec.DisallowUnknownFields()
	var out []preview
	if err := dec.Decode(&out); err != nil || out == nil || dec.More() {
		return nil, fallback.New("remix-gallery-previews")
	}
	for _, p := range out {
		if p.URL == nil || p.Type == nil || p.NsfwLevel == nil {
			return nil, fallback.New("remix-gallery-previews")
		}
		if _, err := p.NsfwLevel.Int64(); err != nil {
			return nil, fallback.New("remix-gallery-previews")
		}
	}
	return out, nil
}

// plainString reports whether s is UTF-8 holding neither U+2028 nor U+2029: a string the superjson
// writer here writes as JSON.stringify does.
func plainString(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsAny(s, "  ")
}

var errValue = fallback.New("remix-gallery-value")

// str is a string member's value, or errValue.
func str(s string) (any, error) {
	if !plainString(s) {
		return nil, errValue
	}
	return s, nil
}

// nullable is a nullable string member's value (nil: null).
func nullable(s *string) (any, error) {
	if s == nil {
		return nil, nil
	}
	return str(*s)
}

// cardsValue is the procedure's value: one member per host, ids ascending, each `{ count, entries }`
// with `storylines` appended where it was listed (Node assigns it after building the summary).
func cardsValue(m map[int]*summary) (superjson.Object, error) {
	hosts := make([]int, 0, len(m))
	for h := range m {
		hosts = append(hosts, h)
	}
	slices.Sort(hosts)
	out := make(superjson.Object, 0, len(hosts))
	for _, h := range hosts {
		s := m[h]
		entries := make([]any, 0, len(s.entries))
		for _, e := range s.entries {
			url, err := str(e.url)
			if err != nil {
				return nil, err
			}
			typ, err := str(e.typ)
			if err != nil {
				return nil, err
			}
			user, err := nullable(e.username)
			if err != nil {
				return nil, err
			}
			entries = append(entries, superjson.Object{
				{Key: "imageId", Val: e.imageID},
				{Key: "url", Val: url},
				{Key: "type", Val: typ},
				{Key: "username", Val: user},
				{Key: "nsfwLevel", Val: e.nsfwLevel},
			})
		}
		obj := superjson.Object{{Key: "count", Val: s.count}, {Key: "entries", Val: entries}}
		if s.storylines != nil {
			v, err := storylinesValue(s.storylines)
			if err != nil {
				return nil, err
			}
			obj = append(obj, superjson.Field{Key: "storylines", Val: v})
		}
		out = append(out, superjson.Field{Key: strconv.Itoa(h), Val: obj})
	}
	return out, nil
}

func storylinesValue(s *storylineSummary) (superjson.Object, error) {
	entries := make([]any, 0, len(s.entries))
	for _, e := range s.entries {
		title, err := str(e.title)
		if err != nil {
			return nil, err
		}
		user, err := nullable(e.username)
		if err != nil {
			return nil, err
		}
		previews := make([]any, 0, len(e.previews))
		for _, p := range e.previews {
			url, err := str(*p.URL)
			if err != nil {
				return nil, err
			}
			typ, err := str(*p.Type)
			if err != nil {
				return nil, err
			}
			n, _ := p.NsfwLevel.Int64()
			// jsonb's key order (shorter first): url, type, nsfwLevel, which JSON.parse keeps.
			previews = append(previews, superjson.Object{
				{Key: "url", Val: url}, {Key: "type", Val: typ}, {Key: "nsfwLevel", Val: n},
			})
		}
		entries = append(entries, superjson.Object{
			{Key: "storylineId", Val: e.storylineID},
			{Key: "title", Val: title},
			{Key: "username", Val: user},
			{Key: "previews", Val: previews},
		})
	}
	return superjson.Object{{Key: "count", Val: s.count}, {Key: "entries", Val: entries}}, nil
}
