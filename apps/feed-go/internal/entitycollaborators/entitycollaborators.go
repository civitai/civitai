// Package entitycollaborators answers `entityCollaborator.get` (getEntityCollaborators,
// src/server/services/entity-collaborator.service.ts) for the case almost every call is: an entity with
// no collaborator rows. Node answers `[]` for every entity type but `Post` without a read, and for a
// post reads its owner and collaborator rows in one Kysely statement on the replica
// (readPostCollaboratorsViaKysely, src/server/services/hot-reads-5.reads.ts, over listPostCollaborators,
// packages/civitai-db-queries/src/hot-reads-5.db.ts): no row (no such post) and a single row with no
// collaborator are both `[]`. A post that has collaborator rows is handed back: Node then reads their
// users through Prisma (userWithCosmeticsSelect) and filters them per viewer, which this port does not
// model. Nothing is written. DESIGN.md §43.
package entitycollaborators

import (
	"context"
	"encoding/json"
	"math"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Hand-back reasons of this package (the route's own are in internal/server/entitycollaborators.go).
const (
	// ReasonID: an `entityId` that is not an int4. The schema takes any finite number; for a post Node
	// binds it as it is, and Postgres refuses a fraction or a value past int4 (Node's 500). This port
	// answers int4 ids only, whatever the entity type.
	ReasonID = "entity-collaborators-id"
	// ReasonPresent: the post has collaborator rows. Node reads their users through Prisma
	// (cosmetics, profile picture) and filters them by status against the viewer; the app answers it.
	ReasonPresent = "entity-collaborators-present"
	// ReasonRead: the statement failed (Node's 500); the app answers it.
	ReasonRead = "entity-collaborators-read"
)

// Reasons are every hand-back reason the package returns (input-invalid and input-unknown-key are the
// route's), for the route's seeded series.
var Reasons = []string{ReasonID, ReasonPresent, ReasonRead}

// EntityTypes are EntityType's values (packages/civitai-db-schema/src/enums.ts), the set
// getEntityCollaboratorsInput's `z.enum(EntityType)` takes.
var EntityTypes = map[string]bool{
	"Image": true, "Post": true, "Article": true, "Bounty": true, "BountyEntry": true,
	"ModelVersion": true, "Model": true, "Collection": true, "Comment": true, "CommentV2": true,
	"CommentV3": true, "User": true, "UserProfile": true, "ResourceReview": true, "ChatMessage": true,
	"Model3D": true, "Storyline": true,
}

// SQL is listPostCollaborators(db, postId) as Kysely compiles it: `$1` the join's `'Post'` literal, `$2`
// the post id. No ORDER BY, as Node's.
const SQL = `select "Post"."userId" as "postUserId", "EntityCollaborator"."userId" as "collaboratorUserId", "EntityCollaborator"."entityId", "EntityCollaborator"."entityType", "EntityCollaborator"."status" from "Post" left join "EntityCollaborator" on "EntityCollaborator"."entityId" = "Post"."id" and "EntityCollaborator"."entityType" = $1 where "Post"."id" = $2`

// Querier runs one statement on the replica (the pool Node's kyselyRead reads).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Input is getEntityCollaboratorsInput's parse.
type Input struct {
	EntityID   int
	EntityType string
}

var errInvalid = fallback.New("input-invalid")

// inputKeys are the schema's two keys and `authed`, which the web client adds to a signed-in browser's
// input and zod strips.
var inputKeys = map[string]bool{"entityId": true, "entityType": true, "authed": true}

// ParseInput reads `{ entityId, entityType }` as getEntityCollaboratorsInput does (raw is
// trpc.ParseInput's, numbers as json.Number). Handed back:
//
//   - `input-unknown-key`: a key other than the schema's and `authed` (zod strips it; the client never
//     sends one);
//   - `input-invalid`: `entityId` absent or not a finite JSON number, `entityType` absent or not one of
//     EntityTypes (the schema's 400);
//   - ReasonID: an `entityId` that is not an int4.
func ParseInput(raw map[string]any) (Input, error) {
	for k := range raw {
		if !inputKeys[k] {
			return Input{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	f, ok := number(raw["entityId"])
	if !ok {
		return Input{}, errInvalid
	}
	t, ok := raw["entityType"].(string)
	if !ok || !EntityTypes[t] {
		return Input{}, errInvalid
	}
	if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
		return Input{}, fallback.New(ReasonID)
	}
	return Input{EntityID: int(f), EntityType: t}, nil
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

// Serve is getEntityCollaborators({ entityId, entityType }) for an entity with no collaborator rows:
// `[]`. A type other than `Post` is answered without a read; a post sends SQL once. Handed back:
// ReasonPresent (a row names a collaborator), ReasonRead (the statement failed). The viewer is not
// read: with no collaborator row, Node's per-viewer filter has nothing to filter.
func Serve(ctx context.Context, q Querier, in Input) ([]any, error) {
	if in.EntityType != "Post" {
		return []any{}, nil
	}
	rows, err := q.Query(ctx, SQL, "Post", in.EntityID)
	if err != nil {
		return nil, fallback.Wrap(ReasonRead, err)
	}
	defer rows.Close()
	present := 0
	for rows.Next() {
		var postUser, collaborator *int64
		if err := rows.Scan(&postUser, &collaborator, nil, nil, nil); err != nil {
			return nil, fallback.Wrap(ReasonRead, err)
		}
		if collaborator != nil {
			present++
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fallback.Wrap(ReasonRead, err)
	}
	if present > 0 {
		return nil, fallback.Newf(ReasonPresent, "%d rows", present)
	}
	return []any{}, nil
}
