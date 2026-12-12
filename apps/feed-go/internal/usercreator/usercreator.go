// Package usercreator is the port of `user.getCreator`'s id lookup (DESIGN.md §26): the creator card a
// signed-in browser asks for by user id (the header's own card, CreatorCard, the hover card), answered
// from the creator-card cache entry getUserCreator reads first (`userCreatorCache`,
// src/server/services/user-creator.service.ts). It answers that entry's hit; with Deps.FillMisses
// (FEED_GO_USER_CREATOR_SERVE_CACHE_MISS) a missing entry too, read from the replica as Node's lookup
// reads it (fill.go) and, with Deps.WriteBack, written back through a lease (writeback.go); with
// Deps.ServeUsername (FEED_GO_USER_CREATOR_SERVE_USERNAME) a username lookup, read from the replica
// uncached as Node reads it. Everything else is a named fallback, handed to the Node app.
//
// testdata/golden/user-creator (gen-user-creator.mjs, the real handler over the entry its own lookup
// wrote) holds the answers; src/server/__tests__/feed-go-user-creator.test.ts runs the handler again
// through the real cache builder.
package usercreator

import (
	"context"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// KeyUserCreator is REDIS_KEYS.CACHES.USER_CREATOR (packages/civitai-redis/src/client.ts): one entry
// per user id, `${key}:${id}`, written by userCreatorCache (createCachedObject, idKey `id`, ttl
// CacheTTL.xs, no stale-while-revalidate, no negative entries, no compression, no L1) as
// `{ ...fetchUserCreator(id), cachedAt }`.
const KeyUserCreator = "packed:caches:user-creator"

// SystemUserID is constants.system.user.id: getUserCreatorHandler answers null for it before reading
// anything.
const SystemUserID = -1

// Hand-back reasons of this package (the route's own are in internal/server/usercreator.go).
const (
	// ReasonUsername: the input names a `username` (with or without an id) while Deps.ServeUsername is
	// off (getUserCreator reads the database for it, fetchUserCreator, uncached), or an empty one (Node
	// reads the database with it; not ported).
	ReasonUsername = "user-creator-username"
	// ReasonNoID: neither an id nor a username (the handler's BAD_REQUEST).
	ReasonNoID = "user-creator-no-id"
	// ReasonID: an id that is not the system user's and not a positive int4: the handler's BAD_REQUEST
	// for 0, and a cache key or a lookup this port does not spell as Node does for the rest.
	ReasonID = "user-creator-id"
	// ReasonShowcaseWindow: the showcase hat may be live (commentv3.ShowcaseMayBeLive), which this port
	// does not read.
	ReasonShowcaseWindow = "user-creator-showcase-window"
	// ReasonCacheMiss: no entry (or a lease, writeback.go) while Deps.FillMisses is off. Node looks the
	// card up and writes it.
	ReasonCacheMiss = "user-creator-cache-miss"
	// ReasonCacheFailed: the GET failed. Node's read fails open to the lookup.
	ReasonCacheFailed = "user-creator-cache-failed"
	// ReasonCacheDecode: not msgpack, or not an object (Node's packed read evicts it and looks the card
	// up), or a compressed value (this cache is never written compressed).
	ReasonCacheDecode = "user-creator-cache-decode"
	// ReasonCacheDebounce: a bust's `{ debounce: true }` marker. Node looks the card up and writes nothing.
	ReasonCacheDebounce = "user-creator-cache-debounce"
	// ReasonCacheNotFound: a `{ notFound: true }` marker (never written by this cache: Node then answers
	// NOT_FOUND without a lookup).
	ReasonCacheNotFound = "user-creator-cache-not-found"
	// ReasonCacheID: the entry's `id` is not the id it is filed under. Node keys the entries it read by
	// their `id`, so it reads this one as a miss.
	ReasonCacheID = "user-creator-cache-id"
	// ReasonValue: a value in the answer superjson would write otherwise than this service
	// (jspack.Wire).
	ReasonValue = "user-creator-value"
	// ReasonFillFailed: the fill's database read failed (Node's would answer an error; the Node app
	// answers it instead). Nothing is written.
	ReasonFillFailed = "user-creator-fill-failed"
	// ReasonFillNotFound: the fill or the username lookup found no creator (deleted, or none): Node's
	// NOT_FOUND, answered by the Node app. Nothing is written (no negative entries).
	ReasonFillNotFound = "user-creator-fill-not-found"
	// ReasonFillValue: a row this port does not map as Node does (buildRecord). Nothing is written.
	ReasonFillValue = "user-creator-fill-value"
)

// Getter reads the cache cluster.
type Getter interface {
	Get(ctx context.Context, key string) *redis.StringCmd
}

// Fill lookups (Deps.Observe's first label): a missing entry filled, or a username looked up.
const (
	LookupCacheMiss = "cache_miss"
	LookupUsername  = "username"
)

// Deps are what Serve reads.
type Deps struct {
	// Cache is the cache cluster holding the `packed:caches:user-creator:*` entries (read only: the
	// write-back writes through Writer).
	Cache Getter
	// Prefix is prepended to every key (config.CacheKeyPrefix: CACHE_KEY_NAMESPACE outside production).
	Prefix string

	// FillMisses (FEED_GO_USER_CREATOR_SERVE_CACHE_MISS): a missing entry is read from Replica as Node's
	// lookup reads it and answered, rather than handed back (ReasonCacheMiss).
	FillMisses bool
	// ServeUsername (FEED_GO_USER_CREATOR_SERVE_USERNAME): a username lookup is read from Replica as
	// Node reads it (uncached) and answered, rather than handed back (ReasonUsername).
	ServeUsername bool
	// Replica is the replica Node's kyselyRead reads, one connection per lookup. Nil: neither is served.
	Replica Conns
	// WriteBack writes a filled entry back through Writer (writeback.go). Never in eval mode or with a
	// frozen clock (cmd/feed-go).
	WriteBack bool
	Writer    Writer
	// WriteTimeout bounds each write-back round trip (DefaultWriteTimeout when 0).
	WriteTimeout time.Duration
	// Now is the clock of `cachedAt` and of the lease's stamp (time.Now when nil).
	Now func() time.Time
	// Observe counts each fill's outcomes by lookup (LookupCacheMiss: FillOutcomes; LookupUsername:
	// FillLatencyOutcomes); ObserveFillLatency times each database read.
	Observe            func(lookup, outcome string)
	ObserveFillLatency func(lookup, outcome string, took time.Duration)
}

// Request is one parsed call.
type Request struct {
	// ID is the input's `id`: SystemUserID, a positive int4, or 0 for a username lookup without one.
	ID int
	// Username is the input's `username`, lowercased as the handler does, when HasUsername.
	Username    string
	HasUsername bool
	// ShowcaseMayBeLive is whether a Node server can be inside the showcase window now
	// (commentv3.ShowcaseMayBeLive at the route's clock).
	ShowcaseMayBeLive bool
}

// inputKeys are getUserByUsernameSchema's keys; transportKeys the one the web client adds to a
// signed-in browser's input (`authed`, authedCacheBypassLink): zod strips it.
var (
	inputKeys     = map[string]bool{"username": true, "id": true, "leaderboardId": true}
	transportKeys = map[string]bool{"authed": true}
)

var errInvalid = fallback.New("input-invalid")

// ParseInput is ParseLookup with username lookups handed back, returning the id.
func ParseInput(raw map[string]any) (int, error) {
	req, err := ParseLookup(raw, false)
	return req.ID, err
}

// ParseLookup reads the input (raw is trpc.ParseInput's, numbers as json.Number). Every shape not
// answered exactly is handed back:
//
//   - a key outside the schema other than `authed` is `input-unknown-key` (zod strips it);
//   - a `username` key is ReasonUsername unless username (Deps.ServeUsername), whatever its value;
//   - an `id` that is not a number, a `leaderboardId` that is not a string, or (with username) a
//     `username` that is not a string of [A-Za-z0-9_] (usernameSchema) is `input-invalid` (the
//     schema's 400). A string `leaderboardId` is accepted and ignored, as getUserCreator ignores it;
//   - an empty `username` is ReasonUsername; no `id` and no `username` is ReasonNoID;
//   - an `id` other than SystemUserID that is not a positive int4 is ReasonID.
//
// A username is lowercased (the handler's `username.toLowerCase()`: ASCII, by the schema).
func ParseLookup(raw map[string]any, username bool) (Request, error) {
	for k := range raw {
		if !inputKeys[k] && !transportKeys[k] {
			return Request{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	u, hasUsername := raw["username"]
	if hasUsername && !username {
		return Request{}, fallback.New(ReasonUsername)
	}
	if v, has := raw["leaderboardId"]; has {
		if _, ok := v.(string); !ok {
			return Request{}, errInvalid
		}
	}
	var req Request
	if hasUsername {
		s, ok := u.(string)
		if !ok || !usernameChars(s) {
			return Request{}, errInvalid
		}
		if s == "" {
			return Request{}, fallback.New(ReasonUsername)
		}
		req.Username, req.HasUsername = strings.ToLower(s), true
	}
	v, has := raw["id"]
	if !has {
		if req.HasUsername {
			return req, nil
		}
		return Request{}, fallback.New(ReasonNoID)
	}
	id, ok := number(v)
	if !ok {
		return Request{}, errInvalid
	}
	if id == SystemUserID {
		req.ID = SystemUserID
		return req, nil
	}
	if id != math.Trunc(id) || id < 1 || id > math.MaxInt32 {
		return Request{}, fallback.New(ReasonID)
	}
	req.ID = int(id)
	return req, nil
}

// usernameChars is usernameSchema's /^[A-Za-z0-9_]*$/.
func usernameChars(s string) bool {
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '_':
		default:
			return false
		}
	}
	return true
}

// number is a JSON number's value (trpc.ParseInput reads numbers as json.Number).
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case interface{ Float64() (float64, error) }:
		f, err := t.Float64()
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	}
	return 0, false
}

