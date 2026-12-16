// Package homeblock is the port of `homeBlock.getHomeBlock`'s shared-cache hit (DESIGN.md §21): the
// HomeBlock row read from the replica, and the block's content read from the shared Redis entry
// getHomeBlockCached fills (src/server/services/home-block-cache.service.ts). It answers only a block
// whose content is the same for every viewer and whose entry is present; everything else is a named
// fallback, handed to the Node app. It never writes the entry: Deps.Cache can only GET.
package homeblock

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// Querier reads the replica.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Getter reads the cache cluster. Only GET: this package never writes the shared entry.
type Getter interface {
	Get(ctx context.Context, key string) *redis.StringCmd
}

// Deps are what Serve reads.
type Deps struct {
	// Replica answers the HomeBlock row read (readHomeBlockViaKysely's statement).
	Replica Querier
	// Cache is the cache cluster holding the shared `packed:home-blocks:*` entries.
	Cache Getter
	// Prefix is prepended to every key (config.CacheKeyPrefix: CACHE_KEY_NAMESPACE outside production).
	Prefix string
	// Now is the clock the system-metadata entry's freshness is read against (nil: clock.Now).
	Now func() time.Time
	// ServeUserCollections is FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS (default off): a user's own
	// Collection block whose collection getCollectionBlockAudience finds `shared` without the viewer
	// (Public, or Unlisted and owned by the block's owner) is answered from the shared entry, the
	// collection read from the replica. Off, every user's own Collection block is the
	// `home-block-collection-audience` hand-back, as before.
	ServeUserCollections bool
	// ServeCosmeticShop is FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP (default off): a CosmeticShop block is
	// answered from its section's shared entry (keyed by metadata.cosmeticShopSection.id), unless the
	// entry holds a section and the block's metadata asks for `random` (getHomeBlockById's per-request
	// rotation, not ported: `home-block-cosmetic-shop-rotation`). Off, every CosmeticShop block is the
	// `home-block-cosmetic-shop` hand-back, as before.
	ServeCosmeticShop bool
}

// Request is one parsed call.
type Request struct {
	// ID is the input's `id`.
	ID int
	// Domain is the board color the request's host resolves to (Domain): "green", "blue", "red", or ""
	// for none (the key's `unscoped` segment).
	Domain string
}

// domainColors is DomainColor (the Prisma enum the input's `domain` is a z.enum of).
var domainColors = map[string]bool{"red": true, "green": true, "blue": true, "all": true}

// inputKeys are getHomeBlockByIdInputSchema's keys; transportKeys the one the web client adds to a
// signed-in browser's input (`authed`, authedCacheBypassLink): zod strips it, whatever its value, and
// nothing else in the procedure's chain reads it, so Node's answer is the same without it (pinned by
// the `-authed` goldens, which gen-home-block*.mjs checks are Node's same bytes).
var (
	inputKeys     = map[string]bool{"id": true, "domain": true}
	transportKeys = map[string]bool{"authed": true}
)

