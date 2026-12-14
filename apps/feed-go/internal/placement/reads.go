package placement

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Querier runs a statement (a pgx pool, or a fake in tests).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// The statements resolvePlacementSpaceFor sends, as Kysely compiles them (packages/civitai-db-queries:
// placement.db.ts, hot-reads-5.db.ts), and the reads that send them. Which pool each goes to is Node's:
// the target, the space rows and the subscriptions on the primary (kyselyWrite), the config, the score
// and the reserved count on the replica (kyselyRead).

// builder numbers the values of one statement in order of appearance.
type builder struct {
	args []any
}

func (b *builder) arg(v any) string {
	b.args = append(b.args, v)
	return "$" + strconv.Itoa(len(b.args))
}

// ImageTargetSQL is getImagePlacementTarget: the image's owner, post and type, with the owner's username
// (Node reads it from the primary: resolveImageTarget).
const ImageTargetSQL = `select "Image"."id", "Image"."userId", "Image"."postId", "Image"."type", "User"."username" from "Image" left join "User" on "User"."id" = "Image"."userId" where "Image"."id" = $1`

// Level is one (entityType, entityId) level of the cascade.
type Level struct {
	EntityType string
	EntityID   int
}

// SpacesSQL is listPlacementSpacesFor({ surface, levels }) (levels never empty: the user level is always
// there), on the primary.
func SpacesSQL(surface string, levels []Level) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`select "entityType", "mode", "price", "freeSlots", "settings" from "PlacementSpace" where "surface" = `)
	sb.WriteString(b.arg(surface))
	sb.WriteString(` and (`)
	for i, l := range levels {
		if i > 0 {
			sb.WriteString(` or `)
		}
		sb.WriteString(`("entityType" = ` + b.arg(l.EntityType) + ` and "entityId" = ` + b.arg(l.EntityID) + `)`)
	}
	sb.WriteString(`)`)
	return sb.String(), b.args
}

// ConfigKey is PLACEMENT_CONFIG_KEY.
const ConfigKey = "placement:config"

// ConfigSQL is getKeyValue (the replica).
const ConfigSQL = `select "KeyValue"."key", "KeyValue"."value" from "KeyValue" where "KeyValue"."key" = $1`

// ScoreSQL is getUserPlacementScore (the replica).
const ScoreSQL = `select floor((meta -> 'scores' ->> 'total')::numeric)::int as "score" from "User" where "id" = $1`

// excludedSubscriptionStatuses is activeSubscriptionStatuses.notIn (subscriptions.service.ts):
// terminalSubscriptionStatuses then recoverableBadSubscriptionStatuses.
var excludedSubscriptionStatuses = []string{"canceled", "incomplete_expired", "past_due", "unpaid"}

// SubscriptionsSQL is listUserSubscriptionRows for getCapTierViaKysely (the primary). Its columns, in
// order; only status (1), metadata (9) and productMetadata (14) are read here.
func SubscriptionsSQL(userID int) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`select "s"."id", "s"."status", "s"."cancelAtPeriodEnd", "s"."cancelAt", "s"."canceledAt", "s"."currentPeriodStart", "s"."currentPeriodEnd", "s"."createdAt", "s"."endedAt", "s"."metadata", "s"."buzzType", "product"."id" as "productId", "product"."name" as "productName", "product"."description" as "productDescription", "product"."metadata" as "productMetadata", "product"."provider" as "productProvider", "product"."active" as "productActive", "price"."id" as "priceId", "price"."unitAmount" as "priceUnitAmount", "price"."interval" as "priceInterval", "price"."intervalCount" as "priceIntervalCount", "price"."currency" as "priceCurrency", "price"."active" as "priceActive" from "CustomerSubscription" as "s" inner join "Product" as "product" on "product"."id" = "s"."productId" inner join "Price" as "price" on "price"."id" = "s"."priceId" where "s"."userId" = `)
	sb.WriteString(b.arg(userID))
	sb.WriteString(` and "s"."status" not in (`)
	for i, s := range excludedSubscriptionStatuses {
		if i > 0 {
			sb.WriteString(`, `)
		}
		sb.WriteString(b.arg(s))
	}
	sb.WriteString(`)`)
	return sb.String(), b.args
}

// freeSlotHoldingStatuses is FREE_SLOT_HOLDING_STATUSES.
var freeSlotHoldingStatuses = []string{"pending", "approved"}

