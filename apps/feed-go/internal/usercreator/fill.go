package usercreator

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// The fill (Deps.FillMisses, FEED_GO_USER_CREATOR_SERVE_CACHE_MISS): the creator card fetchUserCreator
// builds (src/server/services/user-creator.service.ts) from readUserCreatorViaKysely's two statements
// (src/server/services/user-creator.reads.ts: getUserCreatorRow, then getUserStatRow, both in
// packages/civitai-db-queries/src/hot-reads.db.ts), sent as Kysely compiles them, one after the other
// on ONE connection of the replica (loadKyselyDb's kyselyRead), and mapped into the record as Node maps
// it. testdata/golden/user-creator (gen-user-creator.mjs, the real lookup) holds both the statements
// and the records; internal/server/usercreator_fill_test.go holds this file to them byte for byte.

// The statements, as Kysely compiles getUserCreatorRow for each `where` shape (an id, a username, both)
// and getUserStatRow. The parameters are creatorArgs's.
const (
	sqlCreatorSelect = `select "User"."id", "User"."image", "User"."username", "User"."muted", "User"."bannedAt", "User"."deletedAt", "User"."createdAt", "User"."publicSettings", "User"."settings", "User"."excludeFromLeaderboards", "User"."flags", "UserRank"."userId" as "rankUserId", "UserRank"."leaderboardRank", "UserRank"."leaderboardId", "UserRank"."leaderboardTitle", "UserRank"."leaderboardCosmetic", "ProfilePicture"."id" as "profilePictureId", "ProfilePicture"."name" as "profilePictureName", "ProfilePicture"."url" as "profilePictureUrl", "ProfilePicture"."nsfwLevel" as "profilePictureNsfwLevel", "ProfilePicture"."hash" as "profilePictureHash", "ProfilePicture"."userId" as "profilePictureUserId", "ProfilePicture"."ingestion" as "profilePictureIngestion", "ProfilePicture"."needsReview" as "profilePictureNeedsReview", "ProfilePicture"."modelRestricted" as "profilePictureModelRestricted", "ProfilePicture"."blockedFor" as "profilePictureBlockedFor", "ProfilePicture"."type" as "profilePictureType", "ProfilePicture"."width" as "profilePictureWidth", "ProfilePicture"."height" as "profilePictureHeight", "ProfilePicture"."metadata" as "profilePictureMetadata", (select coalesce(json_agg(agg), '[]') from (select "UserLink"."url", "UserLink"."type" from "UserLink" where "UserLink"."userId" = "User"."id" and "User"."bannedAt" is null) as agg) as "links", (select coalesce(json_agg(agg), '[]') from (select "UserCosmetic"."data", "Cosmetic"."id" as "cosmeticId", "Cosmetic"."name" as "cosmeticName", "Cosmetic"."description" as "cosmeticDescription", "Cosmetic"."type" as "cosmeticType", "Cosmetic"."source" as "cosmeticSource", "Cosmetic"."data" as "cosmeticData" from "UserCosmetic" inner join "Cosmetic" on "Cosmetic"."id" = "UserCosmetic"."cosmeticId" where "UserCosmetic"."userId" = "User"."id" and "UserCosmetic"."equippedAt" is not null and "UserCosmetic"."equippedToId" is null) as agg) as "cosmetics", (select count(*)::int as "count" from "Model" where "Model"."userId" = "User"."id" and "Model"."status" = $1) as "modelCount" from "User" left join "UserRank" on "UserRank"."userId" = "User"."id" left join "Image" as "ProfilePicture" on "ProfilePicture"."id" = "User"."profilePictureId" where "User"."deletedAt" is null and "User"."id" <> $2 and "User"."username" <> $3`
	// SQLCreatorByID is getUserCreatorRow({ id }): the cached lookup's statement.
	SQLCreatorByID = sqlCreatorSelect + ` and "User"."id" = $4 limit $5`
	// SQLCreatorByUsername is getUserCreatorRow({ username }).
	SQLCreatorByUsername = sqlCreatorSelect + ` and "User"."username" = $4 limit $5`
	// SQLCreatorByIDAndUsername is getUserCreatorRow({ id, username }).
	SQLCreatorByIDAndUsername = sqlCreatorSelect + ` and "User"."id" = $4 and "User"."username" = $5 limit $6`
	// SQLUserStat is getUserStatRow(id).
	SQLUserStat = `select "UserStat"."downloadCountAllTime", "UserStat"."thumbsUpCountAllTime", "UserStat"."followerCountAllTime", "UserStat"."reactionCountAllTime", "UserStat"."uploadCountAllTime", "UserStat"."generationCountAllTime" from "UserStat" where "UserStat"."userId" = $1 limit $2`
)