// Key is the entry's key for id (without the deployment prefix).
func Key(id int) string {
	return KeyUserCreator + ":" + strconv.Itoa(id)
}

// Serve answers getUserCreatorHandler for a viewer who is not a moderator (the route hands moderators
// back): getUserCreator's `{ ...card, showcaseHat }`, then the handler's mask of the two
// moderator-only fields, or a fallback.
//
//   - SystemUserID, or the system user's username: null, before anything is read;
//   - ReasonShowcaseWindow inside the showcase window (outside it, getShowcaseHatsForUsers answers `{}`
//     before reading anything, so `showcaseHat` is null);
//   - a username lookup: read from the replica (Deps.ServeUsername), never cached, else ReasonUsername;
//   - the entry: a missing one (or a lease) is filled with Deps.FillMisses (fillMiss), else
//     ReasonCacheMiss; ReasonCacheFailed, ReasonCacheDecode, ReasonCacheNotFound, ReasonCacheDebounce,
//     ReasonCacheID (see each);
//   - ReasonValue for a value superjson would write otherwise than this service.
//
// The answer is the card in its own key order with `cachedAt` removed (the builder deletes it),
// `showcaseHat` assigned (appended), then `excludeFromLeaderboards` and `excludeFromEventPoints`
// assigned false: each in place when the record holds it, else appended, as JS assignment does.
// The entry's age is not read: with no stale-while-revalidate, Node serves an entry for as long as
// Redis keeps it.
func Serve(ctx context.Context, d *Deps, req Request) (any, error) {
	if req.ID == SystemUserID || (req.HasUsername && req.Username == systemUsername) {
		return nil, nil
	}
	if req.ShowcaseMayBeLive {
		return nil, fallback.New(ReasonShowcaseWindow)
	}
	if req.HasUsername {
		if !d.ServeUsername || d.Replica == nil {
			return nil, fallback.New(ReasonUsername)
		}
		return d.lookupUsername(ctx, req)
	}
	raw, err := d.Cache.Get(ctx, d.Prefix+Key(req.ID)).Bytes()
	if errors.Is(err, redis.Nil) || (err == nil && IsLease(raw)) {
		if !d.FillMisses || d.Replica == nil {
			return nil, fallback.New(ReasonCacheMiss)
		}
		return d.fillMiss(ctx, req.ID)
	}
	if err != nil {
		return nil, fallback.Wrap(ReasonCacheFailed, err)
	}
	decoded, err := jspack.DecodeBigInt(raw)
	if err != nil {
		return nil, fallback.Wrap(ReasonCacheDecode, err)
	}
	entry, isObj := decoded.(jspack.Obj)
	if !isObj {
		return nil, fallback.Newf(ReasonCacheDecode, "a %T entry", decoded)
	}
	if v, _ := entry.Get("notFound"); jspack.Truthy(v) {
		return nil, fallback.New(ReasonCacheNotFound)
	}
	if v, _ := entry.Get("debounce"); jspack.Truthy(v) {
		return nil, fallback.New(ReasonCacheDebounce)
	}
	if v, _ := entry.Get("id"); v != float64(req.ID) {
		return nil, fallback.Newf(ReasonCacheID, "%v under %d", v, req.ID)
	}
	return answer(entry)
}

