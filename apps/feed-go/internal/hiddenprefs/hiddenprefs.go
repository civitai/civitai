// Package hiddenprefs is the port of `hiddenPreferences.getHidden` (DESIGN.md §27): a viewer's hidden
// tags, images, models, 3D models and users, and the users blocked either way, answered from the two
// cache entries getAllHiddenForUsersCached reads (src/server/services/user-preferences.service.ts): the
// viewer's hidden-preferences hash (`packed:user:<id>:hidden-prefs`, the civitai account's, -1, for a
// signed-out viewer) and the moderated-tags list (`packed:system:moderated_tags`). It answers only when
// both hold everything the answer is built from; everything else is a named fallback, handed to the
// Node app, which reads the database for what is missing and writes it back. With Deps.FillMisses
// (FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS, default off) a missing field is instead read from its
// createUserCache callback's own query (fill.go), as Node reads it, and the answer is built from it;
// with Deps.WriteBack (FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK, default off) too, the filled fields
// are written back as Node's fill writes them, through a lease (writeback.go). Nothing else is written.
//
// testdata/golden/hidden-prefs (gen-hidden-prefs.mjs, the real service over the same bytes) holds the
// answers.
package hiddenprefs

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// KeyModeratedTags is REDIS_KEYS.SYSTEM.MODERATED_TAGS (packages/civitai-redis/src/client.ts), written
// by getModeratedTags (src/server/services/system-cache.ts).
const KeyModeratedTags = "packed:system:moderated_tags"

// SignedOutUserID is the user id getAllHiddenForUser reads for a viewer without one (its default, the
// civitai account).
const SignedOutUserID = -1

// The hash's fields: each createUserCache `key` (user-preferences.service.ts).
const (
	FieldHiddenTags     = "hidden-tags-4"
	FieldHiddenImages   = "hidden-images-3"
	FieldHiddenModels   = "hidden-models-3"
	FieldHiddenModel3Ds = "hidden-model3ds-1"
	FieldHiddenUsers    = "hidden-users-5"
	FieldBlockedUsers   = "blocked-users-2"
	FieldBlockedByUsers = "blocked-by-users-2"
	FieldImplicitImages = "hidden-images-implicit"
)

// Fields are every field the answer is built from.
var Fields = []string{
	FieldHiddenTags, FieldHiddenImages, FieldHiddenModels, FieldHiddenModel3Ds,
	FieldHiddenUsers, FieldBlockedUsers, FieldBlockedByUsers, FieldImplicitImages,
}

// Hand-back reasons of this package (the route's own are in internal/server/hiddenprefs.go).
const (
	// ReasonHashFailed: the HGETALL failed. Node reads every preference from the database.
	ReasonHashFailed = "hidden-prefs-hash-failed"
	// ReasonFieldMiss: a field the hash does not hold, or one that is empty, null or does not unpack
	// (Node's packed hGetAll skips it), and Deps.FillMisses cannot read it (off, or a block list with no
	// Primary). Node reads it from the database and writes it back.
	ReasonFieldMiss = "hidden-prefs-field-miss"
	// ReasonModeratedMiss: no moderated-tags entry (or one that does not unpack), or a failed read.
	// Node rebuilds the list (an in-process memo, else the database).
	ReasonModeratedMiss = "hidden-prefs-moderated-miss"
	// ReasonShape: a value the answer's builder reads otherwise than this port: a field or the
	// moderated list that is not an array (`.map` throws, or `??` passes a null to the database read),
	// or an entry of an object list that is not an object.
	ReasonShape = "hidden-prefs-shape"
	// ReasonValue: a value superjson writes otherwise than this service (jspack.Wire).
	ReasonValue = "hidden-prefs-value"
	// ReasonFillFailed: with Deps.FillMisses, a missing field's database read failed (or ran out of the
	// request budget). Node answers (it reads the database again).
	ReasonFillFailed = "hidden-prefs-fill-failed"
)

// Cache reads the cache cluster (Writer is the write-back's write side).
type Cache interface {
	HGetAll(ctx context.Context, key string) *redis.MapStringStringCmd
	Get(ctx context.Context, key string) *redis.StringCmd
}

// Querier is a database read (a *pgxpool.Pool).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	Cache Cache
	// Prefix is prepended to every key (config.CacheKeyPrefix: CACHE_KEY_NAMESPACE outside production).
	Prefix string
	// FillMisses is FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS (default off): a field the hash does not hold
	// (absent, empty, null or not unpacking) is read from its createUserCache callback's query (fill.go)
	// instead of the ReasonFieldMiss hand-back. Written back only with WriteBack.
	FillMisses bool
	// Replica is Node's dbRead: every fill but the two block lists'.
	Replica Querier
	// Primary is Node's dbWrite: the block lists' fills (BlockedUsers, BlockedByUsers). Nil (the primary
	// pool not opened): a block-list miss is still ReasonFieldMiss.
	Primary Querier
	// WriteBack is FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK (default off; only with FillMisses): write
	// each filled field back into the hash as Node's fill does, through a lease (writeback.go). Writer
	// nil: nothing is written.
	WriteBack bool
	Writer    Writer
	// WriteTimeout bounds each write-back round trip (0: DefaultWriteTimeout).
	WriteTimeout time.Duration
	// Expiry is the hash's EXPIRE NX in seconds (nil: NodeExpiry). Tests pin it.
	Expiry func() time.Duration
	// Now is the lease clock (nil: time.Now). Tests pin it.
	Now func() time.Time
	// Observe counts one field's fill outcome (FillOutcomes); ObserveFillLatency times one request's
	// database reads by outcome (FillFilled or FillFailed). Either may be nil.
	Observe            func(field, outcome string)
	ObserveFillLatency func(outcome string, took time.Duration)
}

