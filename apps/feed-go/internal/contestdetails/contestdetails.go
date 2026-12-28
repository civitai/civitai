// Package contestdetails answers `image.getContestCollectionDetails`
// (getImageContestCollectionDetailsHandler, src/server/controllers/image.controller.ts) for the case
// almost every call is: an image that is in no contest. Node first checks the viewer may open the image
// (an image they may not open is answered `{ collectionItems: [], post: null }`), then reads the image's
// contest entries (queryContestCollectionItems, src/server/services/contest-collection-items.cache.ts,
// through a per-pod LRU or a shared cache), filters them per viewer and, when one is left, reads the
// entry's post. An image with no contest entry is that same `{ collectionItems: [], post: null }` for
// every viewer, whether or not they may open it, so this port sends Node's own entries statement
// (contestCollectionItemsStatement for the one id) on the replica and answers that when it returns no
// row. An image with any entry is handed back: the visibility check, the per-viewer filter, the
// collection permissions, the rejection fields and the post are Node's. Nothing is written.
// DESIGN.md §44.
package contestdetails

import (
	"context"
	"encoding/json"
	"math"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Hand-back reasons of this package (the route's own are in internal/server/emptyreads.go).
const (
	// ReasonID: an `id` that is not an int4. The schema takes any finite number; Node answers such an id
	// as an image the viewer may not open. This port answers int4 ids only.
	ReasonID = "contest-details-id"
	// ReasonPresent: the image has a contest entry. Who may see it, its rejection fields, the scores and
	// the post are Node's; the app answers it.
	ReasonPresent = "contest-details-present"
	// ReasonRead: the statement failed; the app answers it.
	ReasonRead = "contest-details-read"
)

// Reasons are every hand-back reason the package returns (input-invalid and input-unknown-key are the
// route's), for the route's seeded series.
var Reasons = []string{ReasonID, ReasonPresent, ReasonRead}

// SQL is contestCollectionItemsStatement([id]) (src/server/services/contest-collection-items.cache.ts)
// as Prisma.sql renders it, `$1` the image id: byte for byte, so the replica plans the statement Node
// sends, through either of Node's executors.
const SQL = "\n    SELECT\n      ci.id,\n      ci.\"imageId\",\n      ci.\"addedById\",\n      ci.status,\n      ci.\"rejectionReason\"::text as \"rejectionReason\",\n      ci.\"rejectionDetail\",\n      CASE WHEN t.id IS NOT NULL\n        THEN jsonb_build_object('id', t.id, 'name', t.name)\n        ELSE NULL\n      END as tag,\n      jsonb_build_object('id', c.id, 'name', c.name, 'metadata', c.metadata, 'mode', c.mode) as collection,\n      COALESCE(\n        (SELECT jsonb_agg(jsonb_build_object('userId', cis.\"userId\", 'score', cis.score))\n         FROM \"CollectionItemScore\" cis\n         WHERE cis.\"collectionItemId\" = ci.id),\n        '[]'::jsonb\n      ) as scores\n    FROM \"CollectionItem\" ci\n    JOIN \"Collection\" c ON c.id = ci.\"collectionId\"\n    LEFT JOIN \"Tag\" t ON t.id = ci.\"tagId\"\n    WHERE ci.\"imageId\" IN ($1)\n      AND c.mode = 'Contest'\n  "

// Querier runs one statement on the replica (the pool Node's dbRead and kyselyRead read).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Input is getByIdSchema's parse.
type Input struct {
	ID int
}

var errInvalid = fallback.New("input-invalid")

// inputKeys are the schema's key and `authed`, which the web client adds to a signed-in browser's input
// and zod strips.
var inputKeys = map[string]bool{"id": true, "authed": true}

// ParseInput reads `{ id }` as getByIdSchema does (raw is trpc.ParseInput's, numbers as json.Number).
// Handed back:
//
//   - `input-unknown-key`: a key other than `id` and `authed` (zod strips it; the client never sends
//     one);
//   - `input-invalid`: `id` absent or not a finite JSON number (the schema's 400);
//   - ReasonID: an `id` that is not an int4.
func ParseInput(raw map[string]any) (Input, error) {
	for k := range raw {
		if !inputKeys[k] {
			return Input{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	f, ok := number(raw["id"])
	if !ok {
		return Input{}, errInvalid
	}
	if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
		return Input{}, fallback.New(ReasonID)
	}
	return Input{ID: int(f)}, nil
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

// Empty is Node's answer for an image with no contest entry, and for one the viewer may not open:
// `{ collectionItems: [], post: null }`, in that key order.
func Empty() superjson.Object {
	return superjson.Object{{Key: "collectionItems", Val: []any{}}, {Key: "post", Val: nil}}
}

// Serve is getImageContestCollectionDetailsHandler({ id }) for an image with no contest entry: SQL once,
// answered Empty when it returns no row. Handed back: ReasonPresent (any row, whatever the viewer
// would be shown of it), ReasonRead (the statement failed). The viewer is not read: with no entry,
// every branch of Node's handler answers Empty.
func Serve(ctx context.Context, q Querier, in Input) (superjson.Object, error) {
	rows, err := q.Query(ctx, SQL, in.ID)
	if err != nil {
		return nil, fallback.Wrap(ReasonRead, err)
	}
	defer rows.Close()
	if rows.Next() {
		return nil, fallback.New(ReasonPresent)
	}
	if err := rows.Err(); err != nil {
		return nil, fallback.Wrap(ReasonRead, err)
	}
	return Empty(), nil
}