// answer is the handler's answer from a card (an entry, or a record this service read): `cachedAt`
// removed, `showcaseHat` and the mask assigned.
func answer(entry jspack.Obj) (any, error) {
	record := make(jspack.Obj, 0, len(entry))
	for _, kv := range entry {
		if kv.K != "cachedAt" {
			record = append(record, kv)
		}
	}
	w, err := jspack.Wire(record)
	if err != nil {
		return nil, fallback.Newf(ReasonValue, "%s", err.Error())
	}
	out := w.(superjson.Object)
	out.Set("showcaseHat", nil)
	out.Set("excludeFromLeaderboards", false)
	out.Set("excludeFromEventPoints", false)
	return out, nil
}

// answerRecord answers a record this service built, read back through the cache's own encoding
// (msgpackr's pack, msgpackr's unpack), so a filled answer is the one the entry it wrote answers.
func answerRecord(record jspack.Obj) (any, error) {
	decoded, err := jspack.DecodeBigInt(jspack.Pack(record))
	if err != nil {
		return nil, fallback.Wrap(ReasonFillValue, err)
	}
	entry, isObj := decoded.(jspack.Obj)
	if !isObj {
		return nil, fallback.Newf(ReasonFillValue, "a %T record", decoded)
	}
	return answer(entry)
}

