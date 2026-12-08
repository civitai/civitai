// Package engagedmodels answers `user.getEngagedModelsByIds` (getUserEngagedModelsByIds,
// src/server/services/user.service.ts): for a bounded set of model ids already on screen, which of them
// the signed-in viewer has engaged with, keyed by engagement type, plus the ones the viewer recommended
// in a resource review. It reads the replica with Node's two statements (listModelEngagements and
// listUserRecommendedReviews, @civitai/db-queries, as Kysely compiles them) and writes nothing. Node
// keeps no cache for this procedure. DESIGN.md §33.
package engagedmodels

import (
	"context"
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is getEngagedModelsByIdsSchema's `.max(200)` (src/server/schema/user.schema.ts); its `.min(1)`
// is the other bound.
const MaxIDs = 200

// Hand-back reasons of this package (the route's own are in internal/server/engagedmodels.go).
const (
	// ReasonID: an id that is not an int4 (a fraction, or out of the int4 range). The schema takes any
	// finite number and Kysely binds it as it is, so Postgres refuses the statement and Node answers a
	// 500; this port binds int4 ids only.
	ReasonID = "engaged-models-id"
	// ReasonType: an engagement row whose `type` is not one of ModelEngagementType's values. Node would
	// key the answer by it as it is; a name JS orders or treats otherwise (an integer-like one,
	// `Recommended`, `__proto__`) is not modelled.
	ReasonType = "engaged-models-type"
)

// Types are ModelEngagementType's values (packages/civitai-db-schema/prisma/schema.full.prisma).
var Types = map[string]bool{"Favorite": true, "Hide": true, "Mute": true, "Notify": true}

// Querier runs one statement on the replica (the pool Node's kyselyRead reads).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Unprepared runs every statement q is given as an unnamed statement (pgx.QueryExecModeExec), which the
// driver does not keep. Each id count is its own statement text (one placeholder per id, up to 200 per
// statement), and kept in the per-connection statement cache those texts would push out the statements
// of every other route sharing the pool.
func Unprepared(q Querier) Querier { return unprepared{q} }

type unprepared struct{ q Querier }

func (u unprepared) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	return u.q.Query(ctx, sql, append([]any{pgx.QueryExecModeExec}, args...)...)
}

// Deps are what Serve reads.
type Deps struct {
	// Replica answers the two statements.
	Replica Querier
}

var errInvalid = fallback.New("input-invalid")

// inputKeys is getEngagedModelsByIdsSchema's one key; `authed` is the key the web client adds to a
// signed-in browser's input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"modelIds": true, "authed": true}

// ParseInput reads the input getEngagedModelsByIdsSchema accepts (raw is trpc.ParseInput's, numbers as
// json.Number) and returns `modelIds` as sent, duplicates and order kept. Handed back:
//
//   - `input-unknown-key`: a key other than `modelIds` and `authed` (zod strips it; the client never
//     sends one);
//   - `input-invalid`: `modelIds` absent, not an array, empty or longer than MaxIDs, or holding an
//     element that is not a finite JSON number (the schema's 400);
//   - ReasonID: an id that is not an int4 (Node's statement fails on it).
func ParseInput(raw map[string]any) ([]int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return nil, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["modelIds"].([]any)
	if !ok || len(list) < 1 || len(list) > MaxIDs {
		return nil, errInvalid
	}
	ids := make([]int, len(list))
	bad := false
	for i, v := range list {
		f, ok := number(v)
		if !ok {
			return nil, errInvalid
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			bad = true
			continue
		}
		ids[i] = int(f)
	}
	if bad {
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

// marks is Kysely's `in` list for n values starting at `$first`: `$first, $first+1, ...`.
func marks(first, n int) string {
	m := make([]string, n)
	for i := range m {
		m[i] = "$" + strconv.Itoa(first+i)
	}
	return strings.Join(m, ", ")
}

// EngagementSQL is listModelEngagements' statement as Kysely compiles it (packages/civitai-db-queries/
// src/model.db.ts): the viewer's id, then one `$n` per id, duplicates kept. No ORDER BY, as Node's.
func EngagementSQL(userID int, ids []int) (string, []any) {
	args := make([]any, 0, len(ids)+1)
	args = append(args, userID)
	for _, id := range ids {
		args = append(args, id)
	}
	return `select "modelId", "type" from "ModelEngagement" where "userId" = $1 and "modelId" in (` + marks(2, len(ids)) + `)`, args
}

// ReviewSQL is listUserRecommendedReviews' statement for `{ userId, recommended: true, modelIds }` as
// Kysely compiles it (packages/civitai-db-queries/src/hot-reads-6.db.ts): the viewer's id, `true`, then
// one `$n` per id. No ORDER BY, as Node's.
func ReviewSQL(userID int, ids []int) (string, []any) {
	args := make([]any, 0, len(ids)+2)
	args = append(args, userID, true)
	for _, id := range ids {
		args = append(args, id)
	}
	return `select "ResourceReview"."modelId", "ResourceReview"."modelVersionId" from "ResourceReview" where "ResourceReview"."userId" = $1 and "ResourceReview"."recommended" = $2 and "ResourceReview"."modelId" in (` + marks(3, len(ids)) + `)`, args
}

// Serve answers getUserEngagedModelsByIds({ id: userID, modelIds: ids }): `{ [type]: modelId[] }` with
// one key per engagement type the rows hold, in the order the rows first name it, each list in row
// order, then `Recommended`, the recommended reviews' model ids in row order (a model reviewed under two
// versions is there twice), always present. Both statements run (concurrently, as Node's Promise.all);
// either failing is an error, as Node's is a 500. Handed back: ReasonType.
func Serve(ctx context.Context, d *Deps, userID int, ids []int) (superjson.Object, error) {
	type reviews struct {
		ids []any
		err error
	}
	rc := make(chan reviews, 1)
	go func() {
		r, err := recommended(ctx, d.Replica, userID, ids)
		rc <- reviews{r, err}
	}()
	out, err := engagements(ctx, d.Replica, userID, ids)
	rev := <-rc
	if err != nil {
		return nil, err
	}
	if rev.err != nil {
		return nil, rev.err
	}
	return append(out, superjson.Field{Key: "Recommended", Val: rev.ids}), nil
}

// engagements is the reduce over listModelEngagements' rows: a key per type in first-seen order.
func engagements(ctx context.Context, q Querier, userID int, ids []int) (superjson.Object, error) {
	sql, args := EngagementSQL(userID, ids)
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := superjson.Object{}
	at := map[string]int{}
	for rows.Next() {
		var (
			modelID int
			typ     string
		)
		if err := rows.Scan(&modelID, &typ); err != nil {
			return nil, err
		}
		if !Types[typ] {
			return nil, fallback.Newf(ReasonType, "%q", typ)
		}
		i, ok := at[typ]
		if !ok {
			i = len(out)
			at[typ] = i
			out = append(out, superjson.Field{Key: typ, Val: []any{}})
		}
		out[i].Val = append(out[i].Val.([]any), float64(modelID))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// recommended is listUserRecommendedReviews' model ids in row order (`.filter(isDefined)` drops none:
// the column is NOT NULL).
func recommended(ctx context.Context, q Querier, userID int, ids []int) ([]any, error) {
	sql, args := ReviewSQL(userID, ids)
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []any{}
	for rows.Next() {
		var modelID, versionID int
		if err := rows.Scan(&modelID, &versionID); err != nil {
			return nil, err
		}
		out = append(out, float64(modelID))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
