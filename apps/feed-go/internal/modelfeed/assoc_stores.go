package modelfeed

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// assocTarget is one ModelAssociations row as listModelAssociationTargets reads it.
type assocTarget struct {
	ToModelID   *int
	ToArticleID *int
}

// sourceModel is getModelPoiAndOwner (packages/civitai-db-queries/src/hot-reads-6.db.ts), the read of
// the `model.*` visibility middleware (modelVisibleToViewer, model.router.ts): found is false for an
// id with no row.
func sourceModel(ctx context.Context, db Querier, id int) (poi bool, ownerID int, found bool, err error) {
	rows, err := db.Query(ctx, `SELECT "poi", "userId" FROM "Model" WHERE "id" = $1 LIMIT 1`, id)
	if err != nil {
		return false, 0, false, err
	}
	defer rows.Close()
	if rows.Next() {
		if err := rows.Scan(&poi, &ownerID); err != nil {
			return false, 0, false, err
		}
		found = true
	}
	return poi, ownerID, found, rows.Err()
}

// associationTargets is listModelAssociationTargets: the source model's associations of one type,
// ordered by `index` only (as the Kysely read orders them; ties are the database's order, as Node's).
func associationTargets(ctx context.Context, db Querier, fromID int, typ string) ([]assocTarget, error) {
	rows, err := db.Query(ctx, `SELECT "toModelId", "toArticleId" FROM "ModelAssociations"
		WHERE "fromModelId" = $1 AND "type" = $2::"AssociationType"
		ORDER BY "index" ASC`, fromID, typ)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []assocTarget
	for rows.Next() {
		var t assocTarget
		if err := rows.Scan(&t.ToModelID, &t.ToArticleID); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// approvedModelPromotions counts liveApprovedPromotions({ surface: 'modelPromotion', modelId }): the
// approved model-card runs on the source model resolved within the longest run. `since` is bound as a
// UTC wall-clock literal, as Prisma compares its timestamp(3) columns.
func approvedModelPromotions(ctx context.Context, db Querier, modelID int, since time.Time) (int, error) {
	rows, err := db.Query(ctx, `SELECT count(*) FROM "Placement"
		WHERE "surface" = 'modelPromotion' AND "targetType" = 'model' AND "targetId" = $1
		  AND "status" = 'approved' AND "resolvedAt" > $2::timestamp`, modelID, since.UTC().Format("2006-01-02T15:04:05.000"))
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	n := 0
	if rows.Next() {
		if err := rows.Scan(&n); err != nil {
			return 0, err
		}
	}
	return n, rows.Err()
}

// HiddenPrefs reads the viewer's hidden and blocked users (implemented by *PackedHiddenPrefs).
type HiddenPrefs interface {
	// HiddenUserIDs is the ids of HiddenUsers, BlockedByUsers and BlockedUsers.getCached({ userId })
	// (src/server/services/user-preferences.service.ts), in that order with duplicates; ok is false
	// when any of the three is not cached (Node then reads the database and writes the field).
	HiddenUserIDs(ctx context.Context, userID int) (ids []int, ok bool, err error)
}

// The three createUserCache fields getAssociatedResourcesCardDataHandler reads, in its order.
var hiddenPrefsFields = []string{"hidden-users-5", "blocked-by-users-2", "blocked-users-2"}

// PackedHiddenPrefs reads the per-user hidden-preferences hash, `packed:user:<id>:hidden-prefs`
// (getUserPrefsHashKey), one msgpackr-packed field per cache. Prefix is the cache key prefix
// (hydrate.PackedReader.Prefix).
type PackedHiddenPrefs struct {
	Redis  redis.UniversalClient
	Prefix string
}

// HiddenUserIDs reads the three fields in one pipeline. A field that is absent, empty or not a
// packed list of `{ id }` entries is a miss (`redis.packed.hGet` answers null for an empty or
// undecodable value, and getCached then refills it); any other Redis error is returned (Node's
// read throws).
func (p *PackedHiddenPrefs) HiddenUserIDs(ctx context.Context, userID int) ([]int, bool, error) {
	hidden, blockedBy, blocked, ok, err := p.Lists(ctx, userID)
	if !ok || err != nil {
		return nil, false, err
	}
	ids := make([]int, 0, len(hidden)+len(blockedBy)+len(blocked))
	ids = append(ids, hidden...)
	ids = append(ids, blockedBy...)
	return append(ids, blocked...), true, nil
}

// Lists is HiddenUserIDs with the three lists apart, for a caller that treats them differently
// (getCommentExcludedUserIds drops the blocked-by list on the viewer's own content): HiddenUsers,
// BlockedByUsers and BlockedUsers.getCached({ userId }), each in its cached order. The same one
// pipeline and the same misses and errors.
func (p *PackedHiddenPrefs) Lists(ctx context.Context, userID int) (hidden, blockedBy, blocked []int, ok bool, err error) {
	key := p.Prefix + "packed:user:" + strconv.Itoa(userID) + ":hidden-prefs"
	cmds := make([]*redis.StringCmd, len(hiddenPrefsFields))
	_, err = p.Redis.Pipelined(ctx, func(pipe redis.Pipeliner) error {
		for i, f := range hiddenPrefsFields {
			cmds[i] = pipe.HGet(ctx, key, f)
		}
		return nil
	})
	if err != nil && !errors.Is(err, redis.Nil) {
		return nil, nil, nil, false, err
	}
	lists := make([][]int, len(cmds))
	for i, cmd := range cmds {
		b, err := cmd.Bytes()
		if errors.Is(err, redis.Nil) || (err == nil && len(b) == 0) {
			return nil, nil, nil, false, nil
		}
		if err != nil {
			return nil, nil, nil, false, err
		}
		list, ok := decodeUserList(b)
		if !ok {
			return nil, nil, nil, false, nil
		}
		lists[i] = list
	}
	return lists[0], lists[1], lists[2], true, nil
}

// BlockedByUserIDs is BlockedByUsers.getCached({ userId }) alone, for amIBlockedByUser (the owner
// block check of a by-id read): the one field, with Lists' misses (absent, empty or not a packed list:
// ok false, Node then reads the database and writes the field) and errors.
func (p *PackedHiddenPrefs) BlockedByUserIDs(ctx context.Context, userID int) ([]int, bool, error) {
	key := p.Prefix + "packed:user:" + strconv.Itoa(userID) + ":hidden-prefs"
	b, err := p.Redis.HGet(ctx, key, hiddenPrefsFields[1]).Bytes()
	if errors.Is(err, redis.Nil) || (err == nil && len(b) == 0) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	list, ok := decodeUserList(b)
	if !ok {
		return nil, false, nil
	}
	return list, true, nil
}

// decodeUserList decodes one field: a list of `{ id, username }` rows.
func decodeUserList(b []byte) ([]int, bool) {
	v, err := hydrate.Unpack(b)
	if err != nil {
		return nil, false
	}
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		row, ok := e.(map[string]any)
		if !ok {
			return nil, false
		}
		id, ok := hydrate.Int(row["id"])
		if !ok {
			return nil, false
		}
		out = append(out, id)
	}
	return out, true
}

// WildcardSetSource reads the Wildcards versions that have a visible System wildcard set
// (implemented by ReplicaWildcardSets).
type WildcardSetSource interface {
	// VisibleSystemWildcardVersions is getVisibleSystemWildcardSetIdsByVersionId
	// (src/server/services/generation/version-generation-state.service.ts) over versionIDs: the ids
	// among them with a System-kind set that is not invalidated, is usable and, with sfwOnly (the
	// green domain), is not nsfw. Never called with no ids (Node then reads nothing).
	VisibleSystemWildcardVersions(ctx context.Context, versionIDs []int, sfwOnly bool) (map[int]bool, error)
}

// ReplicaWildcardSets is WildcardSetSource on the replica (Node's dbRead).
type ReplicaWildcardSets struct {
	DB Querier
}

// wildcardSetsSQL is the findMany's filter (kind System, the ids, isInvalidated false, usable true),
// and wildcardSetsSfwSQL the same with `nsfw = false` (sfwOnly). The version id is unique on the
// table, so a version has at most one set.
const (
	wildcardSetsSQL = `SELECT "modelVersionId" FROM "WildcardSet"
		WHERE "kind" = 'System'::"WildcardSetKind" AND "modelVersionId" = ANY($1::int[])
		  AND "isInvalidated" = false AND "usable" = true`
	wildcardSetsSfwSQL = wildcardSetsSQL + ` AND "nsfw" = false`
)

// VisibleSystemWildcardVersions runs the read once for every id.
func (s *ReplicaWildcardSets) VisibleSystemWildcardVersions(ctx context.Context, versionIDs []int, sfwOnly bool) (map[int]bool, error) {
	q := wildcardSetsSQL
	if sfwOnly {
		q = wildcardSetsSfwSQL
	}
	rows, err := s.DB.Query(ctx, q, versionIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int]bool{}
	for rows.Next() {
		var id *int
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		if id != nil {
			out[*id] = true
		}
	}
	return out, rows.Err()
}