// ParseInput reads the input getHomeBlockByIdInputSchema accepts (`getByIdSchema.partial()` extended
// with `domain: z.enum(DomainColor).optional()`; raw is trpc.ParseInput's, numbers as json.Number) and
// returns its `id`. The input's own `domain` is checked, never read: applyRequestBoardDomainColor
// overwrites it from the host (Domain). `authed` (transportKeys) is ignored, as zod strips it.
//
//   - a key outside the schema other than `authed` is `input-unknown-key`: zod strips it, so Node would
//     ignore it; handed back rather than modelled, as the web client never sends one;
//   - an `id` that is not a number, or a `domain` outside the enum (null included), is
//     `input-invalid`: the schema's 400;
//   - no `id` is `home-block-no-id`: the schema accepts it and getHomeBlockById takes its Prisma path,
//     which rejects it;
//   - an `id` that is not a positive int4 is `home-block-id`: zero or a negative one names no row, and a
//     fraction or a value past int4 fails the replica statement, after which Node asks the primary.
func ParseInput(raw map[string]any) (int, error) {
	for k := range raw {
		if !inputKeys[k] && !transportKeys[k] {
			return 0, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	if d, ok := raw["domain"]; ok {
		if s, isStr := d.(string); !isStr || !domainColors[s] {
			return 0, fallback.New("input-invalid")
		}
	}
	v, ok := raw["id"]
	if !ok {
		return 0, fallback.New("home-block-no-id")
	}
	var f float64
	switch t := v.(type) {
	case json.Number:
		n, err := strconv.ParseFloat(string(t), 64)
		if err != nil {
			return 0, fallback.New("input-invalid")
		}
		f = n
	case float64:
		f = t
	default:
		return 0, fallback.New("input-invalid")
	}
	if f != math.Trunc(f) || f < 1 || f > math.MaxInt32 {
		return 0, fallback.New("home-block-id")
	}
	return int(f), nil
}

// Domain is applyRequestBoardDomainColor's input.domain for a request to host
// (getRequestBoardDomainColor, src/server/utils/server-domain.ts): browsing.HostColors.BoardColorOf.
// A host carrying a port is handed back (`home-block-host-port`): Node compares the whole Host header,
// port included, with the configured hosts, and resolves an unmatched `localhost:<port>` to the first
// color whose primary is on localhost, where BoardColorOf strips the port first, so the two could
// answer different colors (and read different entries).
func Domain(host string, hosts browsing.HostColors, primaries map[string]string) (string, error) {
	if strings.Contains(host, ":") {
		return "", fallback.New("home-block-host-port")
	}
	return hosts.BoardColorOf(host, primaries), nil
}

// keyBase is REDIS_KEYS.HOMEBLOCKS.BASE (packages/civitai-redis/src/client.ts).
const keyBase = "packed:home-blocks"

// featuredModelsKey is FEATURED_MODELS_HOME_BLOCK_KEY (home-block-cache.service.ts).
const featuredModelsKey = "pg"

// CacheKey is homeBlockCacheKey: the shared entry's key for a block type, its identifier and the
// request's domain ("" is the `unscoped` segment, domainSegment).
func CacheKey(typ, identifier, domain string) string {
	if domain == "" {
		domain = "unscoped"
	}
	return keyBase + ":" + typ + ":" + identifier + ":" + domain
}

// sqlRow is readHomeBlockViaKysely's statement (getHomeBlockRow, packages/civitai-db-queries/src/
// hot-reads-5.db.ts), on the replica: the jsonb as text (the pg driver hands JSON.parse of it to Node,
// FromJSON here) and the enum as text.
const sqlRow = `SELECT "id", "metadata"::text, "type"::text, "userId", "sourceId" FROM "HomeBlock" WHERE "id" = $1`

// homeBlockRow is one HomeBlock row.
type homeBlockRow struct {
	id, userID int
	metadata   *string
	typ        string
	sourceID   *int
}

// readRow reads the row of id; found is false for no row.
func readRow(ctx context.Context, db Querier, id int) (homeBlockRow, bool, error) {
	rows, err := db.Query(ctx, sqlRow, id)
	if err != nil {
		return homeBlockRow{}, false, err
	}
	defer rows.Close()
	var r homeBlockRow
	found := false
	if rows.Next() {
		if err := rows.Scan(&r.id, &r.metadata, &r.typ, &r.userID, &r.sourceID); err != nil {
			return homeBlockRow{}, false, err
		}
		found = true
	}
	return r, found, rows.Err()
}

// Serve answers the call as getHomeBlockById does on the shared entry's hit, as the superjson value
// the procedure returns: `{ ...cachedHomeBlock, ...homeBlock, metadata }` (getHomeBlockCached), the
// cached block with the row's own members laid over it in place and the RESOLVED metadata (a clone's
// source's, resolveHomeBlockSource). It answers only when every viewer would get the same answer and
// every entry it reads is there; every other case is a fallback, each under its own reason, in
// getHomeBlockById's order:
//
//   - `home-block-row-miss` (no row on the replica: Node then asks the primary), `home-block-row-failed`;
//   - a clone's metadata (resolveSource): `home-block-source-miss`, `home-block-source-stale`,
//     `home-block-source-failed`, `home-block-source-decode`;
//   - `home-block-metadata`: a metadata that is not an object (Node reads a row's null as `{}`);
//   - `home-block-event`: an Event block (its access is the event's own, getEventAccess, not ported);
//   - `home-block-gated`: a `featureFlag` member (any value: isHomeBlockGated tests `!== undefined`):
//     canViewHomeBlock decides it per viewer through Flipt and the controller keeps the answer off the
//     edge, so it is handed back for every viewer, signed in or not;
//   - `home-block-announcement` (the controller keeps it off the edge), `home-block-cosmetic-shop` (with
//     ServeCosmeticShop off), `home-block-type` (Social has no identifier, and any other type is unknown
//     here);
//   - a user's own Collection block (getCollectionBlockAudience, blockUserId the row's owner; a system
//     block or a clone of one, blockUserId -1, is `shared` without a read): with ServeUserCollections
//     on, the collection's `read` and owner are read from the replica, and `shared` (Public, or
//     Unlisted owned by the block's owner) is answered from the shared entry; handed back:
//     `home-block-collection-audience` (the switch off), `home-block-collection-miss` (no row on the
//     replica: Node asks the primary), `home-block-collection-failed`, `home-block-collection-viewer`
//     (the audience depends on the viewer: Node reads their permissions, then builds the block for them
//     alone or answers NOT_FOUND);
//   - `home-block-identifier`: no identifier, or one this service does not spell as Node's String() does;
//   - `home-block-cache-failed` (Node reads a failed read as a miss and builds the block),
//     `home-block-cache-miss` (Node builds and writes the entry: never done here),
//     `home-block-cache-decode` (not msgpack, or not an object: Node evicts it, or spreads a scalar);
//   - `home-block-cosmetic-shop-rotation`: a CosmeticShop entry holding a section (truthy
//     `cosmeticShopSection`) for a block whose metadata section has a truthy `random`: getHomeBlockById
//     rotates the section's items per request (rotateShopSectionItems), which is not ported. An entry
//     with no section (an empty one) is answered as it is, `random` or not, as Node returns it unrotated;
//   - `home-block-value`: a value in the answer superjson would write otherwise than this service
//     (see wireValue).
//
// Only a CosmeticShop entry is checked for the rotation: the entry's key carries the type, so no other
// type's entry holds a section.
func Serve(ctx context.Context, d *Deps, req Request) (any, error) {
	r, found, err := readRow(ctx, d.Replica, req.ID)
	if err != nil {
		return nil, fallback.Wrap("home-block-row-failed", err)
	}
	if !found {
		return nil, fallback.New("home-block-row-miss")
	}
	var metadata jspack.Obj
	fromSystem := false
	if r.sourceID != nil {
		if metadata, err = d.resolveSource(ctx, *r.sourceID); err != nil {
			return nil, err
		}
		fromSystem = true
	} else if metadata, err = rowMetadata(r.metadata); err != nil {
		return nil, err
	}
	if r.typ == "Event" {
		return nil, fallback.New("home-block-event")
	}
	if _, flagged := metadata.Get("featureFlag"); flagged {
		return nil, fallback.New("home-block-gated")
	}
	shared := fromSystem || r.userID == -1
	if r.typ == "Collection" && !shared {
		if err := d.collectionShared(ctx, r, metadata); err != nil {
			return nil, err
		}
		shared = true
	}
	identifier, err := blockIdentifier(r, metadata, shared, d.ServeCosmeticShop)
	if err != nil {
		return nil, err
	}
	key := d.Prefix + CacheKey(r.typ, identifier, req.Domain)
	raw, err := d.Cache.Get(ctx, key).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New("home-block-cache-miss")
	}
	if err != nil {
		return nil, fallback.Wrap("home-block-cache-failed", err)
	}
	decoded, err := jspack.DecodeBigInt(raw)
	if err != nil {
		return nil, fallback.Wrap("home-block-cache-decode", err)
	}
	cached, isObj := decoded.(jspack.Obj)
	if !isObj {
		return nil, fallback.Newf("home-block-cache-decode", "a %T entry", decoded)
	}
	if r.typ == "CosmeticShop" && rotates(cached, metadata) {
		return nil, fallback.New("home-block-cosmetic-shop-rotation")
	}
	var sourceID any
	if r.sourceID != nil {
		sourceID = float64(*r.sourceID)
	}
	return wireValue(spread(cached, jspack.O(
		"id", float64(r.id),
		"metadata", metadata,
		"type", r.typ,
		"userId", float64(r.userID),
		"sourceId", sourceID,
	)))
}

// sqlCollection is getCollectionBlockAudience's read (`dbRead.collection.findUnique`, select read and
// userId), on the replica.
const sqlCollection = `SELECT "read"::text, "userId" FROM "Collection" WHERE "id" = $1`

// collectionShared is getCollectionBlockAudience for a user's own Collection block, or the hand-back
// (see Serve): nil when the audience is `shared` whoever the viewer is.
func (d *Deps) collectionShared(ctx context.Context, r homeBlockRow, metadata jspack.Obj) error {
	if !d.ServeUserCollections {
		return fallback.New("home-block-collection-audience")
	}
	id, err := collectionID(metadata)
	if err != nil {
		return err
	}
	if id > math.MaxInt32 {
		return fallback.New("home-block-identifier")
	}
	rows, err := d.Replica.Query(ctx, sqlCollection, int(id))
	if err != nil {
		return fallback.Wrap("home-block-collection-failed", err)
	}
	defer rows.Close()
	var read string
	var owner int
	found := false
	if rows.Next() {
		if err := rows.Scan(&read, &owner); err != nil {
			return fallback.Wrap("home-block-collection-failed", err)
		}
		found = true
	}
	if err := rows.Err(); err != nil {
		return fallback.Wrap("home-block-collection-failed", err)
	}
	if !found {
		return fallback.New("home-block-collection-miss")
	}
	if read == "Public" || (read == "Unlisted" && owner == r.userID) {
		return nil
	}
	return fallback.New("home-block-collection-viewer")
}

// collectionID is metadata.collection?.id when it is a positive integer within float64's exact range
// (the audience's and the identifier's `!id`, spelled as String() spells it), else the
// `home-block-identifier` hand-back.
func collectionID(metadata jspack.Obj) (int64, error) { return memberID(metadata, "collection") }

// shopSectionID is metadata.cosmeticShopSection?.id under collectionID's rule: getHomeBlockIdentifier's
// CosmeticShop identifier.
func shopSectionID(metadata jspack.Obj) (int64, error) {
	return memberID(metadata, "cosmeticShopSection")
}

// memberID is metadata[member]?.id when it is a positive integer within float64's exact range, else the
// `home-block-identifier` hand-back.
func memberID(metadata jspack.Obj, member string) (int64, error) {
	parent, _ := metadata.Get(member)
	o, _ := parent.(jspack.Obj)
	id, _ := o.Get("id")
	n, isNum := id.(float64)
	if !isNum || n != math.Trunc(n) || n < 1 || n > 1<<53 {
		return 0, fallback.New("home-block-identifier")
	}
	return int64(n), nil
}

// keySystemMetadata is REDIS_KEYS.CACHES.HOME_BLOCKS_SYSTEM: getSystemBlockMetadata's fetchThroughCache
// entry, `{ data, cachedAt }`, data every system block's metadata by id (written uncompressed).
const keySystemMetadata = "packed:caches:home-blocks-system"

// systemMetadataTTL is getSystemBlockMetadata's fetchThroughCache ttl (CacheTTL.sm).
const systemMetadataTTL = 180 * time.Second

func (d *Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return clock.Now()
}

// resolveSource is resolveHomeBlockSource for a clone of sourceID, read only: the source's metadata
// from getSystemBlockMetadata's entry as fetchThroughCache answers a fresh hit (one GET, never a write,
// never the database). Every other case is handed back:
//
//   - `home-block-source-failed`: the read failed (Node then reads the database);
//   - `home-block-source-decode`: not msgpack, not an object, `data` absent or undefined, `cachedAt`
//     not a number (fetchThroughCache refetches each), or a `data` that is not an object (Node's lookup
//     on null throws);
//   - `home-block-source-stale`: `now - ttl*1000 > cachedAt`: fetchThroughCache refreshes it from the
//     database (or, losing the lock, serves it), so the answer depends on a refresh this service does not
//     make;
//   - `home-block-source-miss`: no entry, or no truthy metadata for the source in it (Node then reads the
//     source row, `userId: -1`, from the replica);
//   - `home-block-metadata`: a source metadata that is not an object.
func (d *Deps) resolveSource(ctx context.Context, sourceID int) (jspack.Obj, error) {
	raw, err := d.Cache.Get(ctx, d.Prefix+keySystemMetadata).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New("home-block-source-miss")
	}
	if err != nil {
		return nil, fallback.Wrap("home-block-source-failed", err)
	}
	decoded, err := jspack.DecodeBigInt(raw)
	if err != nil {
		return nil, fallback.Wrap("home-block-source-decode", err)
	}
	ent, isObj := decoded.(jspack.Obj)
	if !isObj {
		return nil, fallback.Newf("home-block-source-decode", "a %T entry", decoded)
	}
	data, _ := ent.Get("data")
	stamp, _ := ent.Get("cachedAt")
	byID, isObj := data.(jspack.Obj)
	cachedAt, isNum := stamp.(float64)
	if !isObj || !isNum {
		return nil, fallback.New("home-block-source-decode")
	}
	if float64(d.now().UnixMilli())-float64(systemMetadataTTL.Milliseconds()) > cachedAt {
		return nil, fallback.New("home-block-source-stale")
	}
	source, _ := byID.Get(strconv.Itoa(sourceID))
	if !jspack.Truthy(source) {
		return nil, fallback.New("home-block-source-miss")
	}
	metadata, isObj := source.(jspack.Obj)
	if !isObj {
		return nil, fallback.Newf("home-block-metadata", "a %T source metadata", source)
	}
	return metadata, nil
}

