package hydrate

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The votable tags of `include: ['tags']` (getAllImagesUncaptured in src/server/services/image.service.ts):
// getImageTagsForImages reads imageTagsCache (src/server/redis/caches.ts), and for a signed-in viewer
// their own TagsOnImageVote rows are merged in as `vote`.

// imageTagsTTL is imageTagsCache's ttl (CacheTTL.hour). staleWhileRevalidate is off, so an entry is
// never read as stale (Redis expires it at the same EX), and its notFound markers get the same EX (no
// notFoundTtl).
const imageTagsTTL = time.Hour

// imageTagsSpec is imageTagsCache's write shape: cacheNotFound (default) on. It is computed on a miss
// but not in WriteCaches, so this service never writes it.
var imageTagsSpec = lookupSpec{cache: MissImageTags, reason: "image-tags-miss", key: KeyImageTags, idKey: "imageId",
	ttl: imageTagsTTL, notFoundTTL: imageTagsTTL}

// imageTagsOf is Page's image tags over the stage-1 read of imageTagsCache: its misses computed (with
// s.Compute), the viewer's votes read alongside (ImageTagVotes), then imageTagsFrom.
func (s *Sources) imageTagsOf(ctx context.Context, images []int, read *PackedRead, viewerID int) (map[int][]any, error) {
	var votes []ImageTagVote
	g, gctx := errgroup.WithContext(ctx)
	g.Go(safe.Go(func() (err error) { votes, err = s.ImageTagVotes(gctx, images, viewerID); return }))
	got, writable := read.read()
	fillErr := s.fillImageTags(ctx, images, got, writable)
	if err := g.Wait(); err != nil && fillErr == nil {
		return nil, err
	}
	if fillErr != nil {
		return nil, fillErr
	}
	return imageTagsFrom(images, got, votes)
}

// fillImageTags computes the image-tags misses of got (imageTagsCache.fetch's lookup); a no-op without
// s.Compute (a miss then falls back in imageTagsFrom).
func (s *Sources) fillImageTags(ctx context.Context, images []int, got map[int]Entry, writable map[int]bool) error {
	if s.Compute == nil {
		return nil
	}
	return s.fill(ctx, imageTagsSpec, images, got, writable, true, nil, s.lookupImageTags)
}

// sqlImageTags is listImageTagsForImages (packages/civitai-db-queries/src/hot-reads.db.ts), the
// imageTagsCache lookupFn's query, on the replica (the fetch's lookupFn(ids) reads kyselyRead). The
// view's `score` is numeric and its vote counts bigint, which @civitai/db/kysely parses as JS numbers:
// read as float8 / int8 here. Enum columns as text. Ordered score desc, then tagId asc (the view's own
// score column, not the cast).
const sqlImageTags = `SELECT it."imageId", it."tagId", it."tagName", it."tagType"::text AS "tagType", it.score::float8 AS score,
	it."upVotes", it."downVotes", it."tagNsfwLevel", it.automated, it."needsReview", it.concrete, it."lastUpvote",
	it.source::text AS source
	FROM "ImageTag" it WHERE it."imageId" = ANY($1::int[]) ORDER BY it.score DESC, it."tagId" ASC`

// imageTagColumns are imageTagCompositeSelect's keys in the order the lookup's rows carry them (the
// cached record's order; imageId is the record's own key).
var imageTagColumns = []string{"tagId", "tagName", "tagType", "score", "upVotes", "downVotes", "tagNsfwLevel",
	"automated", "needsReview", "concrete", "lastUpvote", "source"}