// HashKey is the viewer's hidden-preferences hash (without the deployment prefix): getUserPrefsHashKey.
func HashKey(userID int) string {
	return "packed:user:" + strconv.Itoa(userID) + ":hidden-prefs"
}

// Serve answers getAllHiddenForUser({ userId, compact }) for userID (SignedOutUserID for a signed-out
// viewer) from the two entries, or returns a fallback. With compact, the answer is compactShape of
// the legacy one; without, the legacy answer, in its key order:
//
//	hiddenImages    [...images.map(id => ({ id, hidden: true })), ...implicitImages]
//	hiddenModels    models.map(id => ({ id, hidden: true }))
//	hiddenModel3Ds  model3ds.map(id => ({ id, hidden: true }))
//	hiddenUsers     users.map(u => ({ ...u, hidden: true }))
//	hiddenTags      [...hiddenTags.map(t => ({ ...t, hidden: true })), ...moderatedTags]
//	blockedUsers    blockedUsers.map(u => ({ ...u, hidden: true }))
//	blockedByUsers  blockedByUsers.map(u => ({ ...u, hidden: true }))
//
// `{ ...e, hidden: true }` keeps e's members in order and assigns `hidden` in place when e holds it,
// else appends it, as JS spread and assignment do.
func Serve(ctx context.Context, d *Deps, userID int, compact bool) (any, error) {
	lists, missing, err := d.readFields(ctx, userID, Fields)
	if err != nil {
		return nil, err
	}
	modRaw, err := d.Cache.Get(ctx, d.Prefix+KeyModeratedTags).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New(ReasonModeratedMiss)
	}
	if err != nil {
		return nil, fallback.Wrap(ReasonModeratedMiss, err)
	}
	modV, err := jspack.DecodeBigInt(modRaw)
	if err != nil || modV == nil {
		return nil, fallback.New(ReasonModeratedMiss)
	}
	moderated, isArr := modV.([]any)
	if !isArr {
		return nil, fallback.Newf(ReasonShape, "moderated tags are a %T", modV)
	}
	if len(missing) > 0 {
		if err := d.fill(ctx, userID, missing, lists, moderated); err != nil {
			return nil, err
		}
	}

	hiddenImages := append(idEntries(lists[FieldHiddenImages]), lists[FieldImplicitImages]...)
	hiddenUsers, err := withHidden(lists[FieldHiddenUsers])
	if err != nil {
		return nil, err
	}
	hiddenTags, err := withHidden(lists[FieldHiddenTags])
	if err != nil {
		return nil, err
	}
	blockedUsers, err := withHidden(lists[FieldBlockedUsers])
	if err != nil {
		return nil, err
	}
	blockedByUsers, err := withHidden(lists[FieldBlockedByUsers])
	if err != nil {
		return nil, err
	}
	hiddenTags = append(hiddenTags, moderated...)
	var out jspack.Obj
	if compact {
		out, err = compactShape(lists, hiddenTags, hiddenUsers, blockedUsers, blockedByUsers)
		if err != nil {
			return nil, err
		}
	} else {
		out = jspack.Obj{
			{K: "hiddenImages", V: hiddenImages},
			{K: "hiddenModels", V: idEntries(lists[FieldHiddenModels])},
			{K: "hiddenModel3Ds", V: idEntries(lists[FieldHiddenModel3Ds])},
			{K: "hiddenUsers", V: hiddenUsers},
			{K: "hiddenTags", V: hiddenTags},
			{K: "blockedUsers", V: blockedUsers},
			{K: "blockedByUsers", V: blockedByUsers},
		}
	}
	w, err := jspack.Wire(out)
	if err != nil {
		return nil, fallback.Newf(ReasonValue, "%s", err.Error())
	}
	return w.(superjson.Object), nil
}

