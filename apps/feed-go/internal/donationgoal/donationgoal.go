// Package donationgoal answers `modelVersion.donationGoal` (modelVersionDonationGoalHandler,
// src/server/controllers/model-version.controller.ts, and modelVersionDonationGoal,
// src/server/services/model-version.service.ts) for a signed-in viewer who neither owns the version's
// model nor moderates: the version's public donation goal, or null. It reads the visibility row the
// handler's gate reads, the public donation-goal cache entry Node reads (and, for an id that cache does
// not hold, the replica with the cache's own lookup statements), and, only when that entry holds a goal,
// the paid-access entry, the goal owner's settings and their creator-membership entry. It writes nothing:
// a miss looked up here is not written back. DESIGN.md §34.
package donationgoal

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

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The cache keys this package reads (packages/civitai-redis/src/client.ts), each `${key}:${id}` behind
// the deployment's key prefix.
const (
	// KeyGoals is modelVersionPublicDonationGoalsCache's key (src/server/redis/caches.ts): idKey
	// `modelVersionId`, `{ modelVersionId, goal, cachedAt }`, ttl an hour, no stale-while-revalidate,
	// cacheNotFound off, no L1.
	KeyGoals = "packed:caches:model-version-public-donation-goals"
	// KeyPaidAccess is paidAccessCache('ModelVersion')'s key (src/server/services/paid-access.service.ts):
	// idKey `entityId`, `{ entityId, ownerId, endsAtMs, timeframeDays, terms, sales, cachedAt }`, or a
	// `{ entityId, notFound: true }` marker for a version with no gate. No stale-while-revalidate, no L1.
	KeyPaidAccess = "packed:caches:paid-access:ModelVersion"
	// KeyMembership is getValidCreatorMembershipMap's per-user boolean (creator-membership.service.ts).
	KeyMembership = "packed:caches:creator-membership-valid"
	// lagKey is db-lag-helpers' lagKey('modelVersion', id) prefix.
	lagKey = "lag-helper:modelVersion"
)

// Hand-back reasons of this package (the route's own are in internal/server/donationgoal.go).
const (
	// ReasonID: an id that is not a positive int4. The schema takes any number; Node then binds it in
	// its reads, which this port does for positive int4 ids only.
	ReasonID = "donation-goal-id"
	// ReasonLag: the version carries the lag flag a recent write set, so Node's gate reads the primary
	// (getDbWithoutLag); this port reads the replica only.
	ReasonLag = "donation-goal-lag"
	// ReasonNotFound: the version is missing, or this viewer may not see it (not a published version of
	// a published model released by now, or a `poi` model): Node answers NOT_FOUND.
	ReasonNotFound = "donation-goal-not-found"
	// ReasonOwner: the viewer owns the version's model, so Node answers the privileged variant
	// (getOwnerDonationGoals: inactive goals too, no display filter), not modelled.
	ReasonOwner = "donation-goal-owner"
	// ReasonPrivate: a Private model or version, which the gate admits only on an access grant
	// (hasEntityAccess), not modelled.
	ReasonPrivate = "donation-goal-private"
	// ReasonCacheID: an entry whose id member is not the id it is filed under. Node keys the entries it
	// read by that member (createCachedObject's fetch), so such an entry stands for another id, or none.
	ReasonCacheID = "donation-goal-cache-id"
	// ReasonCacheValue: an entry this port does not read as Node does: a notFound marker in the goal
	// cache (Node then answers NOT_FOUND), a goal not of the shape the lookup writes, a paid-access
	// `endsAtMs` that is neither null nor a finite number.
	ReasonCacheValue = "donation-goal-cache-value"
	// ReasonReplicaMiss: the lookup's existence read finds no version on the replica; Node reads the
	// primary next.
	ReasonReplicaMiss = "donation-goal-replica-miss"
	// ReasonManyGoals: the lookup finds more than one active goal for the version. Node keeps the first
	// row of an unordered read, which this port cannot reproduce.
	ReasonManyGoals = "donation-goal-many-goals"
	// ReasonMembershipMiss: the goal's owner opted out of showing goals, and their membership entry is
	// absent, unreadable or failed to read: Node then reads their subscriptions, not modelled.
	ReasonMembershipMiss = "donation-goal-membership-miss"
	// ReasonValue: an answer value superjson writes otherwise than the writer here.
	ReasonValue = "donation-goal-value"
)

