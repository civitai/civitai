// Package donationgoal answers `modelVersion.donationGoal` (modelVersionDonationGoalHandler,
// src/server/controllers/model-version.controller.ts, and modelVersionDonationGoal,
// src/server/services/model-version.service.ts) for a signed-in viewer who neither owns the version's
// model nor moderates. DESIGN.md §34.
//
// STUB: the port lands in the next commit. Every function here answers nothing, so the package's tests,
// the route's golden test and the integration test compile and fail on their assertions.
package donationgoal

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// The cache keys this package reads (packages/civitai-redis/src/client.ts), each `${key}:${id}` behind
// the deployment's key prefix.
const (
	KeyGoals      = "packed:caches:model-version-public-donation-goals"
	KeyPaidAccess = "packed:caches:paid-access:ModelVersion"
	KeyMembership = "packed:caches:creator-membership-valid"
	lagKey        = "lag-helper:modelVersion"
)

// Hand-back reasons of this package (the route's own are in internal/server/donationgoal.go).
const (
	ReasonID             = "donation-goal-id"
	ReasonLag            = "donation-goal-lag"
	ReasonNotFound       = "donation-goal-not-found"
	ReasonOwner          = "donation-goal-owner"
	ReasonPrivate        = "donation-goal-private"
	ReasonCacheID        = "donation-goal-cache-id"
	ReasonCacheValue     = "donation-goal-cache-value"
	ReasonReplicaMiss    = "donation-goal-replica-miss"
	ReasonManyGoals      = "donation-goal-many-goals"
	ReasonMembershipMiss = "donation-goal-membership-miss"
	ReasonValue          = "donation-goal-value"
)

// Querier runs one statement on the replica.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	Cache   *hydrate.PackedReader
	Replica Querier
}

// ParseInput is stubbed: it reads nothing.
func ParseInput(map[string]any) (int, error) { return 0, nil }

// Serve is stubbed: it reads nothing and answers null.
func Serve(context.Context, *Deps, int, int, time.Time) (any, error) { return nil, nil }

// The statements are stubbed: placeholders no reader sends.
const (
	VisibilitySQL = "-- stub: visibility"
	PaidAccessSQL = "-- stub: paid access"
	SettingsSQL   = "-- stub: settings"
)

func ExistsSQL([]int) (string, []any) { return "", nil }
func GoalsSQL([]int) (string, []any)  { return "", nil }
func TotalsSQL([]int) (string, []any) { return "", nil }

// version is the visibility row.
type version struct {
	status, availability           string
	publishedAt                    *time.Time
	ownerID                        int
	modelStatus, modelAvailability string
	poi                            bool
}

func visibility(context.Context, Querier, int) (*version, error) { return nil, nil }
func (v *version) visible(time.Time) bool                        { return false }
func (v *version) private() bool                                 { return false }
