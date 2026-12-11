package hiddenprefs

import (
	"context"
	"math"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/errgroup"
	"golang.org/x/sync/singleflight"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// The fills (Deps.FillMisses): each field's createUserCache callback (src/server/services/
// user-preferences.service.ts), the query Node runs when getAllHiddenForUsersCached finds the field
// missing, read into the values the callback returns (ints as JS numbers, objects in the query's
// column order). The findMany callbacks are written as the SQL Prisma sends for them (no ORDER BY, as
// Node's has none); the $queryRaw callbacks as they are written there.
const (
	// HiddenTags: dbRead.$queryRaw, `{ id, name }[]`.
	sqlHiddenTags = `SELECT t.id, t.name FROM "TagEngagement" te JOIN "Tag" t ON t.id = te."tagId" ` +
		`WHERE te."userId" = $1 AND te.type = 'Hide'::"TagEngagementType"`
	// HiddenImages: dbRead.imageEngagement.findMany({ where: { userId, type: Hide }, select: { imageId } })
	// .map(x => x.imageId).
	sqlHiddenImages = `SELECT "imageId" FROM "ImageEngagement" WHERE "userId" = $1 AND "type" = 'Hide'::"ImageEngagementType"`
	// HiddenModels: dbRead.modelEngagement.findMany(...).map(x => x.modelId).
	sqlHiddenModels = `SELECT "modelId" FROM "ModelEngagement" WHERE "userId" = $1 AND "type" = 'Hide'::"ModelEngagementType"`
	// HiddenModel3Ds: dbRead.model3DEngagement.findMany(...).map(x => x.model3dId).
	sqlHiddenModel3Ds = `SELECT "model3dId" FROM "Model3DEngagement" WHERE "userId" = $1 AND "type" = 'Hide'::"Model3DEngagementType"`
	// HiddenUsers: dbRead.$queryRaw, `{ id, username }[]`, newest first.
	sqlHiddenUsers = `SELECT ue."targetUserId" "id", u."username" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."targetUserId" ` +
		`WHERE ue."userId" = $1 AND ue.type = 'Hide'::"UserEngagementType" ORDER BY ue."createdAt" DESC`
	// BlockedUsers: dbWrite.$queryRaw, `{ id, username }[]`.
	sqlBlockedUsers = `SELECT ue."targetUserId" "id", u."username" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."targetUserId" ` +
		`WHERE ue."userId" = $1 AND ue.type = 'Block'::"UserEngagementType"`
	// BlockedByUsers: dbWrite.$queryRaw, `{ id, username }[]`.
	sqlBlockedByUsers = `SELECT ue."userId" "id", u."username" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."userId" ` +
		`WHERE ue."targetUserId" = $1 AND ue.type = 'Block'::"UserEngagementType"`
	// ImplicitHiddenImages (getVotedHideImages): dbRead.tagsOnImageVote.findMany({ where: { userId,
	// tagId: { in: allHidden }, vote: { gt: 0 }, applied: false }, select: { imageId, tagId } }).
	sqlImplicitImages = `SELECT "imageId", "tagId" FROM "TagsOnImageVote" ` +
		`WHERE "userId" = $1 AND "tagId" = ANY($2) AND "vote" > 0 AND "applied" = false`
)

// fillQuery is one base field's fill: its query and what each row becomes.
type fillQuery struct {
	sql     string
	primary bool // dbWrite (the block lists); else dbRead
	row     func(pgx.Rows) (any, error)
}

var fillQueries = map[string]fillQuery{
	FieldHiddenTags:     {sql: sqlHiddenTags, row: tagRow},
	FieldHiddenImages:   {sql: sqlHiddenImages, row: idRow},
	FieldHiddenModels:   {sql: sqlHiddenModels, row: idRow},
	FieldHiddenModel3Ds: {sql: sqlHiddenModel3Ds, row: idRow},
	FieldHiddenUsers:    {sql: sqlHiddenUsers, row: userRow},
	FieldBlockedUsers:   {sql: sqlBlockedUsers, primary: true, row: userRow},
	FieldBlockedByUsers: {sql: sqlBlockedByUsers, primary: true, row: userRow},
}

// canFill reports whether a missing field f is filled here rather than handed back: FillMisses on and
// the database its callback reads wired.
func (d *Deps) canFill(f string) bool {
	if !d.FillMisses {
		return false
	}
	if f == FieldImplicitImages {
		return d.Replica != nil
	}
	q, ok := fillQueries[f]
	if !ok {
		return false
	}
	if q.primary {
		return d.Primary != nil
	}
	return d.Replica != nil
}

// fill fills every field of missing into lists, once per viewer at a time: concurrent requests for the
// same viewer missing the same fields (a page's SSR prefetches, a burst of reloads) share one fill
// (fillOnce, through Deps.flight), so the database load the fill adds is bounded per viewer whether or
// not the write-back refills the hash. A request that joins a fill in flight counts each field
// FillShared, waits for it no longer than its own deadline, and copies the shared lists (read only)
// into its own. The fill runs on the first request's deadline, detached from its cancellation, so a
// first request that goes away does not fail the others.
func (d *Deps) fill(ctx context.Context, userID int, missing []string, lists map[string][]any, moderated []any) error {
	key := d.Prefix + HashKey(userID) + "|" + strings.Join(missing, ",")
	led := false // set only in the fill this request started; read after its result is received
	ch := d.flight.DoChan(key, func() (any, error) {
		led = true
		fctx := context.WithoutCancel(ctx)
		if dl, ok := ctx.Deadline(); ok {
			var cancel context.CancelFunc
			fctx, cancel = context.WithDeadline(fctx, dl)
			defer cancel()
		}
		own := make(map[string][]any, len(lists)+len(missing))
		for f, l := range lists {
			own[f] = l
		}
		if err := d.fillOnce(fctx, userID, missing, own, moderated); err != nil {
			return nil, err
		}
		return own, nil
	})
	var r singleflight.Result
	select {
	case r = <-ch:
	case <-ctx.Done():
		return fallback.Wrap(ReasonFillFailed, ctx.Err())
	}
	if !led {
		for _, f := range missing {
			d.observe(f, FillShared)
		}
	}
	if r.Err != nil {
		return r.Err
	}
	filled := r.Val.(map[string][]any)
	for _, f := range missing {
		lists[f] = filled[f]
	}
	return nil
}

// fillOnce reads every field of missing into lists (readFills) and, with the write-back on, writes the
// fields it leased back into the hash (writeback.go): leased before the read, written after it only
// where the lease still stands. Each field's outcome and the read's wall time are observed. Every field
// of missing passed canFill.
func (d *Deps) fillOnce(ctx context.Context, userID int, missing []string, lists map[string][]any, moderated []any) error {
	key := d.Prefix + HashKey(userID)
	var l *lease
	if d.writesBack() {
		l = d.takeLease(ctx, key, missing)
	}
	start := time.Now()
	err := d.readFills(ctx, userID, missing, lists, moderated)
	outcome := FillFilled
	if err != nil {
		outcome = FillFailed
	}
	if d.ObserveFillLatency != nil {
		d.ObserveFillLatency(outcome, time.Since(start))
	}
	for _, f := range missing {
		d.observe(f, outcome)
	}
	if err != nil {
		d.releaseLease(ctx, key, l)
		return err
	}
	d.writeLeased(ctx, key, l, lists)
	return nil
}

// readFills reads every field of missing into lists, as getAllHiddenForUsersCached resolves them: the
// base fields in parallel, then the implicit images, whose fill reads the ids of the resolved hidden tags
// and of the moderated tags.
func (d *Deps) readFills(ctx context.Context, userID int, missing []string, lists map[string][]any, moderated []any) error {
	implicit := false
	g, gctx := errgroup.WithContext(ctx)
	out := make([][]any, len(missing))
	for i, f := range missing {
		if f == FieldImplicitImages {
			implicit = true
			continue
		}
		q := fillQueries[f]
		db := d.Replica
		if q.primary {
			db = d.Primary
		}
		g.Go(func() error {
			list, err := queryList(gctx, db, q.row, q.sql, userID)
			out[i] = list
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return fallback.Wrap(ReasonFillFailed, err)
	}
	for i, f := range missing {
		if f != FieldImplicitImages {
			lists[f] = out[i]
		}
	}
	if !implicit {
		return nil
	}
	hiddenTagIDs, err := entryIDs(lists[FieldHiddenTags])
	if err != nil {
		return err
	}
	moderatedTagIDs, err := entryIDs(moderated)
	if err != nil {
		return err
	}
	list, err := d.votedHideImages(ctx, userID, hiddenTagIDs, moderatedTagIDs)
	if err != nil {
		return fallback.Wrap(ReasonFillFailed, err)
	}
	lists[FieldImplicitImages] = list
	return nil
}

// votedHideImages is getVotedHideImages: the viewer's applied-false up-votes on any hidden or moderated
// tag, the ones on a hidden tag first, then the ones on a moderated tag (a vote on a tag in both lists
// is in both), each as `{ id: imageId, tagId }`, in the query's row order. No tag ids: no query, none.
func (d *Deps) votedHideImages(ctx context.Context, userID int, hiddenTagIDs, moderatedTagIDs []int32) ([]any, error) {
	seen := make(map[int32]bool, len(hiddenTagIDs)+len(moderatedTagIDs))
	allHidden := make([]int32, 0, len(hiddenTagIDs)+len(moderatedTagIDs))
	for _, id := range append(append([]int32(nil), hiddenTagIDs...), moderatedTagIDs...) {
		if !seen[id] {
			seen[id] = true
			allHidden = append(allHidden, id)
		}
	}
	if len(allHidden) == 0 {
		return []any{}, nil
	}
	rows, err := d.Replica.Query(ctx, sqlImplicitImages, userID, allHidden)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type vote struct{ imageID, tagID int32 }
	var votes []vote
	for rows.Next() {
		var v vote
		if err := rows.Scan(&v.imageID, &v.tagID); err != nil {
			return nil, err
		}
		votes = append(votes, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []any{}
	for _, ids := range [][]int32{hiddenTagIDs, moderatedTagIDs} {
		in := make(map[int32]bool, len(ids))
		for _, id := range ids {
			in[id] = true
		}
		for _, v := range votes {
			if in[v.tagID] {
				out = append(out, jspack.Obj{{K: "id", V: float64(v.imageID)}, {K: "tagId", V: float64(v.tagID)}})
			}
		}
	}
	return out, nil
}

// entryIDs is `list.map(x => x.id)` for the implicit fill's tag ids, each an object whose `id` is a
// 32-bit integer (the Int column Prisma binds it to); anything else is ReasonShape (Node's `.id` on a
// non-object, or a value Prisma rejects, is not modelled).
func entryIDs(list []any) ([]int32, error) {
	out := make([]int32, 0, len(list))
	for _, e := range list {
		o, isObj := e.(jspack.Obj)
		if !isObj {
			return nil, fallback.Newf(ReasonShape, "a %T tag entry", e)
		}
		v, _ := o.Get("id")
		f, isNum := v.(float64)
		if !isNum || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return nil, fallback.Newf(ReasonShape, "a tag id %v", v)
		}
		out = append(out, int32(f))
	}
	return out, nil
}

// queryList runs a fill query for userID, each row read by row.
func queryList(ctx context.Context, db Querier, row func(pgx.Rows) (any, error), sql string, userID int) ([]any, error) {
	rows, err := db.Query(ctx, sql, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []any{}
	for rows.Next() {
		v, err := row(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// idRow is a one-column integer row as its JS number.
func idRow(rows pgx.Rows) (any, error) {
	var id int32
	if err := rows.Scan(&id); err != nil {
		return nil, err
	}
	return float64(id), nil
}

// tagRow is `{ id, name }`.
func tagRow(rows pgx.Rows) (any, error) {
	var (
		id   int32
		name *string
	)
	if err := rows.Scan(&id, &name); err != nil {
		return nil, err
	}
	return jspack.Obj{{K: "id", V: float64(id)}, {K: "name", V: strOrNull(name)}}, nil
}

// userRow is `{ id, username }`, a null username as null.
func userRow(rows pgx.Rows) (any, error) {
	var (
		id       int32
		username *string
	)
	if err := rows.Scan(&id, &username); err != nil {
		return nil, err
	}
	return jspack.Obj{{K: "id", V: float64(id)}, {K: "username", V: strOrNull(username)}}, nil
}

func strOrNull(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}