// The values getUserCreatorRow binds besides the lookup's: the published status the model count
// counts, constants.system.user (the system user is never a creator), and `limit(1)`.
const (
	publishedStatus = "Published"
	systemUsername  = "civitai"
	limitOne        = 1
)

// Where is the lookup's `where`: an id, a username (already lowercased, as the handler does), or both.
type Where struct {
	ID       int
	HasID    bool
	Username string
	// HasUsername: a username lookup (fetchUserCreator, uncached), with or without an id.
	HasUsername bool
}

// creatorStatement is the statement and its parameters for w, as Kysely binds them.
func creatorStatement(w Where) (string, []any) {
	args := []any{publishedStatus, SystemUserID, systemUsername}
	switch {
	case w.HasID && w.HasUsername:
		return SQLCreatorByIDAndUsername, append(args, w.ID, w.Username, limitOne)
	case w.HasUsername:
		return SQLCreatorByUsername, append(args, w.Username, limitOne)
	}
	return SQLCreatorByID, append(args, w.ID, limitOne)
}

// Querier runs one statement.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Conns hands fn one connection of the replica: readUserCreatorViaKysely sends both statements on one
// pooled connection (`db.connection().execute`), so both read the same replica.
type Conns interface {
	WithConn(ctx context.Context, fn func(Querier) error) error
}

// PoolConns is Conns over a pgx pool: one acquired connection, released after fn.
type PoolConns struct{ Pool *pgxpool.Pool }

// WithConn implements Conns.
func (p PoolConns) WithConn(ctx context.Context, fn func(Querier) error) error {
	c, err := p.Pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer c.Release()
	return fn(c)
}

// creatorColumns are getUserCreatorRow's result columns, in order: the golden test holds the row each
// case's statement answered to this list, so a column added to the select fails there.
var creatorColumns = []string{
	"id", "image", "username", "muted", "bannedAt", "deletedAt", "createdAt", "publicSettings", "settings",
	"excludeFromLeaderboards", "flags", "rankUserId", "leaderboardRank", "leaderboardId", "leaderboardTitle",
	"leaderboardCosmetic", "profilePictureId", "profilePictureName", "profilePictureUrl",
	"profilePictureNsfwLevel", "profilePictureHash", "profilePictureUserId", "profilePictureIngestion",
	"profilePictureNeedsReview", "profilePictureModelRestricted", "profilePictureBlockedFor",
	"profilePictureType", "profilePictureWidth", "profilePictureHeight", "profilePictureMetadata", "links",
	"cosmetics", "modelCount",
}

// statColumns are getUserStatRow's, in order (the record's `stats` keys).
var statColumns = []string{
	"downloadCountAllTime", "thumbsUpCountAllTime", "followerCountAllTime", "reactionCountAllTime",
	"uploadCountAllTime", "generationCountAllTime",
}

// CreatorColumns and StatColumns are the result columns, for the tests.
func CreatorColumns() []string { return append([]string(nil), creatorColumns...) }

// StatColumns is getUserStatRow's result columns.
func StatColumns() []string { return append([]string(nil), statColumns...) }

// The column kinds, each scanned as node-postgres hands the value to Kysely (with @civitai/db's
// parsers: INT8 and NUMERIC through parseFloat, `timestamp` as UTC) and held as the JS value.