// Querier runs one statement on the replica (the pool Node's dbRead and kyselyRead read).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	// Cache is the cache cluster (and the deployment's key prefix) holding the three entries and the
	// lag flag; never written here.
	Cache *hydrate.PackedReader
	// Replica answers the visibility read, the goal cache's lookup and the reads behind a goal.
	Replica Querier
}

var errInvalid = fallback.New("input-invalid")

// inputKeys is getByIdSchema's one key; `authed` is the key the web client adds to a signed-in browser's
// input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"id": true, "authed": true}

// ParseInput reads the input getByIdSchema accepts (raw is trpc.ParseInput's, numbers as json.Number)
// and returns `id`. Handed back:
//
//   - `input-unknown-key`: a key other than `id` and `authed` (zod strips it; the client never sends one);
//   - `input-invalid`: `id` absent or not a finite JSON number (the schema's 400);
//   - ReasonID: an id that is not a positive int4.
func ParseInput(raw map[string]any) (int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return 0, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	n, ok := raw["id"].(json.Number)
	if !ok {
		return 0, errInvalid
	}
	f, err := strconv.ParseFloat(string(n), 64)
	if err != nil || math.IsInf(f, 0) || math.IsNaN(f) {
		return 0, errInvalid
	}
	if f != math.Trunc(f) || f < 1 || f > math.MaxInt32 {
		return 0, fallback.New(ReasonID)
	}
	return int(f), nil
}

// Serve answers modelVersionDonationGoal(id) for viewerID, a signed-in viewer who is not a moderator, at
// now: the goal object, or nil (JSON null).
//
//  1. The version's lag flag, its public goal entry and its paid-access entry are read in one pipeline.
//     A flag set is ReasonLag (a failed flag read is no flag, as Node's guard fails open).
//  2. The gate's visibility row (VisibilitySQL): missing or not visible to this viewer is ReasonNotFound,
//     the model's owner ReasonOwner, a Private model or version ReasonPrivate.
//  3. The goal: the entry's `goal` (null or absent: no goal), else, for a miss (no key, a debounce
//     marker, an unreadable value, a failed read), the cache's lookup on the replica, not written back.
//  4. No goal is nil. Otherwise the goal shows only while the version's timed gate is live
//     (isTimedGateActive over the paid-access entry, or its row for a miss) and its owner has not hidden
//     goals while holding a valid creator membership.
//
// A failed statement is an error.
func Serve(ctx context.Context, d *Deps, id, viewerID int, now time.Time) (any, error) {
	got := d.read(ctx, id)
	if got.lagged {
		return nil, fallback.New(ReasonLag)
	}
	v, err := visibility(ctx, d.Replica, id)
	if err != nil {
		return nil, err
	}
	if v == nil {
		return nil, fallback.New(ReasonNotFound)
	}
	if v.ownerID == viewerID {
		return nil, fallback.New(ReasonOwner)
	}
	if !v.visible(now) {
		return nil, fallback.New(ReasonNotFound)
	}
	if v.private() {
		return nil, fallback.New(ReasonPrivate)
	}
	goal, err := goalFromEntry(got.goal, id)
	if errors.Is(err, errMiss) {
		goal, err = lookup(ctx, d.Replica, id)
	}
	if err != nil || goal == nil {
		return nil, err
	}
	live, err := gateLive(ctx, d.Replica, got.paid, id, now)
	if err != nil || !live {
		return nil, err
	}
	owner, _ := goal.Get("userId")
	hidden, err := d.hidden(ctx, int(owner.(float64)))
	if err != nil || hidden {
		return nil, err
	}
	w, err := jspack.Wire(goal)
	if err != nil {
		return nil, fallback.Newf(ReasonValue, "%s", err.Error())
	}
	return w.(superjson.Object), nil
}

// reads are the pipeline's answers: the lag flag, and each entry's raw reply.
type reads struct {
	lagged bool
	goal   *redis.StringCmd
	paid   *redis.StringCmd
}