// read is one database lookup, timed and counted by lookup: the row and stats, or the outcome's
// fallback (ReasonFillFailed, ReasonFillNotFound).
func (d *Deps) read(ctx context.Context, lookup string, w Where) (jspack.Obj, error) {
	start := time.Now()
	row, stats, err := readCreator(ctx, d.Replica, w)
	outcome := FillFilled
	switch {
	case err != nil:
		outcome = FillFailed
	case row == nil:
		outcome = FillNotFound
	}
	if d.ObserveFillLatency != nil {
		d.ObserveFillLatency(lookup, outcome, time.Since(start))
	}
	if d.Observe != nil {
		d.Observe(lookup, outcome)
	}
	switch {
	case err != nil:
		return nil, fallback.Wrap(ReasonFillFailed, err)
	case row == nil:
		return nil, fallback.New(ReasonFillNotFound)
	}
	return buildRecord(row, stats)
}

// lookupUsername is getUserCreator's username lookup: fetchUserCreator, uncached (nothing is read
// from or written to the cache).
func (d *Deps) lookupUsername(ctx context.Context, req Request) (any, error) {
	w := Where{Username: req.Username, HasUsername: true}
	if req.ID > 0 {
		w.ID, w.HasID = req.ID, true
	}
	record, err := d.read(ctx, LookupUsername, w)
	if err != nil {
		return nil, err
	}
	return answerRecord(record)
}

// fillMiss is userCreatorCache's fetch on a missing entry: the lookup (leased first, with the
// write-back on), then `{ ...record, cachedAt }` written where the lease still stands, and the record
// answered. A read that fails, finds no creator or maps a row this port does not hands back, after
// releasing the lease; nothing is written.
func (d *Deps) fillMiss(ctx context.Context, id int) (any, error) {
	key := d.Prefix + Key(id)
	var lease string
	if d.writesBack() {
		lease = d.takeLease(ctx, key)
	}
	record, err := d.read(ctx, LookupCacheMiss, Where{ID: id, HasID: true})
	if err != nil {
		d.releaseLease(ctx, key, lease)
		return nil, err
	}
	if lease != "" {
		entry := append(append(make(jspack.Obj, 0, len(record)+1), record...), jspack.KV{K: "cachedAt", V: d.now()})
		d.writeLeased(ctx, key, lease, jspack.Pack(entry))
	}
	return answerRecord(record)
}
