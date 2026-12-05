// Package engagedmodels answers `user.getEngagedModelsByIds` (getUserEngagedModelsByIds,
// src/server/services/user.service.ts). DESIGN.md §33.
//
// STUB: the port lands in the next commit; these hold the API so its tests compile and fail on their
// assertions.
package engagedmodels

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is getEngagedModelsByIdsSchema's `.max(200)`.
const MaxIDs = 200

// Hand-back reasons of this package.
const (
	ReasonID   = "engaged-models-id"
	ReasonType = "engaged-models-type"
)

// Types are ModelEngagementType's values.
var Types = map[string]bool{}

// Querier runs one statement on the replica.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	Replica Querier
}

// ParseInput is a stub.
func ParseInput(map[string]any) ([]int, error) { return nil, nil }

// EngagementSQL is a stub.
func EngagementSQL(int, []int) (string, []any) { return "", nil }

// ReviewSQL is a stub.
func ReviewSQL(int, []int) (string, []any) { return "", nil }

// Serve is a stub.
func Serve(context.Context, *Deps, int, []int) (superjson.Object, error) {
	return superjson.Object{}, nil
}
