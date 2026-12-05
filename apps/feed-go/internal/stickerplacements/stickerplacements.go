// Package stickerplacements answers `placement.getStickerPlacementsAndCounts`
// (getStickerPlacementsAndCounts, src/server/services/sticker-placement.service.ts) for a signed-in
// viewer: the sticker listing of a set of images already on screen (approved placements, plus the
// pending ones the viewer placed or owns) and the approved count per image, both without the
// placements a moderator's flag keeps off their image. It reads the replica with Node's own listing
// statement (listStickerPlacementRows) and, for the kept-off check, the cosmetic cache Node reads
// (cosmeticCache, a createCachedObject) and the replica for the cosmetics that cache does not answer
// and for the flagged stickers' image ratings. It writes nothing. DESIGN.md §30.
package stickerplacements

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is getStickerPlacementsSchema's `.max(100)` on imageIds.
const MaxIDs = 100

// The listing's bound constants: SURFACE and TARGET_TYPE of sticker-placement.service.ts.
const (
	Surface    = "sticker"
	TargetType = "image"
)

// Hand-back reasons of this package (the route's own are in internal/server/stickerplacements.go).
const (
	// ReasonID: an image id past int4. The schema takes any positive integer; Node binds it in the
	// listing statement against an int4 column, which Postgres refuses (a 500 this port does not
	// model).
	ReasonID = "sticker-placements-id"
	// ReasonCosmeticID: a listed row's `data.cosmeticId` that is not a positive int4. Node spells a
	// cache key from it and, on a miss, binds it in a Prisma lookup that refuses a fraction (a 500);
	// this port reads cosmetics by positive int4 id only.
	ReasonCosmeticID = "sticker-placements-cosmetic-id"
	// ReasonCosmeticCacheID: a cosmetic cache entry whose `id` is not the id it is filed under. Node
	// keys the entries it read by their `id` (createCachedObject's fetch), so such an entry stands for
	// another cosmetic, or for none.
	ReasonCosmeticCacheID = "sticker-placements-cosmetic-cache-id"
	// ReasonCosmeticFlags: a cosmetic's `flags` that is present, not null and not an int32 number. Node
	// reads it with JS bitwise operators (ToInt32), which this port does not model.
	ReasonCosmeticFlags = "sticker-placements-cosmetic-flags"
	// ReasonValue: an answer value superjson writes otherwise than the writer here (a -0, a non-finite
	// number or a lone surrogate in a placement's `data`, a `__proto__` member).
	ReasonValue = "sticker-placements-value"
)

// The sticker placement bounds of src/shared/utils/sticker-placement.ts.
const (
	minScale       = 0.05 // STICKER_PLACEMENT_MIN_SCALE
	maxScale       = 0.4  // STICKER_PLACEMENT_MAX_SCALE
	maxRotation    = 180  // STICKER_PLACEMENT_MAX_ROTATION
	minOpacity     = 0.3  // STICKER_PLACEMENT_MIN_OPACITY
	maxOpacity     = 1    // STICKER_PLACEMENT_MAX_OPACITY
	defaultOpacity = 1    // STICKER_PLACEMENT_DEFAULT_OPACITY
)

// The cosmetic flags of src/shared/constants/cosmetic-flags.constants.ts.
const (
	flagSfwOnly  = 1 << 0 // CosmeticFlag.SfwPlacementsOnly
	flagNsfwOnly = 1 << 1 // CosmeticFlag.NsfwPlacementsOnly
	ratingMask   = flagSfwOnly | flagNsfwOnly
)

// Querier runs one statement on the replica (the pool Node's dbRead and kyselyRead read).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	// Cache reads the cosmetic cache entries (hydrate.KeyCosmetics); never written here.
	Cache *hydrate.PackedReader
	// Replica answers the listing statement and the two lookups.
	Replica Querier
}

var errInvalid = fallback.New("input-invalid")