// read sends the lag flag's GET and the two entries' GETs in one pipeline.
func (d *Deps) read(ctx context.Context, id int) reads {
	var lag, goal, paid *redis.StringCmd
	sid := strconv.Itoa(id)
	_, _ = d.Cache.Redis.Pipelined(ctx, func(p redis.Pipeliner) error {
		lag = p.Get(ctx, d.Cache.Prefix+lagKey+":"+sid)
		goal = p.Get(ctx, d.Cache.Prefix+KeyGoals+":"+sid)
		paid = p.Get(ctx, d.Cache.Prefix+KeyPaidAccess+":"+sid)
		return nil
	})
	s, err := lag.Result()
	return reads{lagged: err == nil && s != "", goal: goal, paid: paid}
}

// errMiss is an entry createCachedObject's fetch looks up: no key, a value msgpackr cannot read or that is
// not an object, a `{ debounce: true }` marker, or a failed read (the fetch's degraded path).
var errMiss = errors.New("cache miss")

// entry decodes one reply: the object it holds, or errMiss.
func entry(cmd *redis.StringCmd) (jspack.Obj, error) {
	b, err := cmd.Bytes()
	if err != nil || len(b) == 0 {
		return nil, errMiss
	}
	v, err := jspack.Decode(b)
	if err != nil {
		return nil, errMiss
	}
	o, ok := v.(jspack.Obj)
	if !ok {
		return nil, errMiss
	}
	if m, _ := o.Get("debounce"); jspack.Truthy(m) {
		return nil, errMiss
	}
	return o, nil
}

// filedUnder checks that o's idKey member is the number id (ReasonCacheID otherwise).
func filedUnder(o jspack.Obj, idKey string, id int) error {
	m, _ := o.Get(idKey)
	if f, ok := m.(float64); !ok || f != float64(id) {
		return fallback.Newf(ReasonCacheID, "%s %v under %d", idKey, m, id)
	}
	return nil
}

// goalFromEntry is the goal the public entry holds (nil for none), errMiss for a miss.
func goalFromEntry(cmd *redis.StringCmd, id int) (jspack.Obj, error) {
	o, err := entry(cmd)
	if err != nil {
		return nil, err
	}
	if err := filedUnder(o, "modelVersionId", id); err != nil {
		return nil, err
	}
	if m, _ := o.Get("notFound"); jspack.Truthy(m) {
		return nil, fallback.New(ReasonCacheValue)
	}
	g, _ := o.Get("goal")
	if g == nil {
		return nil, nil
	}
	goal, ok := g.(jspack.Obj)
	if !ok || !goalShape(goal) {
		return nil, fallback.Newf(ReasonCacheValue, "goal %v", g)
	}
	return goal, nil
}

// goalMembers are the members of a cached goal: the lookup's row less entityId, then the summed total.
var goalMembers = map[string]func(any) bool{
	"id":          isInt,
	"goalAmount":  isInt,
	"title":       func(v any) bool { _, ok := v.(string); return ok },
	"active":      func(v any) bool { _, ok := v.(bool); return ok },
	"userId":      isInt,
	"createdAt":   func(v any) bool { _, ok := v.(time.Time); return ok },
	"description": func(v any) bool { _, ok := v.(string); return ok || v == nil },
	"total":       isInt,
}

// goalShape reports whether g holds exactly goalMembers, each of its type.
func goalShape(g jspack.Obj) bool {
	if len(g) != len(goalMembers) {
		return false
	}
	for _, kv := range g {
		ok := goalMembers[kv.K]
		if ok == nil || !ok(kv.V) {
			return false
		}
	}
	return true
}

func isInt(v any) bool {
	f, ok := v.(float64)
	return ok && f == math.Trunc(f) && math.Abs(f) <= math.MaxInt32
}

// VisibilitySQL reads what filterViewableModelVersions reads of one version (modelVersionVisibilitySelect:
// the version's status, publishedAt and availability, its model's owner, status, availability and poi).
const VisibilitySQL = `SELECT mv.status::text, mv."publishedAt", mv.availability::text,
  m."userId", m.status::text, m.availability::text, m.poi
FROM "ModelVersion" mv
JOIN "Model" m ON m.id = mv."modelId"
WHERE mv.id = $1`

// version is the visibility row.
type version struct {
	status, availability           string
	publishedAt                    *time.Time
	ownerID                        int
	modelStatus, modelAvailability string
	poi                            bool
}