// ReservedSQL is countPlacements over reservedFreeSlotsWhere({ surface, targetType, targetId }) (the
// replica), and with waiver set, over teamWaivedWhere / eventWaivedWhere of it (the `data` JSON path
// filter: its key is bound).
func ReservedSQL(surface, targetType string, targetID int, waiver string) (string, []any) {
	b := &builder{}
	sql := `select count(*) as "count" from "Placement" where "surface" = ` + b.arg(surface) +
		` and "targetType" = ` + b.arg(targetType) + ` and "targetId" = ` + b.arg(targetID) +
		` and "free" = ` + b.arg(true) + ` and "status" in (` + b.arg(freeSlotHoldingStatuses[0]) + `, ` +
		b.arg(freeSlotHoldingStatuses[1]) + `)`
	if waiver != "" {
		sql += ` and "data"->>` + b.arg("waiver") + ` = ` + b.arg(waiver)
	}
	return sql, b.args
}

// ErrNoRow is QueryRow's answer for a statement returning no row (never a fallback: each caller decides
// what no row means).
var ErrNoRow = errors.New("placement: no row")

// QueryRow runs a statement and scans its first row.
func QueryRow(ctx context.Context, q Querier, sql string, args []any, dest ...any) error {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return ErrNoRow
	}
	if err := rows.Scan(dest...); err != nil {
		return err
	}
	rows.Close()
	return rows.Err()
}

// SpaceRow is one PlacementSpace row: settings as the column's JSON text (nil: SQL NULL).
type SpaceRow struct {
	Mode             string
	Price, FreeSlots *int
	Settings         []byte
}

// SpaceRows reads the levels' rows on q, keyed by entityType (rows.find(entityType): the first row of a
// type; the triple is unique, so the only one).
func SpaceRows(ctx context.Context, q Querier, surface string, levels []Level) (map[string]SpaceRow, error) {
	sql, args := SpacesSQL(surface, levels)
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]SpaceRow{}
	for rows.Next() {
		var (
			entity string
			r      SpaceRow
			p, f   *int32
		)
		if err := rows.Scan(&entity, &r.Mode, &p, &f, &r.Settings); err != nil {
			return nil, err
		}
		if p != nil {
			v := int(*p)
			r.Price = &v
		}
		if f != nil {
			v := int(*f)
			r.FreeSlots = &v
		}
		if _, seen := out[entity]; !seen {
			out[entity] = r
		}
	}
	return out, rows.Err()
}

// ReadConfig is getPlacementConfig's read for surface on q (the replica): the KeyValue row's value
// parsed (no row, or a JSON null, is every default). A failed read is an error here, where Node reads
// every default: the caller hands it back rather than answer with defaults a working read might not.
func ReadConfig(ctx context.Context, q Querier, surface string) (Config, error) {
	var (
		raw []byte
		key string
	)
	err := QueryRow(ctx, q, ConfigSQL, []any{ConfigKey}, &key, &raw)
	if err != nil && !errors.Is(err, ErrNoRow) {
		return Config{}, err
	}
	if string(raw) == "null" {
		raw = nil
	}
	return ParseConfig(raw, surface), nil
}

// ReadScore is getUserPlacementScore on q (the replica): the score, 0 for no row or a null one
// (`scoreRow[0]?.score ?? 0`).
func ReadScore(ctx context.Context, q Querier, userID int) (int, error) {
	var s *int32
	err := QueryRow(ctx, q, ScoreSQL, []any{userID}, &s)
	if err != nil && !errors.Is(err, ErrNoRow) {
		return 0, err
	}
	if s == nil {
		return 0, nil
	}
	return int(*s), nil
}

// OwnerCapTiers is the tiers placementPriceRange's tier may be: getCapTierViaKysely's rows (q: the
// primary) through CapTiers. A row of another column count is ErrProductMetadata.
func OwnerCapTiers(ctx context.Context, q Querier, ownerID int, tierKey string) ([]string, error) {
	sql, args := SubscriptionsSQL(ownerID)
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var subs []SubscriptionRow
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		if len(vals) != 23 {
			return nil, ErrProductMetadata
		}
		status, _ := vals[1].(string)
		subs = append(subs, SubscriptionRow{Status: status, Metadata: vals[9], ProductMetadata: vals[14]})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return CapTiers(subs, tierKey)
}

// ReservedFreeSlots is displayedReservedFreeSlots on q (the replica): countFreeTier over
// reservedFreeSlotsWhere, net of team- and event-waived rows, read in sequence and skipped past an empty
// base count.
func ReservedFreeSlots(ctx context.Context, q Querier, surface, targetType string, targetID int) (int, error) {
	count := func(waiver string) (int, error) {
		sql, args := ReservedSQL(surface, targetType, targetID, waiver)
		var n int64
		if err := QueryRow(ctx, q, sql, args, &n); err != nil {
			return 0, err
		}
		return int(n), nil
	}
	all, err := count("")
	if err != nil || all == 0 {
		return 0, err
	}
	team, err := count("team")
	if err != nil {
		return 0, err
	}
	event, err := count("event")
	if err != nil {
		return 0, err
	}
	return all - team - event, nil
}