// inputKeys is getStickerPlacementsSchema's one key; `authed` is the key the web client adds to a
// signed-in browser's input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"imageIds": true, "authed": true}

// ParseInput reads the input getStickerPlacementsSchema accepts (raw is trpc.ParseInput's, numbers as
// json.Number) and returns `imageIds` as sent. Handed back:
//
//   - `input-unknown-key`: a key other than `imageIds` and `authed` (zod strips it; the client never
//     sends one);
//   - `input-invalid`: `imageIds` absent, not an array, empty or longer than MaxIDs, or an element
//     that is not a positive integer (the schema's 400);
//   - ReasonID: an id past int4.
func ParseInput(raw map[string]any) ([]int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return nil, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["imageIds"].([]any)
	if !ok || len(list) == 0 || len(list) > MaxIDs {
		return nil, errInvalid
	}
	ids := make([]int, len(list))
	past := false
	for i, v := range list {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f <= 0 {
			return nil, errInvalid
		}
		if f > math.MaxInt32 {
			past = true
			continue
		}
		ids[i] = int(f)
	}
	if past {
		return nil, fallback.New(ReasonID)
	}
	return ids, nil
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

// ListingSQL is listStickerPlacementRows' statement as Kysely compiles it for imageIds and a signed-in
// viewer: one `$n` per value in order of appearance. Its text is Node's, byte for byte (the golden
// test holds it).
func ListingSQL(imageIDs []int, viewerID int) (string, []any) {
	args := make([]any, 0, len(imageIDs)+7)
	args = append(args, Surface, TargetType)
	marks := make([]string, len(imageIDs))
	for i, id := range imageIDs {
		args = append(args, id)
		marks[i] = "$" + strconv.Itoa(len(args))
	}
	n := len(args)
	args = append(args, "approved", "pending", viewerID, "pending", viewerID)
	p := func(i int) string { return "$" + strconv.Itoa(n+i) }
	sql := `select "id", "targetId", "placerId", "ownerId", "status", "amount", "free", "data", "createdAt" from "Placement"` +
		` where "surface" = $1 and "targetType" = $2 and "targetId" in (` + strings.Join(marks, ", ") + `)` +
		` and ("status" = ` + p(1) + ` or ("status" = ` + p(2) + ` and "placerId" = ` + p(3) + `)` +
		` or ("status" = ` + p(4) + ` and "ownerId" = ` + p(5) + `)) order by "createdAt" asc`
	return sql, args
}

// CosmeticsSQL reads the flags of the cosmetics the cache does not answer (cosmeticCache's lookupFn
// is a Prisma findMany of the whole record; the kept-off check reads its `flags` alone).
const CosmeticsSQL = `SELECT id, flags FROM "Cosmetic" WHERE id = ANY($1::int[])`

// ImagesSQL reads the ratings of the images under a flagged sticker (keptOffPlacementIds' image
// findMany, `select: { id, nsfwLevel }`).
const ImagesSQL = `SELECT id, "nsfwLevel" FROM "Image" WHERE id = ANY($1::int[])`

// row is one listing row as the statement returns it.
type row struct {
	id, targetID, placerID, ownerID int
	status                          string
	amount                          int
	free                            bool
	data                            []byte
	createdAt                       time.Time
	// parsed is parseStickerPlacementData of data (nil: it does not parse).
	parsed jspack.Obj
}

// Serve answers getStickerPlacementsAndCounts({ imageIds, viewerId, isModerator: false }):
// `{ placements, counts }`. A failed statement is an error; the hand-backs are ReasonCosmeticID,
// ReasonCosmeticCacheID, ReasonCosmeticFlags and ReasonValue (see each).
func Serve(ctx context.Context, d *Deps, imageIDs []int, viewerID int) (superjson.Object, error) {
	rows, err := listing(ctx, d.Replica, imageIDs, viewerID)
	if err != nil {
		return nil, err
	}
	keptOff, err := keptOffIDs(ctx, d, rows)
	if err != nil {
		return nil, err
	}
	return answer(rows, keptOff, viewerID)
}

// listing runs ListingSQL and parses each row's data.
func listing(ctx context.Context, q Querier, imageIDs []int, viewerID int) ([]row, error) {
	sql, args := ListingSQL(imageIDs, viewerID)
	rs, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var out []row
	for rs.Next() {
		var r row
		if err := rs.Scan(&r.id, &r.targetID, &r.placerID, &r.ownerID, &r.status, &r.amount, &r.free, &r.data, &r.createdAt); err != nil {
			return nil, err
		}
		v, err := jspack.FromJSON(string(r.data))
		if err != nil {
			return nil, err
		}
		r.parsed = ParseData(v)
		out = append(out, r)
	}
	return out, rs.Err()
}

// ParseData is parseStickerPlacementData: nil unless value is an object with a number `cosmeticId`
// and finite numbers `x`, `y`, `scale` and `rotation` (isStickerPlacementData); else the object with
// its members as they are (a note and its hidden flag carried through untouched), then `cosmeticId`
// and the geometry normalizeStickerPlacement writes: x and y clamped into [0, 1], scale into the
// scale bounds, rotation into ±180, `flip` true only for `true`, opacity (1 unless a finite number)
// clamped into the opacity bounds. A member keeps its position; one the row lacks is appended in
// that order.
func ParseData(value any) jspack.Obj {
	obj, ok := value.(jspack.Obj)
	if !ok {
		return nil
	}
	if _, ok := member(obj, "cosmeticId").(float64); !ok {
		return nil
	}
	geom := map[string]float64{}
	for _, k := range []string{"x", "y", "scale", "rotation"} {
		f, ok := member(obj, k).(float64)
		if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
			return nil
		}
		geom[k] = f
	}
	opacity := float64(defaultOpacity)
	if f, ok := member(obj, "opacity").(float64); ok && !math.IsNaN(f) && !math.IsInf(f, 0) {
		opacity = f
	}
	flip, _ := member(obj, "flip").(bool)
	out := slices.Clone(obj)
	out = set(out, "cosmeticId", member(obj, "cosmeticId"))
	out = set(out, "x", clamp(geom["x"], 0, 1))
	out = set(out, "y", clamp(geom["y"], 0, 1))
	out = set(out, "scale", clamp(geom["scale"], minScale, maxScale))
	out = set(out, "rotation", clamp(geom["rotation"], -maxRotation, maxRotation))
	out = set(out, "flip", flip)
	return set(out, "opacity", clamp(opacity, minOpacity, maxOpacity))
}