// rowMetadata is the row's metadata as an object, its members in the order JSON.parse gives them.
func rowMetadata(text *string) (jspack.Obj, error) {
	if text == nil {
		return nil, fallback.New("home-block-metadata")
	}
	v, err := jspack.FromJSON(*text)
	if err != nil {
		return nil, fallback.Wrap("home-block-metadata", err)
	}
	o, ok := v.(jspack.Obj)
	if !ok {
		return nil, fallback.Newf("home-block-metadata", "a %T metadata", v)
	}
	return o, nil
}

// blockIdentifier is getHomeBlockIdentifier for the types this service answers (`sourceId ?? id`, the
// resolved collection id, or the resolved shop section id); shared is whether a Collection's audience
// is known `shared` (a system block, a clone of one, or collectionShared); serveShop is
// Deps.ServeCosmeticShop.
func blockIdentifier(r homeBlockRow, metadata jspack.Obj, shared, serveShop bool) (string, error) {
	switch r.typ {
	case "Announcement":
		return "", fallback.New("home-block-announcement")
	case "CosmeticShop":
		if !serveShop {
			return "", fallback.New("home-block-cosmetic-shop")
		}
		n, err := shopSectionID(metadata)
		if err != nil {
			return "", err
		}
		return strconv.FormatInt(n, 10), nil
	case "Leaderboard", "FeaturedCollections", "Feed":
		if r.sourceID != nil {
			return strconv.Itoa(*r.sourceID), nil
		}
		return strconv.Itoa(r.id), nil
	case "FeaturedModelVersion":
		return featuredModelsKey, nil
	case "Collection":
		if !shared {
			return "", fallback.New("home-block-collection-audience")
		}
		n, err := collectionID(metadata)
		if err != nil {
			return "", err
		}
		return strconv.FormatInt(n, 10), nil
	}
	return "", fallback.Newf("home-block-type", "%s", fallback.Token(r.typ))
}

