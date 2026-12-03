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
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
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
	// ServeFlagged is FEED_GO_HOME_BLOCK_SERVE_FLAGGED (default off): a block whose metadata names a
	// `featureFlag` is decided for the request's viewer as canViewHomeBlock decides it (Flags), and
	// answered with the private cache policy the controller's `ctx.cache.skip` gives it. Off, every such
	// block is the `home-block-gated` hand-back, as before.
	ServeFlagged bool
	// Flags evaluates a Flipt key for a viewer (isFliptOnForTesters / isFliptPublic); nil with
	// ServeFlagged on hands every flagged block back (`home-block-gated`).
	Flags FlagReader
	// ServeUserCollections is FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS (default off): a user's own
	// Collection block whose collection getCollectionBlockAudience finds `shared` without the viewer
	// (Public, or Unlisted and owned by the block's owner) is answered from the shared entry, the
	// collection read from the replica. Off, every user's own Collection block is the
	// `home-block-collection-audience` hand-back, as before.
	ServeUserCollections bool
}

// FlagReader answers Node's isFlipt(fliptKey, entityID, evalCtx): the Flipt server's boolean
// evaluation, cached per viewer (fliptuser.UserFlag, one per key).
type FlagReader interface {
	Enabled(ctx context.Context, fliptKey, entityID string, evalCtx map[string]string) (bool, error)
}

// Viewer is eventViewerOf(ctx) for the request: nil when there is no ctx.user (signed out, or a banned
// session, which trpcViewer moves to `bannedUser`).
type Viewer struct {
	ID          int
	IsModerator bool
	// APIKey: the viewer came from an API key. A flagged block is then handed back
	// (`home-block-gated-key`): withModeratorRightsFor decides a key's moderator rights, not ported.
	APIKey bool
}

// Answer is a served call: the value the procedure returns, and whether the controller keeps it off
// every shared cache (Private: `ctx.cache.skip`, so edgeCacheIt sets no TTL and the private default
// stands).
type Answer struct {
	Value   any
	Private bool
}

// Request is one parsed call.
type Request struct {
	// ID is the input's `id`.
	ID int
	// Domain is the board color the request's host resolves to (Domain): "green", "blue", "red", or ""
	// for none (the key's `unscoped` segment).
	Domain string
	// Viewer is the request's viewer (nil: none), read only to decide a flagged block.
	Viewer *Viewer
}

// domainColors is DomainColor (the Prisma enum the input's `domain` is a z.enum of).
var domainColors = map[string]bool{"red": true, "green": true, "blue": true, "all": true}