// visibility reads id's visibility row; nil when there is none.
func visibility(ctx context.Context, q Querier, id int) (*version, error) {
	rows, err := q.Query(ctx, VisibilitySQL, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, rows.Err()
	}
	var v version
	var poi *bool
	if err := rows.Scan(&v.status, &v.publishedAt, &v.availability, &v.ownerID, &v.modelStatus, &v.modelAvailability, &poi); err != nil {
		return nil, err
	}
	v.poi = poi != nil && *poi
	return &v, rows.Err()
}

// visible is canViewModelVersionStatus and canViewPoiModel for a viewer who is neither the owner nor a
// moderator: a published version of a published model whose release time has passed, on a model not
// flagged `poi`.
func (v *version) visible(now time.Time) bool {
	return v.modelStatus == "Published" && v.status == "Published" &&
		(v.publishedAt == nil || !v.publishedAt.After(now)) && !v.poi
}

// private is filterViewableModelVersions' isPrivate.
func (v *version) private() bool {
	return v.modelAvailability == "Private" || v.availability == "Private"
}

// ExistsSQL is listExistingModelVersionIds' statement as kysely compiles it for ids.
func ExistsSQL(ids []int) (string, []any) {
	marks, args := placeholders(ids, 1)
	return `select "ModelVersion"."id" from "ModelVersion" where "ModelVersion"."id" in (` + marks + `)`, args
}

// GoalsSQL is listActiveModelVersionDonationGoals' statement as kysely compiles it for ids.
func GoalsSQL(ids []int) (string, []any) {
	marks, args := placeholders(ids, 2)
	return `select "DonationGoal"."id", "DonationGoal"."goalAmount", "DonationGoal"."title", ` +
			`"DonationGoal"."active", "DonationGoal"."userId", "DonationGoal"."createdAt", ` +
			`"DonationGoal"."description", "DonationGoal"."entityId" from "DonationGoal" ` +
			`where "DonationGoal"."entityType" = $1 and "DonationGoal"."entityId" in (` + marks + `) ` +
			`and "DonationGoal"."active" = $` + strconv.Itoa(len(ids)+2),
		append(append([]any{"ModelVersion"}, args...), true)
}

// TotalsSQL is publicDonationGoalsLookupFn's SUM as Prisma.sql builds it for goal ids (Prisma.join), byte
// for byte (the golden test holds it).
func TotalsSQL(goalIDs []int) (string, []any) {
	marks, args := placeholders(goalIDs, 1)
	return `
      SELECT
        "donationGoalId",
        SUM("amount")::int as total
      FROM "Donation"
      WHERE "donationGoalId" IN (` + strings.ReplaceAll(marks, ", ", ",") + `)
      GROUP BY "donationGoalId"
    `, args
}

// placeholders is `$from, $from+1, …` (kysely's spelling) for ids, and ids as arguments.
func placeholders(ids []int, from int) (string, []any) {
	marks := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		marks[i] = "$" + strconv.Itoa(from+i)
		args[i] = id
	}
	return strings.Join(marks, ", "), args
}