// lookupImageTags is imageTagsCache's lookupFn: per image with at least one ImageTag row,
// `{imageId, tags}` with the rows in query order; an image with none is absent (a notFound marker).
// One page's lookup can read many thousands of rows, so each row is scanned into a typed row
// (imageTagRow: no map, no boxed value per column), and an image's tags are an imageTagRows, which
// packs to the bytes the generic record (`[]any` of jspack.Obj) packs to. A column the rows do not
// carry reads as NULL, and of two columns of one name the last wins.
//
// Every row is kept: listImageTagsForImages (Node's lookupFn) has no limit, so a cap here would drop
// tags Node serves.
func (s *Sources) lookupImageTags(ctx context.Context, ids []int) (map[int]jspack.Obj, error) {
	rows, err := s.Replica.Query(ctx, sqlImageTags, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	idCol, cols := imageTagColumnIndexes(rows.FieldDescriptions())
	var sc imageTagScan
	dest := sc.dest(len(rows.FieldDescriptions()), idCol, cols)
	order := []int{}
	perImage := map[int]imageTagRows{}
	for rows.Next() {
		if idCol < 0 {
			return nil, fmt.Errorf("image tags: row imageId %v", nil)
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("image tags: %w", err)
		}
		if !sc.imageID.Valid {
			return nil, fmt.Errorf("image tags: row imageId %v", nil)
		}
		iid := int(sc.imageID.Int64)
		row, err := sc.row()
		if err != nil {
			return nil, err
		}
		if _, seen := perImage[iid]; !seen {
			order = append(order, iid)
		}
		perImage[iid] = append(perImage[iid], row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make(map[int]jspack.Obj, len(order))
	for _, id := range order {
		out[id] = jspack.O("imageId", id, "tags", perImage[id])
	}
	return out, nil
}

// imageTagColumnIndexes are the positions of imageId and of each imageTagColumns key among fields
// (-1 for one the rows do not carry; the last of two of one name).
func imageTagColumnIndexes(fields []pgconn.FieldDescription) (int, []int) {
	idCol := -1
	cols := make([]int, len(imageTagColumns))
	for i := range cols {
		cols[i] = -1
	}
	for j, f := range fields {
		if f.Name == "imageId" {
			idCol = j
		}
		for i, k := range imageTagColumns {
			if f.Name == k {
				cols[i] = j
			}
		}
	}
	return idCol, cols
}

// The imageTagColumns positions, which imageTagRow holds by these indexes.
const (
	itTagID = iota
	itTagName
	itTagType
	itScore
	itUpVotes
	itDownVotes
	itTagNsfwLevel
	itAutomated
	itNeedsReview
	itConcrete
	itLastUpvote
	itSource
)

// imageTagRow is one ImageTag row as the lookup's record holds it: each imageTagColumns member as
// the JS value the Node row holds (the numbers as numbers, the timestamp as a Date), NULL marked in
// null (bit i: imageTagColumns[i] is NULL; its field is then the zero value and not written).
type imageTagRow struct {
	tagID, upVotes, downVotes, tagNsfwLevel int64
	score                                   float64
	tagName, tagType, source                string
	lastUpvote                              time.Time
	null                                    uint16
	automated, needsReview, concrete        bool
}

// imageTagRows are one image's tags: Pack writes them as the array of imageTagColumns-ordered objects
// the generic record held (jspack.Packer).
type imageTagRows []imageTagRow

// AppendPack implements jspack.Packer: the bytes jspack.Pack writes for the `[]any` of jspack.Obj
// (imageTagColumns order, NULL as nil) these rows stand for.
func (rs imageTagRows) AppendPack(b []byte) []byte {
	b = jspack.AppendArrayHeader(b, len(rs))
	for i := range rs {
		b = rs[i].appendPack(b)
	}
	return b
}

func (r *imageTagRow) appendPack(b []byte) []byte {
	b = jspack.AppendObjHeader(b, len(imageTagColumns))
	for i, k := range imageTagColumns {
		b = jspack.AppendString(b, k)
		if r.null&(1<<i) != 0 {
			b = jspack.AppendNil(b)
			continue
		}
		switch i {
		case itTagID:
			b = jspack.AppendNumber(b, float64(r.tagID))
		case itTagName:
			b = jspack.AppendString(b, r.tagName)
		case itTagType:
			b = jspack.AppendString(b, r.tagType)
		case itScore:
			b = jspack.AppendNumber(b, r.score)
		case itUpVotes:
			b = jspack.AppendNumber(b, float64(r.upVotes))
		case itDownVotes:
			b = jspack.AppendNumber(b, float64(r.downVotes))
		case itTagNsfwLevel:
			b = jspack.AppendNumber(b, float64(r.tagNsfwLevel))
		case itAutomated:
			b = jspack.AppendBool(b, r.automated)
		case itNeedsReview:
			b = jspack.AppendBool(b, r.needsReview)
		case itConcrete:
			b = jspack.AppendBool(b, r.concrete)
		case itLastUpvote:
			b = jspack.AppendDate(b, r.lastUpvote)
		case itSource:
			b = jspack.AppendString(b, r.source)
		}
	}
	return b
}

// imageTagScan is the per-row scan target of lookupImageTags, reused across rows: one holder per
// imageTagColumns member, typed by its column (int4/int8 as Int8, float8, text, bool, timestamp).
type imageTagScan struct {
	imageID                                 pgtype.Int8
	tagID, upVotes, downVotes, tagNsfwLevel pgtype.Int8
	score                                   pgtype.Float8
	tagName, tagType, source                pgtype.Text
	automated, needsReview, concrete        pgtype.Bool
	lastUpvote                              scanTime
	// read marks the members the rows carry (a missing column is NULL).
	read uint16
}

// holder is the scan target of imageTagColumns[i].
func (sc *imageTagScan) holder(i int) any {
	switch i {
	case itTagID:
		return &sc.tagID
	case itTagName:
		return &sc.tagName
	case itTagType:
		return &sc.tagType
	case itScore:
		return &sc.score
	case itUpVotes:
		return &sc.upVotes
	case itDownVotes:
		return &sc.downVotes
	case itTagNsfwLevel:
		return &sc.tagNsfwLevel
	case itAutomated:
		return &sc.automated
	case itNeedsReview:
		return &sc.needsReview
	case itConcrete:
		return &sc.concrete
	case itLastUpvote:
		return &sc.lastUpvote
	case itSource:
		return &sc.source
	}
	return nil
}

// dest is the Scan destination list of n fields: imageId's position into imageID, each carried
// member's into its holder, every other field skipped (nil).
func (sc *imageTagScan) dest(n, idCol int, cols []int) []any {
	dest := make([]any, n)
	if idCol >= 0 {
		dest[idCol] = &sc.imageID
	}
	for i, j := range cols {
		if j >= 0 {
			dest[j] = sc.holder(i)
			sc.read |= 1 << i
		}
	}
	return dest
}

// row is the scanned row as an imageTagRow.
func (sc *imageTagScan) row() (imageTagRow, error) {
	var r imageTagRow
	valid := func(i int, ok bool) bool {
		if sc.read&(1<<i) == 0 || !ok {
			r.null |= 1 << i
			return false
		}
		return true
	}
	if valid(itTagID, sc.tagID.Valid) {
		r.tagID = sc.tagID.Int64
	}
	if valid(itTagName, sc.tagName.Valid) {
		r.tagName = sc.tagName.String
	}
	if valid(itTagType, sc.tagType.Valid) {
		r.tagType = sc.tagType.String
	}
	if valid(itScore, sc.score.Valid) {
		r.score = sc.score.Float64
	}
	if valid(itUpVotes, sc.upVotes.Valid) {
		r.upVotes = sc.upVotes.Int64
	}
	if valid(itDownVotes, sc.downVotes.Valid) {
		r.downVotes = sc.downVotes.Int64
	}
	if valid(itTagNsfwLevel, sc.tagNsfwLevel.Valid) {
		r.tagNsfwLevel = sc.tagNsfwLevel.Int64
	}
	if valid(itAutomated, sc.automated.Valid) {
		r.automated = sc.automated.Bool
	}
	if valid(itNeedsReview, sc.needsReview.Valid) {
		r.needsReview = sc.needsReview.Bool
	}
	if valid(itConcrete, sc.concrete.Valid) {
		r.concrete = sc.concrete.Bool
	}
	if valid(itLastUpvote, sc.lastUpvote.valid) {
		if sc.lastUpvote.infinite {
			return r, errImageTagInfinite
		}
		r.lastUpvote = sc.lastUpvote.t
	}
	if valid(itSource, sc.source.Valid) {
		r.source = sc.source.String
	}
	return r, nil
}

// errImageTagInfinite is a lookup row whose lastUpvote is ±infinity (no JS Date holds one; the row
// read through Values was refused as an unexpected type too).
var errImageTagInfinite = errors.New("image tags: lastUpvote: an infinite timestamp")

// scanTime is a nullable timestamp scan target that takes a timestamp or a timestamptz column (and,
// through sql.Scanner, a time.Time), so the column's exact type does not decide whether the row
// reads. infinite marks ±infinity, which no JS Date holds.
type scanTime struct {
	t               time.Time
	valid, infinite bool
}

// ScanTimestamp implements pgtype.TimestampScanner.
func (st *scanTime) ScanTimestamp(v pgtype.Timestamp) error {
	*st = scanTime{t: v.Time, valid: v.Valid, infinite: v.InfinityModifier != pgtype.Finite}
	return nil
}

// ScanTimestamptz implements pgtype.TimestamptzScanner.
func (st *scanTime) ScanTimestamptz(v pgtype.Timestamptz) error {
	*st = scanTime{t: v.Time, valid: v.Valid, infinite: v.InfinityModifier != pgtype.Finite}
	return nil
}

// Scan implements sql.Scanner (NULL or a time.Time).
func (st *scanTime) Scan(src any) error {
	switch t := src.(type) {
	case nil:
		*st = scanTime{}
		return nil
	case time.Time:
		*st = scanTime{t: t, valid: true}
		return nil
	}
	return fmt.Errorf("scanTime: cannot scan %T", src)
}

// ImageTagVote is one TagsOnImageVote row of the viewer.
type ImageTagVote struct {
	ImageID, TagID, Vote int
}

// sqlImageTagVotes is the handler's `tagsOnImageVote.findMany({where: {imageId: {in}, userId}, select:
// {imageId, tagId, vote}})` on the replica (dbRead).
const sqlImageTagVotes = `SELECT "imageId", "tagId", vote FROM "TagsOnImageVote" WHERE "imageId" = ANY($1::int[]) AND "userId" = $2`

// ImageTagVotes reads the viewer's votes on the images' tags; none for a signed-out viewer (Node does
// not query then).
func (s *Sources) ImageTagVotes(ctx context.Context, imageIDs []int, viewerID int) ([]ImageTagVote, error) {
	if viewerID == 0 || len(imageIDs) == 0 {
		return nil, nil
	}
	rows, err := s.Replica.Query(ctx, sqlImageTagVotes, Unique(imageIDs), viewerID)
	if err != nil {
		return nil, err
	}
	maps, err := rowsToMaps(rows)
	if err != nil {
		return nil, err
	}
	out := make([]ImageTagVote, 0, len(maps))
	for _, m := range maps {
		iid, ok1 := Int(m["imageId"])
		tid, ok2 := Int(m["tagId"])
		vote, ok3 := Int(m["vote"])
		if !ok1 || !ok2 || !ok3 {
			return nil, fmt.Errorf("image tag votes: row %v", m)
		}
		out = append(out, ImageTagVote{iid, tid, vote})
	}
	return out, nil
}

// imageTagRestKeys are the cached record's keys getImageTagsForImages spreads through unchanged, in the
// record's order (every key but the four it renames).
var imageTagRestKeys = []string{"score", "upVotes", "downVotes", "automated", "needsReview", "concrete", "lastUpvote", "source"}

// imageTagRenamed are the keys getImageTagsForImages destructures out of the record and re-adds under
// a new name, plus the keys it sets itself (an extra cached key of that name is overwritten).
var imageTagRenamed = map[string]bool{"tagId": true, "tagName": true, "tagType": true, "tagNsfwLevel": true,
	"imageId": true, "id": true, "type": true, "nsfwLevel": true, "name": true}

// imageTagsFrom is getImageTagsForImages over the cache's answer got for (unique) image ids, then the
// handler's vote merge and its `tagsByImageId` grouping: per image with at least one tag, its tags in
// cached order, each `{...rest, imageId, id: tagId, type: tagType, nsfwLevel: tagNsfwLevel, name:
// tagName}` plus `vote` (1 for a vote > 0, else -1) when the viewer voted on that tag. An image whose
// entry is a notFound marker, or holds no tags, is absent (Node: `tags: undefined`). An id got does not
// answer falls back (with Sources.Compute, fillImageTags has computed the misses first), and so does an
// entry Node's `.tags.map` would throw on (image-tags-shape). An entry decoded typed (Entry.imageTags:
// every one read from the cache or computed) is read from its slots with the same answer
// (imageTagRec.wire); one built in code, from its Value.
func imageTagsFrom(imageIDs []int, got map[int]Entry, votes []ImageTagVote) (map[int][]any, error) {
	if miss := Missing(imageIDs, got); len(miss) > 0 {
		return nil, fallback.Safef("image-tags-miss", "%d ids", len(miss))
	}
	voteOf := make(map[[2]int]int, len(votes))
	for _, v := range votes {
		voteOf[[2]int{v.ImageID, v.TagID}] = v.Vote // `new Map(entries)`: a repeated pair keeps the last
	}
	out := map[int][]any{}
	for _, id := range imageIDs {
		e := got[id]
		if e.NotFound {
			continue
		}
		if tv := e.imageTags; tv != nil {
			switch tv.shape {
			case tagsNotList:
				return nil, fallback.Safef("image-tags-shape", "image entry")
			case tagsNonObject:
				return nil, fallback.Safef("image-tags-shape", "tag entry")
			}
			if len(tv.tags) > 0 {
				tags := make([]any, len(tv.tags))
				var idVal any = int64(id)
				for i := range tv.tags {
					tags[i] = tv.tags[i].wire(id, idVal, voteOf)
				}
				out[id] = tags
			}
			continue
		}
		list, ok := e.Value["tags"].([]any)
		if !ok {
			return nil, fallback.Safef("image-tags-shape", "image entry")
		}
		tags := make([]any, 0, len(list))
		for _, t := range list {
			m, ok := t.(map[string]any)
			if !ok {
				return nil, fallback.Safef("image-tags-shape", "tag entry")
			}
			tags = append(tags, imageTagWire(id, m, voteOf))
		}
		if len(tags) > 0 {
			out[id] = tags
		}
	}
	return out, nil
}

// imageTagWire is one tag as getImageTagsForImages builds it (with the viewer's vote merged).
func imageTagWire(imageID int, m map[string]any, voteOf map[[2]int]int) superjson.Object {
	obj := make(superjson.Object, 0, len(m)+2)
	seen := map[string]bool{}
	for _, k := range imageTagRestKeys {
		if v, ok := m[k]; ok {
			obj = append(obj, superjson.Field{Key: k, Val: Wire(v)})
			seen[k] = true
		}
	}
	var extra []string
	for k := range m {
		if !seen[k] && !imageTagRenamed[k] {
			extra = append(extra, k)
		}
	}
	sort.Strings(extra)
	for _, k := range extra {
		obj = append(obj, superjson.Field{Key: k, Val: Wire(m[k])})
	}
	get := func(k string) any {
		v, ok := m[k]
		if !ok {
			return superjson.Undefined{}
		}
		return Wire(v)
	}
	obj = append(obj,
		superjson.Field{Key: "imageId", Val: int64(imageID)},
		superjson.Field{Key: "id", Val: get("tagId")},
		superjson.Field{Key: "type", Val: get("tagType")},
		superjson.Field{Key: "nsfwLevel", Val: get("tagNsfwLevel")},
		superjson.Field{Key: "name", Val: get("tagName")},
	)
	if tid, ok := Int(m["tagId"]); ok {
		if vote, voted := voteOf[[2]int{imageID, tid}]; voted {
			v := int64(-1)
			if vote > 0 {
				v = 1
			}
			obj = append(obj, superjson.Field{Key: "vote", Val: v})
		}
	}
	return obj
}