// member is obj[k] (nil when absent).
func member(obj jspack.Obj, k string) any {
	v, _ := obj.Get(k)
	return v
}

// set is `obj[k] = v`: a member keeps its position, a new one is appended.
func set(obj jspack.Obj, k string, v any) jspack.Obj {
	for i := range obj {
		if obj[i].K == k {
			obj[i].V = v
			return obj
		}
	}
	return append(obj, jspack.KV{K: k, V: v})
}

// clamp is `Math.min(Math.max(v, lo), hi)` (Go's Min and Max order signed zeros as JS's do).
func clamp(v, lo, hi float64) float64 { return math.Min(math.Max(v, lo), hi) }

// cosmeticID is a parsed row's cosmeticId as an id this port reads (ok false: not a positive int4).
func cosmeticID(r row) (int, bool) {
	f, _ := member(r.parsed, "cosmeticId").(float64)
	if f != math.Trunc(f) || f < 1 || f > math.MaxInt32 {
		return 0, false
	}
	return int(f), true
}

// keptOffIDs is keptOffPlacementIds over the parsed rows: the cosmetics behind them (each once, in
// row order) are read from the cache; every miss (no key, a debounce marker, an unreadable value, a
// failed read, a stale entry) is looked up (CosmeticsSQL), a notFound marker is a cosmetic without a row (flags 0);
// a row whose cosmetic carries a placement rating is checked against its image's rating (ImagesSQL;
// an image the replica does not have is unrated) with IsKeptOffImage.
func keptOffIDs(ctx context.Context, d *Deps, rows []row) (map[int]bool, error) {
	var ids []int
	seen := map[int]bool{}
	for _, r := range rows {
		if r.parsed == nil {
			continue
		}
		id, ok := cosmeticID(r)
		if !ok {
			return nil, fallback.Newf(ReasonCosmeticID, "%v", member(r.parsed, "cosmeticId"))
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	keptOff := map[int]bool{}
	if len(ids) == 0 {
		return keptOff, nil
	}
	flags, err := cosmeticFlags(ctx, d, ids)
	if err != nil {
		return nil, err
	}
	var flagged []row
	var images []int
	seenImage := map[int]bool{}
	for _, r := range rows {
		if r.parsed == nil {
			continue
		}
		id, _ := cosmeticID(r)
		if flags[id]&ratingMask == 0 {
			continue
		}
		flagged = append(flagged, r)
		if !seenImage[r.targetID] {
			seenImage[r.targetID] = true
			images = append(images, r.targetID)
		}
	}
	if len(flagged) == 0 {
		return keptOff, nil
	}
	levels, err := imageLevels(ctx, d.Replica, images)
	if err != nil {
		return nil, err
	}
	for _, r := range flagged {
		id, _ := cosmeticID(r)
		if IsKeptOffImage(flags[id], levels[r.targetID]) {
			keptOff[r.id] = true
		}
	}
	return keptOff, nil
}

// CosmeticTTL is cosmeticCache's ttl (CacheTTL.day, src/server/redis/caches.ts): an entry whose
// `cachedAt` is older is stale.
const CosmeticTTL = 24 * time.Hour

// cosmeticFlags is `cosmeticCache.fetch(ids, { bypassLocal: true })[id]?.flags ?? 0` per id.
//
// A stale entry (older than CosmeticTTL) is a miss here: Node re-reads one from the replica when it
// takes the refresh lock, and a moderator's rating whose refresh failed is left by invalidate() as the
// old record with a backdated `cachedAt`, so its flags may be the ones the rating replaced. Like every
// other miss it is looked up and not written back.
func cosmeticFlags(ctx context.Context, d *Deps, ids []int) (map[int]int, error) {
	out := make(map[int]int, len(ids))
	b := hydrate.NewBatch()
	rd := d.Cache.Queue(b, hydrate.KeyCosmetics, ids, CosmeticTTL)
	b.Exec(ctx)
	got := rd.Entries()
	var miss []int
	for _, id := range ids {
		e, ok := got[id]
		if !ok {
			miss = append(miss, id)
			continue
		}
		rec := e.Ordered()
		if v, _ := rec.Get("id"); !sameNumber(v, id) {
			return nil, fallback.Newf(ReasonCosmeticCacheID, "%v under %d", v, id)
		}
		if e.NotFound {
			continue
		}
		if e.Stale {
			miss = append(miss, id)
			continue
		}
		v, _ := rec.Get("flags")
		f, err := flagsOf(v)
		if err != nil {
			return nil, err
		}
		out[id] = f
	}
	if len(miss) == 0 {
		return out, nil
	}
	rs, err := d.Replica.Query(ctx, CosmeticsSQL, miss)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	for rs.Next() {
		var id, f int
		if err := rs.Scan(&id, &f); err != nil {
			return nil, err
		}
		out[id] = f
	}
	return out, rs.Err()
}

// flagsOf is a cached record's `flags ?? 0`: absent, null or undefined is 0; an int32 number is itself;
// anything else is ReasonCosmeticFlags.
func flagsOf(v any) (int, error) {
	switch v.(type) {
	case nil, superjson.Undefined, jspack.Undefined:
		return 0, nil
	}
	f, ok := num(v)
	if !ok || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
		return 0, fallback.Newf(ReasonCosmeticFlags, "%v", v)
	}
	return int(f), nil
}

// sameNumber reports whether a decoded `id` is the number id.
func sameNumber(v any, id int) bool {
	f, ok := num(v)
	return ok && f == float64(id)
}

// num is a decoded msgpack number as the float64 JS holds.
func num(v any) (float64, bool) {
	switch t := v.(type) {
	case int64:
		return float64(t), true
	case uint64:
		return float64(t), true
	case int:
		return float64(t), true
	case float64:
		return t, true
	}
	return 0, false
}

// imageLevels is the image read of keptOffPlacementIds: nsfwLevel by image id, an absent image absent.
func imageLevels(ctx context.Context, q Querier, ids []int) (map[int]int, error) {
	rs, err := q.Query(ctx, ImagesSQL, ids)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	out := make(map[int]int, len(ids))
	for rs.Next() {
		var id, level int
		if err := rs.Scan(&id, &level); err != nil {
			return nil, err
		}
		out[id] = level
	}
	return out, rs.Err()
}

// IsKeptOffImage is isStickerKeptOffImage: a sticker with a placement rating is kept off an unrated
// image (0) either way, an SFW-only one off an image that is not safe, an NSFW-only one off a safe
// one (getIsSafeBrowsingLevel: rated and no NSFW level bit).
func IsKeptOffImage(flags, level int) bool {
	if flags&ratingMask == 0 {
		return false
	}
	if level == 0 {
		return true
	}
	safe := level&browsing.NSFWLevels == 0
	if flags|flagSfwOnly == flags && !safe {
		return true
	}
	return flags|flagNsfwOnly == flags && safe
}

// answer is the combined procedure's value: toStickerPlacementViews over the parsed rows not kept off
// (row order), and countApprovedPlacements over every approved row not kept off (a row whose data does
// not parse still counted), image ids ascending.
func answer(rows []row, keptOff map[int]bool, viewerID int) (superjson.Object, error) {
	placements := make([]any, 0, len(rows))
	counts := map[int]int{}
	for _, r := range rows {
		if r.status == "approved" && !keptOff[r.id] {
			counts[r.targetID]++
		}
		if r.parsed == nil || keptOff[r.id] {
			continue
		}
		isParty := viewerID == r.ownerID || viewerID == r.placerID
		data := set(set(slices.Clone(r.parsed), "comment", jspack.Undefined{}), "commentHidden", jspack.Undefined{})
		placements = append(placements, jspack.O(
			"id", float64(r.id),
			"imageId", float64(r.targetID),
			"placerId", float64(r.placerID),
			"ownerId", float64(r.ownerID),
			"status", r.status,
			"amount", float64(r.amount),
			"free", r.free,
			"placedAt", r.createdAt.UTC(),
			"data", data,
			"isPending", r.status == "pending",
			"hasComment", hasComment(r.parsed, isParty),
		))
	}
	images := make([]int, 0, len(counts))
	for id := range counts {
		images = append(images, id)
	}
	slices.Sort(images)
	c := make(jspack.Obj, 0, len(images))
	for _, id := range images {
		c = append(c, jspack.KV{K: strconv.Itoa(id), V: float64(counts[id])})
	}
	w, err := jspack.Wire(jspack.O("placements", placements, "counts", c))
	if err != nil {
		return nil, fallback.Newf(ReasonValue, "%s", err.Error())
	}
	return w.(superjson.Object), nil
}

// hasComment is `!!visibleStickerComment(data, isParty)`: a non-empty string note, unless the owner
// hid it (`commentHidden === true`) and the viewer is neither the owner nor the placer.
func hasComment(data jspack.Obj, isParty bool) bool {
	s, ok := member(data, "comment").(string)
	if !ok || s == "" {
		return false
	}
	hidden, _ := member(data, "commentHidden").(bool)
	return !hidden || isParty
}