// readFields reads userID's hash (one HGETALL) and each of fields from it: lists holds every field
// that unpacks to an array, missing every field this service fills instead (canFill). A field that is
// absent, empty, null or does not unpack (Node's packed hGet / hGetAll skips it, and its `??` / `!= null`
// takes null as a miss: either way it reads the database) is missing, or ReasonFieldMiss when canFill
// refuses it; a field that unpacks to anything but an array is ReasonShape.
func (d *Deps) readFields(ctx context.Context, userID int, fields []string) (map[string][]any, []string, error) {
	hash, err := d.Cache.HGetAll(ctx, d.Prefix+HashKey(userID)).Result()
	if err != nil {
		return nil, nil, fallback.Wrap(ReasonHashFailed, err)
	}
	lists := make(map[string][]any, len(fields))
	var missing []string
	for _, f := range fields {
		raw, ok := hash[f]
		var v any
		miss := ""
		if !ok || raw == "" {
			miss = f
		} else {
			var err error
			if v, err = jspack.DecodeBigInt([]byte(raw)); err != nil {
				miss = f + " does not unpack"
			} else if v == nil {
				miss = f + " is null"
			}
		}
		if miss != "" {
			if !d.canFill(f) {
				return nil, nil, fallback.Newf(ReasonFieldMiss, "%s", miss)
			}
			missing = append(missing, f)
			continue
		}
		arr, isArr := v.([]any)
		if !isArr {
			return nil, nil, fallback.Newf(ReasonShape, "%s is a %T", f, v)
		}
		lists[f] = arr
	}
	return lists, missing, nil
}

// idEntries is `ids.map(id => ({ id, hidden: true }))`, whatever each element is.
func idEntries(ids []any) []any {
	out := make([]any, len(ids))
	for i, id := range ids {
		out[i] = jspack.Obj{{K: "id", V: id}, {K: "hidden", V: true}}
	}
	return out
}

// withHidden is `list.map(e => ({ ...e, hidden: true }))` for a list of objects; any other element is
// ReasonShape (spreading a non-object answers something this port does not model).
func withHidden(list []any) ([]any, error) {
	out := make([]any, len(list))
	for i, e := range list {
		o, isObj := e.(jspack.Obj)
		if !isObj {
			return nil, fallback.Newf(ReasonShape, "a %T entry", e)
		}
		c := make(jspack.Obj, 0, len(o)+1)
		set := false
		for _, kv := range o {
			if kv.K == "hidden" {
				kv.V = true
				set = true
			}
			c = append(c, kv)
		}
		if !set {
			c = append(c, jspack.KV{K: "hidden", V: true})
		}
		out[i] = c
	}
	return out, nil
}

// CompactVersion is HIDDEN_PREFS_COMPACT_VERSION (src/shared/hidden-preferences/compact.ts): the `__v`
// the compact shape carries.
const CompactVersion = 2

// compactShape is toCompactHiddenPreferences (src/shared/hidden-preferences/compact.ts) over the
// legacy answer this package builds, written straight from the lists that answer is built from:
//
//	__v                   CompactVersion
//	hiddenTags            the legacy hiddenTags (the hidden tags with `hidden: true`, then the moderated tags)
//	hiddenUsers           the legacy hiddenUsers
//	hiddenModels          hiddenModels.map(x => x.id): the cached ids as they are
//	hiddenModel3Ds        likewise
//	hiddenImages          the explicit ids as they are, then the `id` of each implicit entry whose tagId
//	                      is null or absent (`img.tagId != null` files it as explicit), in order
//	hiddenImagesImplicit  the implicit entries whose tagId is not null or absent (0 included), as they are
//	blockedUsers          the legacy blockedUsers
//	blockedByUsers        the legacy blockedByUsers
//
// An explicit image the legacy shape wrote as `{ id, hidden: true }` never carries a tagId, so it is
// always explicit. An implicit entry that is not an object is ReasonShape (reading its tagId and id is
// not modelled); an absent `id` on a null-tagId entry is undefined, as JS reads it.
func compactShape(lists map[string][]any, hiddenTags, hiddenUsers, blockedUsers, blockedByUsers []any) (jspack.Obj, error) {
	explicit := append([]any(nil), lists[FieldHiddenImages]...)
	implicit := make([]any, 0, len(lists[FieldImplicitImages]))
	for _, e := range lists[FieldImplicitImages] {
		o, isObj := e.(jspack.Obj)
		if !isObj {
			return nil, fallback.Newf(ReasonShape, "a %T implicit entry", e)
		}
		if tag, has := o.Get("tagId"); has && !nullish(tag) {
			implicit = append(implicit, o)
			continue
		}
		id, has := o.Get("id")
		if !has {
			id = jspack.Undefined{}
		}
		explicit = append(explicit, id)
	}
	return jspack.Obj{
		{K: "__v", V: float64(CompactVersion)},
		{K: "hiddenTags", V: hiddenTags},
		{K: "hiddenUsers", V: hiddenUsers},
		{K: "hiddenModels", V: append([]any(nil), lists[FieldHiddenModels]...)},
		{K: "hiddenModel3Ds", V: append([]any(nil), lists[FieldHiddenModel3Ds]...)},
		{K: "hiddenImages", V: explicit},
		{K: "hiddenImagesImplicit", V: implicit},
		{K: "blockedUsers", V: blockedUsers},
		{K: "blockedByUsers", V: blockedByUsers},
	}, nil
}

// nullish is JS's `v == null`: null or undefined.
func nullish(v any) bool {
	switch v.(type) {
	case nil, jspack.Undefined:
		return true
	}
	return false
}
