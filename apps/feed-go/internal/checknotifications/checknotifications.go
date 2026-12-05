// Package checknotifications answers `user.checkNotifications` (checkUserNotificationsHandler,
// src/server/controllers/user.controller.ts) for a signed-in session: the unread notification counts
// per category from the notification service (POST /notifications/count, nothing else), and the
// menu's other badges read from the replica with Node's statements: the viewer's unopened mystery
// boxes, unclaimed prizes, pending sticker and remix placements, and the submissions waiting on their
// review. Each part degrades to zero as Node's does. It writes nothing. DESIGN.md §32.
//
// Stubbed in this commit: its tests fail on their assertions.
package checknotifications

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Hand-back reasons of this package (the route's own are in internal/server/checknotifications.go).
const (
	ReasonEventBox       = "check-notifications-event-box"
	ReasonBlockedRegions = "check-notifications-blocked-regions"
	ReasonCountRedirect  = "check-notifications-count-redirect"
	ReasonCountAnswer    = "check-notifications-count-answer"
	ReasonCountCategory  = "check-notifications-count-category"
	ReasonCountValue     = "check-notifications-count-value"
)

// The parts of the answer, each degraded to zero on its own failure as Node degrades it.
const (
	PartNotifications     = "notifications"
	PartBoxes             = "boxes"
	PartPrizes            = "prizes"
	PartPlacements        = "placements"
	PartCollectionReviews = "collection-reviews"
)

// Parts are every part, in answer order.
var Parts = []string{PartNotifications, PartBoxes, PartPrizes, PartPlacements, PartCollectionReviews}

// Querier runs one statement on the replica.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// AddonReader reads the browsing-settings addons as getBrowsingSettingAddons does.
type AddonReader interface {
	Addons(ctx context.Context) []browsing.Addon
}

// Deps are what Serve reads.
type Deps struct {
	Notifications *CountClient
	Replica       Querier
	Addons        AddonReader
	Observe       func(part string)
	Now           func() time.Time

	regions regionMemo
}

// Request is one call.
type Request struct {
	ViewerID   int
	MysteryBox bool
	UserMenuV2 bool
	Country    string
	Levels     int
}

// Serve answers checkUserNotificationsHandler. Stubbed.
func Serve(context.Context, *Deps, Request) (superjson.Object, error) {
	return nil, errNotPorted
}

// answer is the handler's value. Stubbed.
func answer([]Row, int64, int64, int64, int64, int64) (superjson.Object, error) {
	return nil, errNotPorted
}

// IsEventBox is isEventShopItemData(params). Stubbed.
func IsEventBox([]byte) bool { return false }

// BlockedRegionsKey is MYSTERY_BOX_BLOCKED_REGIONS_KEY.
const BlockedRegionsKey = "mysteryBox:blockedRegions"

// BlockedRegionsTTL is blockedRegionsForDisplay's memo TTL.
const BlockedRegionsTTL = time.Minute

type regions struct {
	readable bool
	codes    []string
	unported bool
}

type regionMemo struct {
	mu sync.Mutex
}

// BlockedRegionsSQL reads the KeyValue row.
const BlockedRegionsSQL = `SELECT "value" FROM "KeyValue" WHERE "key" = $1`

// parseBlockedRegions. Stubbed.
func parseBlockedRegions([]byte) regions { return regions{} }

// boxesHidden is mysteryBoxesHiddenIn(country). Stubbed.
func (d *Deps) boxesHidden(context.Context, string) (bool, error) { return false, errNotPorted }

// BlockedIn is isMysteryBoxBlockedIn. Stubbed.
func BlockedIn(string, []string) bool { return false }

// Exclusions are resolveImageFeedAddonExclusions' answer for a viewer who is not a moderator.
type Exclusions struct {
	DisableMinor, DisablePoi bool
	ExcludedTagIDs           []int
}

// ResolveExclusions is resolveImageFeedAddonExclusions. Stubbed.
func ResolveExclusions([]browsing.Addon, int) Exclusions { return Exclusions{} }
