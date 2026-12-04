// Package usercreator is the port of `user.getCreator`'s id lookup (DESIGN.md §26): the creator card a
// signed-in browser asks for by user id (the header's own card, CreatorCard, the hover card), answered
// from the creator-card cache entry getUserCreator reads first (`userCreatorCache`,
// src/server/services/user-creator.service.ts). It answers only that entry's hit; everything else is a
// named fallback, handed to the Node app. It never writes the entry: Deps.Cache can only GET.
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
	// ReasonUsername: the input names a `username` (with or without an id). getUserCreator reads the
	// database for it (fetchUserCreator, uncached), which this port does not.
	ReasonUsername = "user-creator-username"
	// ReasonNoID: neither an id nor a username (the handler's BAD_REQUEST).
	ReasonNoID = "user-creator-no-id"
	// ReasonID: an id that is not the system user's and not a positive int4: the handler's BAD_REQUEST
	// for 0, and a cache key or a lookup this port does not spell as Node does for the rest.
	ReasonID = "user-creator-id"
	// ReasonShowcaseWindow: the showcase hat may be live (commentv3.ShowcaseMayBeLive), which this port
	// does not read.
	ReasonShowcaseWindow = "user-creator-showcase-window"
	// ReasonCacheMiss: no entry. Node looks the card up and writes it.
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
)

// Getter reads the cache cluster. Only GET: this package never writes the entry.
type Getter interface {
	Get(ctx context.Context, key string) *redis.StringCmd
}

// Deps are what Serve reads.
type Deps struct {
	// Cache is the cache cluster holding the `packed:caches:user-creator:*` entries.
	Cache Getter
	// Prefix is prepended to every key (config.CacheKeyPrefix: CACHE_KEY_NAMESPACE outside production).
	Prefix string
}

// Request is one parsed call.
type Request struct {
	// ID is the input's `id`: SystemUserID, or a positive int4 (ParseInput).
	ID int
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

// ParseInput reads the input (raw is trpc.ParseInput's, numbers as json.Number) and returns its `id`.
// Every shape not answered exactly is handed back:
//
//   - a key outside the schema other than `authed` is `input-unknown-key` (zod strips it);
//   - a `username` key, whatever its value, is ReasonUsername (the database lookup, not ported);
//   - an `id` that is not a number, or a `leaderboardId` that is not a string, is `input-invalid` (the
//     schema's 400). A string `leaderboardId` is accepted and ignored, as getUserCreator ignores it;
//   - no `id` is ReasonNoID;
//   - an `id` other than SystemUserID that is not a positive int4 is ReasonID.
func ParseInput(raw map[string]any) (int, error) {
	for k := range raw {
		if !inputKeys[k] && !transportKeys[k] {
			return 0, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	if _, has := raw["username"]; has {
		return 0, fallback.New(ReasonUsername)
	}
	if v, has := raw["leaderboardId"]; has {
		if _, ok := v.(string); !ok {
			return 0, errInvalid
		}
	}
	v, has := raw["id"]
	if !has {
		return 0, fallback.New(ReasonNoID)
	}
	id, ok := number(v)
	if !ok {
		return 0, errInvalid
	}
	if id == SystemUserID {
		return SystemUserID, nil
	}
	if id != math.Trunc(id) || id < 1 || id > math.MaxInt32 {
		return 0, fallback.New(ReasonID)
	}
	return int(id), nil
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

// Serve answers getUserCreatorHandler for an id lookup by a viewer who is not a moderator (the route
// hands moderators back): getUserCreator's `{ ...entry, showcaseHat }`, then the handler's mask of
// the two moderator-only fields, or a fallback.
//
//   - SystemUserID: null, before anything is read;
//   - ReasonShowcaseWindow inside the showcase window (outside it, getShowcaseHatsForUsers answers `{}`
//     before reading anything, so `showcaseHat` is null);
//   - the entry: ReasonCacheMiss, ReasonCacheFailed, ReasonCacheDecode, ReasonCacheNotFound,
//     ReasonCacheDebounce, ReasonCacheID (see each);
//   - ReasonValue for a value superjson would write otherwise than this service.
//
// The answer is the entry's record in its own key order with `cachedAt` removed (the builder deletes
// it), `showcaseHat` assigned (appended), then `excludeFromLeaderboards` and `excludeFromEventPoints`
// assigned false: each in place when the record holds it, else appended, as JS assignment does.
// The entry's age is not read: with no stale-while-revalidate, Node serves an entry for as long as
// Redis keeps it.
func Serve(ctx context.Context, d *Deps, req Request) (any, error) {
	if req.ID == SystemUserID {
		return nil, nil
	}
	if req.ShowcaseMayBeLive {
		return nil, fallback.New(ReasonShowcaseWindow)
	}
	raw, err := d.Cache.Get(ctx, d.Prefix+Key(req.ID)).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New(ReasonCacheMiss)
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