// ParseInput reads the input getHomeBlockByIdInputSchema accepts (`getByIdSchema.partial()` extended
// with `domain: z.enum(DomainColor).optional()`; raw is trpc.ParseInput's, numbers as json.Number) and
// returns its `id`. The input's own `domain` is checked, never read: applyRequestBoardDomainColor
// overwrites it from the host (Domain).
//
//   - a key outside the schema is `input-unknown-key`: zod strips it, so Node would ignore it; handed
//     back rather than modelled, as the web client never sends one;
//   - an `id` that is not a number, or a `domain` outside the enum (null included), is
//     `input-invalid`: the schema's 400;
//   - no `id` is `home-block-no-id`: the schema accepts it and getHomeBlockById takes its Prisma path,
//     which rejects it;
//   - an `id` that is not a positive int4 is `home-block-id`: zero or a negative one names no row, and a
//     fraction or a value past int4 fails the replica statement, after which Node asks the primary.
func ParseInput(raw map[string]any) (int, error) {
	for k := range raw {
		if k != "id" && k != "domain" {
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
//   - `home-block-event` (an Event block) and the `featureFlag` reasons below (any value:
//     isHomeBlockGated tests `!== undefined`): canViewHomeBlock decides per viewer, and the controller
//     keeps the answer off the edge;
//   - `home-block-announcement` (the controller keeps it off the edge), `home-block-cosmetic-shop` (its
//     entry is a section, read with a rotation and never measured a hit), `home-block-type` (Social has
//     no identifier, and any other type is unknown here);
//   - `home-block-collection-audience`: a Collection block neither owned by the system user nor a clone
//     of a system block. Only blockUserId -1 (a system block, or `fromSystem`) is `shared` whatever the
//     viewer without a read (getCollectionBlockAudience); a user's own block reads the collection, and
//     can be answered for one viewer only;
//   - `home-block-identifier`: no identifier, or one this service does not spell as Node's String() does;
//   - `home-block-cache-failed` (Node reads a failed read as a miss and builds the block),
//     `home-block-cache-miss` (Node builds and writes the entry: never done here),
//     `home-block-cache-decode` (not msgpack, or not an object: Node evicts it, or spreads a scalar);
//   - `home-block-value`: a value in the answer superjson would write otherwise than this service
//     (see wireValue).
//
// The shop-section rotation (a CosmeticShop block with `random`) needs no check: CosmeticShop is handed
// back before the entry is read, and the entry's key carries the type, so no other type's entry holds
// a section.
func Serve(ctx context.Context, d *Deps, req Request) (any, error) {
	a, err := ServeFor(ctx, d, req)
	return a.Value, err
}

// ServeFor is Serve with the cache policy the answer takes (Answer.Private). Beyond Serve's reasons,
// in getHomeBlockById's order:
//
//   - `home-block-event`: an Event block (its access is the event's own, not ported);
//   - a `featureFlag` member (canViewHomeBlock): with ServeFlagged on, decided for the viewer, as
//     isFlagOnFor(getFeatureFliptKey(flag), viewer) decides it: a moderator is on without Flipt; a
//     signed-in viewer is isFliptOnForTesters (entity the user id, context `{ userId, isModerator:
//     'false' }`); anyone else isFliptPublic (entity and userId '0'). Handed back:
//     `home-block-gated` (the switch off), `home-block-flag-unknown` (not a FeatureFlagKey with a
//     Flipt key: Node denies it), `home-block-gated-key` (an API-key viewer),
//     `home-block-flag-failed` (the read failed: Node reads a failure as off), `home-block-denied`
//     (off for this viewer: Node answers NOT_FOUND). On, the answer is Private;
//   - a user's own Collection block (getCollectionBlockAudience, blockUserId the row's owner): with
//     ServeUserCollections on, the collection's `read` and owner from the replica: `shared` (Public,
//     or Unlisted owned by the block's owner) is answered from the shared entry; handed back:
//     `home-block-collection-audience` (the switch off), `home-block-collection-miss` (no row on the
//     replica: Node asks the primary), `home-block-collection-failed`, `home-block-collection-viewer`
//     (the audience depends on the viewer: Node reads their permissions, then builds the block for them
//     alone or answers NOT_FOUND).
func ServeFor(ctx context.Context, d *Deps, req Request) (Answer, error) {
	r, found, err := readRow(ctx, d.Replica, req.ID)
	if err != nil {
		return Answer{}, fallback.Wrap("home-block-row-failed", err)
	}
	if !found {
		return Answer{}, fallback.New("home-block-row-miss")
	}
	var metadata jspack.Obj
	fromSystem := false
	if r.sourceID != nil {
		if metadata, err = d.resolveSource(ctx, *r.sourceID); err != nil {
			return Answer{}, err
		}
		fromSystem = true
	} else if metadata, err = rowMetadata(r.metadata); err != nil {
		return Answer{}, err
	}
	if r.typ == "Event" {
		return Answer{}, fallback.New("home-block-event")
	}
	private := false
	if flag, flagged := metadata.Get("featureFlag"); flagged {
		if err := d.gate(ctx, flag, req.Viewer); err != nil {
			return Answer{}, err
		}
		private = true
	}
	shared := fromSystem || r.userID == -1
	if r.typ == "Collection" && !shared {
		if err := d.collectionShared(ctx, r, metadata); err != nil {
			return Answer{}, err
		}
		shared = true
	}
	identifier, err := blockIdentifier(r, metadata, shared)
	if err != nil {
		return Answer{}, err
	}
	key := d.Prefix + CacheKey(r.typ, identifier, req.Domain)
	raw, err := d.Cache.Get(ctx, key).Bytes()
	if errors.Is(err, redis.Nil) {
		return Answer{}, fallback.New("home-block-cache-miss")
	}
	if err != nil {
		return Answer{}, fallback.Wrap("home-block-cache-failed", err)
	}
	decoded, err := jspack.DecodeBigInt(raw)
	if err != nil {
		return Answer{}, fallback.Wrap("home-block-cache-decode", err)
	}
	cached, isObj := decoded.(jspack.Obj)
	if !isObj {
		return Answer{}, fallback.Newf("home-block-cache-decode", "a %T entry", decoded)
	}
	var sourceID any
	if r.sourceID != nil {
		sourceID = float64(*r.sourceID)
	}
	v, err := wireValue(spread(cached, jspack.O(
		"id", float64(r.id),
		"metadata", metadata,
		"type", r.typ,
		"userId", float64(r.userID),
		"sourceId", sourceID,
	)))
	if err != nil {
		return Answer{}, err
	}
	return Answer{Value: v, Private: private}, nil
}

// gate is canViewHomeBlock's flag check for viewer (nil: none), or the hand-back (see ServeFor).
func (d *Deps) gate(ctx context.Context, flag any, viewer *Viewer) error {
	if !d.ServeFlagged || d.Flags == nil {
		return fallback.New("home-block-gated")
	}
	name, isStr := flag.(string)
	key, known := fliptKeys()[name]
	if !isStr || !known {
		return fallback.New("home-block-flag-unknown")
	}
	if viewer != nil && viewer.APIKey {
		return fallback.New("home-block-gated-key")
	}
	if viewer != nil && viewer.IsModerator {
		return nil // isFliptOnForTesters: a moderator is on without asking Flipt
	}
	entity := "0" // isFliptPublic
	if viewer != nil && viewer.ID != 0 {
		entity = strconv.Itoa(viewer.ID)
	}
	on, err := d.Flags.Enabled(ctx, key, entity, map[string]string{"userId": entity, "isModerator": "false"})
	if err != nil {
		return fallback.Wrap("home-block-flag-failed", err)
	}
	if !on {
		return fallback.New("home-block-denied")
	}
	return nil
}

// sqlCollection is getCollectionBlockAudience's read (`dbRead.collection.findUnique`, select read and
// userId), on the replica.
const sqlCollection = `SELECT "read"::text, "userId" FROM "Collection" WHERE "id" = $1`

// collectionShared is getCollectionBlockAudience for a user's own Collection block, or the hand-back
// (see ServeFor): nil when the audience is `shared` whoever the viewer is.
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
func collectionID(metadata jspack.Obj) (int64, error) {
	collection, _ := metadata.Get("collection")
	o, _ := collection.(jspack.Obj)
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
	if !truthy(source) {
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

// blockIdentifier is getHomeBlockIdentifier for the types this service answers (`sourceId ?? id`, or
// the resolved collection id); shared is whether a Collection's audience is known `shared` (a system
// block, a clone of one, or collectionShared).
func blockIdentifier(r homeBlockRow, metadata jspack.Obj, shared bool) (string, error) {
	switch r.typ {
	case "Announcement":
		return "", fallback.New("home-block-announcement")
	case "CosmeticShop":
		return "", fallback.New("home-block-cosmetic-shop")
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

// truthy is JS truthiness of a decoded value.
func truthy(v any) bool {
	switch t := v.(type) {
	case nil, jspack.Undefined:
		return false
	case bool:
		return t
	case float64:
		return t != 0 && !math.IsNaN(t)
	case string:
		return t != ""
	}
	return true
}

// plainString reports whether s is UTF-8 holding neither U+2028 nor U+2029: a string the superjson
// writer here writes byte for byte as JSON.stringify does.
func plainString(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsAny(s, "\u2028\u2029")
}

// errValue is the `home-block-value` fallback.
func errValue(format string, args ...any) error {
	return fallback.Newf("home-block-value", format, args...)
}

// wireValue is v (jspack's: Decode, FromJSON) as the superjson writer takes it, for the values this
// service writes exactly as superjson.serialize does: objects in their member order, arrays, strings,
// booleans, null, finite numbers, `undefined` (null plus its annotation) and Dates (their ISO string
// plus a Date annotation). Anything else is `home-block-value`:
//
//   - a NaN, an infinity or -0: superjson writes each as a string with a `number` annotation, which the
//     writer here does not;
//   - a Date with nanoseconds below a millisecond (msgpackr never writes one; JS truncates it), or
//     outside the years toISOString writes with four digits;
//   - a msgpack bin (msgpackr reads a Buffer), or an int64 / uint64 (jspack.BigInt: msgpackr reads a
//     BigInt, which superjson writes as a string with a `bigint` annotation);
//   - a `__proto__` member: JS assigns it as the prototype in superjson's walk, so it leaves the answer;
//   - a string or member name that is not UTF-8 (msgpackr's form of a lone surrogate), or that holds
//     U+2028 or U+2029, which JSON.stringify writes raw and the writer here escapes.
func wireValue(v any) (any, error) {
	switch t := v.(type) {
	case nil, bool:
		return t, nil
	case string:
		if !plainString(t) {
			return nil, errValue("a string")
		}
		return t, nil
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) || (t == 0 && math.Signbit(t)) {
			return nil, errValue("%v", t)
		}
		return t, nil
	case time.Time:
		if t.Nanosecond()%int(time.Millisecond) != 0 || t.Year() < 0 || t.Year() > 9999 {
			return nil, errValue("a Date")
		}
		return t, nil
	case jspack.Undefined:
		return superjson.Undefined{}, nil
	case jspack.Obj:
		out := make(superjson.Object, 0, len(t))
		for _, kv := range t {
			if kv.K == "__proto__" || !plainString(kv.K) {
				return nil, errValue("a member name")
			}
			w, err := wireValue(kv.V)
			if err != nil {
				return nil, err
			}
			out = append(out, superjson.Field{Key: kv.K, Val: w})
		}
		return out, nil
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			w, err := wireValue(e)
			if err != nil {
				return nil, err
			}
			out[i] = w
		}
		return out, nil
	}
	return nil, errValue("%T", v)
}