// numCol is a number column: an int (int2, int4, int8) as its JS number, a NUMERIC through parseFloat,
// NULL as null.
type numCol struct{ v any }

func (c *numCol) Scan(src any) error {
	switch t := src.(type) {
	case nil:
		c.v = nil
	case int64:
		c.v = float64(t)
	case int32:
		c.v = float64(t)
	case float64:
		c.v = t
	case float32:
		c.v = float64(t)
	case string:
		return c.parse(t)
	case []byte:
		return c.parse(string(t))
	default:
		return fmt.Errorf("usercreator: a %T number", src)
	}
	return nil
}

// parse is parseFloat on a NUMERIC's (or an INT8's) text: Postgres writes a plain decimal, or NaN /
// Infinity / -Infinity, all of which ParseFloat reads as parseFloat does.
func (c *numCol) parse(s string) error {
	f, err := strconv.ParseFloat(s, 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return fmt.Errorf("usercreator: a number %q: %w", s, err)
	}
	c.v = f
	return nil
}

// textCol is a text, citext or enum column: its string, NULL as null.
type textCol struct{ v any }

func (c *textCol) Scan(src any) error {
	switch t := src.(type) {
	case nil:
		c.v = nil
	case string:
		c.v = t
	case []byte:
		c.v = string(t)
	default:
		return fmt.Errorf("usercreator: a %T text", src)
	}
	return nil
}

// boolCol is a boolean column, NULL as null.
type boolCol struct{ v any }

func (c *boolCol) Scan(src any) error {
	switch t := src.(type) {
	case nil:
		c.v = nil
	case bool:
		c.v = t
	default:
		return fmt.Errorf("usercreator: a %T boolean", src)
	}
	return nil
}

// timeCol is a `timestamp` column as the UTC instant it holds (parseTimestampAsUtc), NULL as null.
type timeCol struct{ v any }

func (c *timeCol) Scan(src any) error {
	switch t := src.(type) {
	case nil:
		c.v = nil
	case time.Time:
		// The wall clock pgx read, as the UTC instant node-postgres reads it.
		c.v = time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), time.UTC)
	default:
		return fmt.Errorf("usercreator: a %T timestamp", src)
	}
	return nil
}

// jsonCol is a json or jsonb column as JSON.parse reads its text (jspack.FromJSON: objects in JS
// property order), NULL as null.
type jsonCol struct{ v any }

func (c *jsonCol) Scan(src any) error {
	var text string
	switch t := src.(type) {
	case nil:
		c.v = nil
		return nil
	case string:
		text = t
	case []byte:
		text = string(t)
	default:
		return fmt.Errorf("usercreator: a %T json", src)
	}
	v, err := jspack.FromJSON(text)
	if err != nil {
		return fmt.Errorf("usercreator: json: %w", err)
	}
	c.v = v
	return nil
}

var (
	_ sql.Scanner = (*numCol)(nil)
	_ sql.Scanner = (*textCol)(nil)
	_ sql.Scanner = (*boolCol)(nil)
	_ sql.Scanner = (*timeCol)(nil)
	_ sql.Scanner = (*jsonCol)(nil)
)

// creatorRow is getUserCreatorRow's row, each column as its JS value.
type creatorRow map[string]any

// scanCreatorRow reads one getUserCreatorRow row in creatorColumns order.
func scanCreatorRow(rows pgx.Rows) (creatorRow, error) {
	cols := map[string]interface {
		sql.Scanner
		value() any
	}{}
	dest := make([]any, len(creatorColumns))
	for i, name := range creatorColumns {
		var c interface {
			sql.Scanner
			value() any
		}
		switch name {
		case "id", "flags", "rankUserId", "leaderboardRank", "profilePictureId", "profilePictureNsfwLevel",
			"profilePictureUserId", "profilePictureWidth", "profilePictureHeight", "modelCount":
			c = &numCol{}
		case "muted", "excludeFromLeaderboards", "profilePictureModelRestricted":
			c = &boolCol{}
		case "bannedAt", "deletedAt", "createdAt":
			c = &timeCol{}
		case "publicSettings", "settings", "profilePictureMetadata", "links", "cosmetics":
			c = &jsonCol{}
		default:
			c = &textCol{}
		}
		cols[name] = c
		dest[i] = c
	}
	if err := rows.Scan(dest...); err != nil {
		return nil, err
	}
	out := make(creatorRow, len(cols))
	for name, c := range cols {
		out[name] = c.value()
	}
	return out, nil
}