// rotates is getHomeBlockById's rotation test, `block?.cosmeticShopSection && rotation?.random` with
// rotation the resolved metadata's cosmeticShopSection: the answer's section is the entry's (the row
// laid over it carries none), so a CosmeticShop answer is rotated per request exactly when the entry
// holds a truthy section and the metadata's section a truthy `random`.
func rotates(cached, metadata jspack.Obj) bool {
	section, _ := cached.Get("cosmeticShopSection")
	if !jspack.Truthy(section) {
		return false
	}
	rotation, _ := metadata.Get("cosmeticShopSection")
	o, _ := rotation.(jspack.Obj)
	random, _ := o.Get("random")
	return jspack.Truthy(random)
}

// spread is `{ ...base, ...over }`: base's members in its order, each of over's assigned in place when
// base has it and appended otherwise, in JS own-key order (array-index keys first).
func spread(base, over jspack.Obj) jspack.Obj {
	out := make(jspack.Obj, len(base), len(base)+len(over))
	copy(out, base)
outer:
	for _, kv := range over {
		for i := range out {
			if out[i].K == kv.K {
				out[i].V = kv.V
				continue outer
			}
		}
		out = append(out, kv)
	}
	return jspack.Order(out)
}

// errValue is the `home-block-value` fallback.
func errValue(format string, args ...any) error {
	return fallback.Newf("home-block-value", format, args...)
}

// wireValue is v (jspack's: Decode, FromJSON) as the superjson writer takes it (jspack.Wire), or the
// `home-block-value` fallback naming what jspack.Wire refused.
func wireValue(v any) (any, error) {
	w, err := jspack.Wire(v)
	if err != nil {
		return nil, errValue("%s", err.Error())
	}
	return w, nil
}