// lookup is publicDonationGoalsLookupFn over one id on the replica: the version's existence
// (ReasonReplicaMiss when the replica has none: Node reads the primary next), its active goals (none:
// nil; more than one: ReasonManyGoals), and that goal's summed donations (0 with none), as
// `{ ...goal without entityId, total }`.
func lookup(ctx context.Context, q Querier, id int) (jspack.Obj, error) {
	sql, args := ExistsSQL([]int{id})
	found, err := count(ctx, q, sql, args)
	if err != nil {
		return nil, err
	}
	if found == 0 {
		return nil, fallback.New(ReasonReplicaMiss)
	}
	sql, args = GoalsSQL([]int{id})
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	var goals []jspack.Obj
	var goalIDs []int
	for rows.Next() {
		var (
			gid, amount, userID int
			title               string
			active              bool
			createdAt           time.Time
			description         *string
			entityID            *int
		)
		if err := rows.Scan(&gid, &amount, &title, &active, &userID, &createdAt, &description, &entityID); err != nil {
			rows.Close()
			return nil, err
		}
		var desc any
		if description != nil {
			desc = *description
		}
		goals = append(goals, jspack.O("id", float64(gid), "goalAmount", float64(amount), "title", title,
			"active", active, "userId", float64(userID), "createdAt", createdAt.UTC(), "description", desc))
		goalIDs = append(goalIDs, gid)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	switch {
	case len(goals) == 0:
		return nil, nil
	case len(goals) > 1:
		return nil, fallback.Newf(ReasonManyGoals, "%d active goals", len(goals))
	}
	sql, args = TotalsSQL(goalIDs)
	rows, err = q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	total := 0
	for rows.Next() {
		var gid, sum int
		if err := rows.Scan(&gid, &sum); err != nil {
			return nil, err
		}
		if gid == goalIDs[0] {
			total = sum
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return append(goals[0], jspack.KV{K: "total", V: float64(total)}), nil
}

// count is the number of rows sql answers.
func count(ctx context.Context, q Querier, sql string, args []any) (int, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		n++
	}
	return n, rows.Err()
}

// PaidAccessSQL reads the one column of a version's PaidAccess row isTimedGateActive reads (Node's
// lookup, a findMany over the row, reads it on the replica too).
const PaidAccessSQL = `SELECT "endsAt" FROM "PaidAccess" WHERE "entityType" = 'ModelVersion' AND "entityId" = $1`

// gateLive is isTimedGateActive(paidAccess[id], now): the gate has an end, and it is after now. The
// cached entry decides (a notFound marker: no gate), else the row (none: no gate).
func gateLive(ctx context.Context, q Querier, cmd *redis.StringCmd, id int, now time.Time) (bool, error) {
	o, err := entry(cmd)
	if err == nil {
		if err := filedUnder(o, "entityId", id); err != nil {
			return false, err
		}
		if m, _ := o.Get("notFound"); jspack.Truthy(m) {
			return false, nil
		}
		ends, _ := o.Get("endsAtMs")
		if ends == nil {
			return false, nil
		}
		f, ok := ends.(float64)
		if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
			return false, fallback.Newf(ReasonCacheValue, "endsAtMs %v", ends)
		}
		// new Date(endsAtMs) truncates a fraction; `endsAt > now` compares the milliseconds.
		return math.Trunc(f) > float64(now.UnixMilli()), nil
	}
	rows, err := q.Query(ctx, PaidAccessSQL, id)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	live := false
	for rows.Next() {
		var ends *time.Time
		if err := rows.Scan(&ends); err != nil {
			return false, err
		}
		live = ends != nil && ends.UnixMilli() > now.UnixMilli()
	}
	return live, rows.Err()
}

// SettingsSQL reads the goal owner's settings (getHiddenGoalOwnerIds' findMany, on the replica).
const SettingsSQL = `SELECT settings FROM "User" WHERE id = $1`

// hidden is getHiddenGoalOwnerIds over the goal's owner: their settings' `hideDonationGoals` truthy (as
// JS reads it), and their creator membership valid per its cache entry. An opted-out owner whose entry is
// not a boolean is ReasonMembershipMiss.
func (d *Deps) hidden(ctx context.Context, ownerID int) (bool, error) {
	rows, err := d.Replica.Query(ctx, SettingsSQL, ownerID)
	if err != nil {
		return false, err
	}
	optedOut := false
	for rows.Next() {
		var settings []byte
		if err := rows.Scan(&settings); err != nil {
			rows.Close()
			return false, err
		}
		optedOut = hidesGoals(settings)
	}
	rows.Close()
	if err := rows.Err(); err != nil || !optedOut {
		return false, err
	}
	b, err := d.Cache.Redis.Get(ctx, d.Cache.Prefix+KeyMembership+":"+strconv.Itoa(ownerID)).Bytes()
	if err != nil {
		return false, fallback.New(ReasonMembershipMiss)
	}
	v, err := jspack.Decode(b)
	member, ok := v.(bool)
	if err != nil || !ok {
		return false, fallback.New(ReasonMembershipMiss)
	}
	return member, nil
}

// hidesGoals is `settings?.hideDonationGoals` as a JS condition: settings JSON (nil for SQL NULL) whose
// object holds a truthy `hideDonationGoals`. Anything that is not an object reads as no opt-out.
func hidesGoals(settings []byte) bool {
	if settings == nil {
		return false
	}
	v, err := jspack.FromJSON(string(settings))
	if err != nil {
		return false
	}
	o, ok := v.(jspack.Obj)
	if !ok {
		return false
	}
	h, _ := o.Get("hideDonationGoals")
	return jspack.Truthy(h)
}