func (c *numCol) value() any  { return c.v }
func (c *textCol) value() any { return c.v }
func (c *boolCol) value() any { return c.v }
func (c *timeCol) value() any { return c.v }
func (c *jsonCol) value() any { return c.v }

// scanStats reads getUserStatRow's row as the record's `stats` object, in its select order.
func scanStats(rows pgx.Rows) (jspack.Obj, error) {
	cs := make([]numCol, len(statColumns))
	dest := make([]any, len(cs))
	for i := range cs {
		dest[i] = &cs[i]
	}
	if err := rows.Scan(dest...); err != nil {
		return nil, err
	}
	out := make(jspack.Obj, len(cs))
	for i, name := range statColumns {
		out[i] = jspack.KV{K: name, V: cs[i].v}
	}
	return out, nil
}

// readCreator is readUserCreatorViaKysely's two statements on one connection: the user (nil when no
// row: Node's `null`, the handler's NOT_FOUND), then, once its id is known, its stats (nil: no row).
func readCreator(ctx context.Context, conns Conns, w Where) (creatorRow, jspack.Obj, error) {
	var (
		row   creatorRow
		stats jspack.Obj
	)
	err := conns.WithConn(ctx, func(q Querier) error {
		text, args := creatorStatement(w)
		var err error
		row, err = queryOne(ctx, q, scanCreatorRow, text, args...)
		if err != nil || row == nil {
			return err
		}
		id, ok := row["id"].(float64)
		if !ok {
			return fmt.Errorf("usercreator: a %T user id", row["id"])
		}
		stats, err = queryOne(ctx, q, scanStats, SQLUserStat, int(id), limitOne)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	return row, stats, nil
}

// queryOne runs a `limit 1` statement and reads its row with scan (the zero value: no row).
func queryOne[T any](ctx context.Context, q Querier, scan func(pgx.Rows) (T, error), text string, args ...any) (T, error) {
	var zero T
	rows, err := q.Query(ctx, text, args...)
	if err != nil {
		return zero, err
	}
	defer rows.Close()
	if !rows.Next() {
		return zero, rows.Err()
	}
	v, err := scan(rows)
	if err != nil {
		return zero, err
	}
	return v, nil
}

// buildRecord is readUserCreatorViaKysely's mapping of row and stats, then fetchUserCreator's:
//
//	{ id, image, username, muted, bannedAt, deletedAt, createdAt, publicSettings, excludeFromLeaderboards,
//	  excludeFromEventPoints, memorialized, links, stats, rank, cosmetics, profilePicture,
//	  creatorShopEnabled, _count: { models } }
//
// (`settings` read for creatorShopEnabled and dropped). ReasonFillValue when the `image` fallback's
// case-insensitive match (namesPicture) would compare non-ASCII text, which String#toLowerCase folds
// otherwise than Go.
func buildRecord(row creatorRow, stats jspack.Obj) (jspack.Obj, error) {
	flags, _ := row["flags"].(float64)
	image, err := fallbackUserImage(row)
	if err != nil {
		return nil, err
	}
	var rank any
	if row["rankUserId"] != nil {
		rank = jspack.Obj{
			{K: "leaderboardRank", V: row["leaderboardRank"]},
			{K: "leaderboardId", V: row["leaderboardId"]},
			{K: "leaderboardTitle", V: row["leaderboardTitle"]},
			{K: "leaderboardCosmetic", V: row["leaderboardCosmetic"]},
		}
	}
	cosmetics, err := cosmeticsOf(row["cosmetics"])
	if err != nil {
		return nil, err
	}
	var statsV any
	if stats != nil {
		statsV = stats
	}
	modelCount := row["modelCount"]
	if modelCount == nil {
		modelCount = float64(0) // `row.modelCount ?? 0`
	}
	return jspack.Obj{
		{K: "id", V: row["id"]},
		{K: "image", V: image},
		{K: "username", V: row["username"]},
		{K: "muted", V: row["muted"]},
		{K: "bannedAt", V: row["bannedAt"]},
		{K: "deletedAt", V: row["deletedAt"]},
		{K: "createdAt", V: row["createdAt"]},
		{K: "publicSettings", V: row["publicSettings"]},
		{K: "excludeFromLeaderboards", V: row["excludeFromLeaderboards"]},
		{K: "excludeFromEventPoints", V: hasFlag(flags, flagExcludeFromEventPoints)},
		{K: "memorialized", V: hasFlag(flags, flagMemorialized)},
		{K: "links", V: row["links"]},
		{K: "stats", V: statsV},
		{K: "rank", V: rank},
		{K: "cosmetics", V: cosmetics},
		{K: "profilePicture", V: servableProfilePicture(row)},
		{K: "creatorShopEnabled", V: creatorShopEnabled(row["settings"])},
		{K: "_count", V: jspack.Obj{{K: "models", V: modelCount}}},
	}, nil
}

// UserFlag bits (src/shared/constants/user-flags.constants.ts).
const (
	flagExcludeFromEventPoints = 1 << 1
	flagMemorialized           = 1 << 2
)

// hasFlag is Flags.hasFlag: `(instance | flag) === instance`, on the int32 JS bitwise operators use.
func hasFlag(instance float64, flag int32) bool {
	i := int32(int64(instance)) //nolint:gosec // G115: ToInt32 of an int4 column
	return i|flag == i
}

// creatorShopEnabled is `settings?.creatorShop?.enabled === true`.
func creatorShopEnabled(settings any) bool {
	s, ok := settings.(jspack.Obj)
	if !ok {
		return false
	}
	shop, _ := s.Get("creatorShop")
	o, ok := shop.(jspack.Obj)
	if !ok {
		return false
	}
	enabled, _ := o.Get("enabled")
	return enabled == true
}

// cosmeticsOf maps the equipped cosmetics' json_agg rows: `{ data, cosmetic: { id, name, description,
// type, source, data } }` each. A member the row lacks is undefined, as `cosmetic.<key>` is in JS.
func cosmeticsOf(v any) (any, error) {
	list, ok := v.([]any)
	if !ok {
		// `row.cosmetics.map` on anything but an array throws in Node: not modelled.
		return nil, fallback.Newf(ReasonFillValue, "cosmetics %T", v)
	}
	out := make([]any, 0, len(list))
	for _, e := range list {
		o, ok := e.(jspack.Obj)
		if !ok {
			return nil, fallback.Newf(ReasonFillValue, "a cosmetic %T", e)
		}
		get := func(k string) any {
			if v, has := o.Get(k); has {
				return v
			}
			return jspack.Undefined{}
		}
		out = append(out, jspack.Obj{
			{K: "data", V: get("data")},
			{K: "cosmetic", V: jspack.Obj{
				{K: "id", V: get("cosmeticId")},
				{K: "name", V: get("cosmeticName")},
				{K: "description", V: get("cosmeticDescription")},
				{K: "type", V: get("cosmeticType")},
				{K: "source", V: get("cosmeticSource")},
				{K: "data", V: get("cosmeticData")},
			}},
		})
	}
	return out, nil
}

// ownerHiddenReviews is OWNER_HIDDEN_REVIEWS (packages/civitai-shared/src/owner-hidden-reviews.ts).
var ownerHiddenReviews = map[string]bool{"csam": true, "minor": true}

// nsfwBrowsingLevels is nsfwBrowsingLevelsFlag (R | X | XXX | Blocked), and nsfwBlocked
// NsfwLevel.Blocked.
const (
	nsfwBrowsingLevels = 4 | 8 | 16 | 32
	nsfwBlocked        = 32
)

// hasBlockMarker is hasBlockMarker over the picture's ingestion (an empty one when NULL), `nsfwLevel ??
// 0` and `blockedFor ?? null` (profile-picture.servable.ts's isBlocked).
func hasBlockMarker(row creatorRow) bool {
	return row["profilePictureIngestion"] == "Blocked" ||
		row["profilePictureNsfwLevel"] == float64(nsfwBlocked) ||
		row["profilePictureBlockedFor"] != nil
}

// servableProfilePicture is servableProfilePicture(profilePictureOf(row), needsReview,
// modelRestricted, blockedFor): the picture, its metadata stripped (imageForViewer), unless it is
// under any review hold, not Scanned, unrated, mature from a restricted model or block-marked.
func servableProfilePicture(row creatorRow) any {
	if row["profilePictureId"] == nil {
		return nil
	}
	needsReview := row["profilePictureNeedsReview"]
	if s, ok := needsReview.(string); ok && ownerHiddenReviews[s] {
		return nil // withoutHeldPicture
	}
	if row["profilePictureIngestion"] != "Scanned" || row["profilePictureNsfwLevel"] == float64(0) || needsReview != nil {
		return nil
	}
	// `nsfwLevel ?? 0`, then isRestrictedImage (ToInt32 for the bitwise and).
	level, _ := row["profilePictureNsfwLevel"].(float64)
	if int32(int64(level))&nsfwBrowsingLevels != 0 && row["profilePictureModelRestricted"] != false { //nolint:gosec // G115: ToInt32
		return nil
	}
	if hasBlockMarker(row) {
		return nil
	}
	return jspack.Obj{
		{K: "id", V: row["profilePictureId"]},
		{K: "name", V: row["profilePictureName"]},
		{K: "url", V: row["profilePictureUrl"]},
		{K: "nsfwLevel", V: row["profilePictureNsfwLevel"]},
		{K: "hash", V: row["profilePictureHash"]},
		{K: "userId", V: row["profilePictureUserId"]},
		{K: "ingestion", V: row["profilePictureIngestion"]},
		{K: "type", V: row["profilePictureType"]},
		{K: "width", V: row["profilePictureWidth"]},
		{K: "height", V: row["profilePictureHeight"]},
		{K: "metadata", V: stripServerOwnedMetadata(row["profilePictureMetadata"])},
	}
}

// stripServerOwnedMetadata is stripBlockProvenanceMetadata: an object without its server-owned keys
// (hydrate.ServerOwnedMetadataKeys), the rest in order; anything else as it is.
func stripServerOwnedMetadata(v any) any {
	o, ok := v.(jspack.Obj)
	if !ok {
		return v
	}
	out := make(jspack.Obj, 0, len(o))
	for _, kv := range o {
		if !hydrate.ServerOwnedMetadataKeys[kv.K] {
			out = append(out, kv)
		}
	}
	if len(out) == len(o) {
		return o
	}
	return out
}

// fallbackUserImage is fallbackUserImage(row.image, fallbackPictureOf(row)): `image`, or null when it
// names the profile picture (namesPicture) while that picture is under any review hold or
// block-marked.
func fallbackUserImage(row creatorRow) (any, error) {
	image, ok := row["image"].(string)
	if !ok || image == "" {
		return row["image"], nil // `!image`: as it is
	}
	if row["profilePictureNeedsReview"] == nil && !hasBlockMarker(row) {
		return image, nil
	}
	url, ok := row["profilePictureUrl"].(string)
	if !ok || url == "" {
		return image, nil
	}
	if !ascii(image) || !ascii(url) {
		return nil, fallback.New(ReasonFillValue)
	}
	if strings.Contains(strings.ReplaceAll(strings.ToLower(image), "%2d", "-"), strings.ToLower(url)) {
		return nil, nil
	}
	return image, nil
}

func ascii(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}
