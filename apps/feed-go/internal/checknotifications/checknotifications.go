// Package checknotifications answers `user.checkNotifications` (checkUserNotificationsHandler,
// src/server/controllers/user.controller.ts) for a signed-in session: the unread notification counts
// per category from the notification service (POST /notifications/count, nothing else), and the
// menu's other badges read from the replica with Node's statements: the viewer's unopened mystery
// boxes, unclaimed prizes, pending sticker and remix placements, and the submissions waiting on their
// review. Each part degrades to zero as Node's does. It writes nothing. DESIGN.md §32.
package checknotifications

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Hand-back reasons of this package (the route's own are in internal/server/checknotifications.go).
const (
	// ReasonEventBox: a held box kind that belongs to an event. Node shows it only through the event's
	// gate (getEventBoxViewer: the event registry, its access rules and the viewer's team), which is
	// not ported.
	ReasonEventBox = "check-notifications-event-box"
	// ReasonBlockedRegions: a blocked-regions entry that is not ASCII. Node trims and upper-cases it
	// with the Unicode rules of String.prototype, which this port does not model.
	ReasonBlockedRegions = "check-notifications-blocked-regions"
	// ReasonCountRedirect: the count answered with a 3xx. fetch follows it; this client calls no path
	// but CountPath.
	ReasonCountRedirect = "check-notifications-count-redirect"
	// ReasonCountRefused: the client's transport refused a request that was not a POST to exactly the
	// count URL (countOnly). Only a defect here builds one; nothing is sent.
	ReasonCountRefused = "check-notifications-count-refused"
	// ReasonCountAnswer: a count answer Node's client throws a TypeError on (a 500, not a
	// NotificationsClientError): an empty body, a value that is not an array or an element that is not
	// an object; or an answer past countBodyLimit.
	ReasonCountAnswer = "check-notifications-count-answer"
	// ReasonCountCategory: a category summarizeUnreadCounts keys otherwise than this port (not a
	// string, not printable ASCII, `all`, `__proto__`, an array index).
	ReasonCountCategory = "check-notifications-count-category"
	// ReasonCountValue: a count `Number()` reads otherwise than as a safe non-negative integer, or
	// counts whose total is past Number.MAX_SAFE_INTEGER.
	ReasonCountValue = "check-notifications-count-value"
)

// The parts of the answer, each degraded to zero on its own failure as Node degrades it
// (feed_go_check_notifications_degraded_total's `part`).
const (
	PartNotifications     = "notifications"
	PartBoxes             = "boxes"
	PartPrizes            = "prizes"
	PartPlacements        = "placements"
	PartCollectionReviews = "collection-reviews"
)

// Parts are every part, in answer order.
var Parts = []string{PartNotifications, PartBoxes, PartPrizes, PartPlacements, PartCollectionReviews}

// Querier runs one statement on the replica (the pool Node's dbRead and kyselyRead read).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// AddonReader reads the browsing-settings addons as getBrowsingSettingAddons does (its defaults when
// the value is absent or unreadable).
type AddonReader interface {
	Addons(ctx context.Context) []browsing.Addon
}

// Deps are what Serve reads.
type Deps struct {
	// Notifications calls the notification service's count (nil: the route is unconfigured).
	Notifications *CountClient
	// Replica answers every statement.
	Replica Querier
	// Addons are the browsing-settings addons the review count's exclusions resolve.
	Addons AddonReader
	// Observe, when set, is called once per part that degraded to zero on a failure of its own.
	Observe func(part string)
	// Now is the clock of the blocked-regions memo (nil: time.Now).
	Now func() time.Time

	regions regionMemo
}

// Request is one call.
type Request struct {
	// ViewerID is the session's user (ctx.user.id).
	ViewerID int
	// MysteryBox is the viewer's `mysteryBox` flag (ctx.features.mysteryBox).
	MysteryBox bool
	// UserMenuV2 is the viewer's `userMenuV2` flag (ctx.features.userMenuV2).
	UserMenuV2 bool
	// Country is getRegion(req).countryCode: x-isuk as GB, else cf-ipcountry ("" when absent). ASCII.
	Country string
	// Levels is requestServableLevels(ctx).
	Levels int
}

// Serve answers checkUserNotificationsHandler for req.ViewerID, a session that is not a moderator:
// the five reads run together, as Node's do. A part that fails on its own degrades to zero, as Node's
// `.catch` and getUserNotificationCount do (Observe is told); the count's hand-backs and
// ReasonEventBox, ReasonBlockedRegions hand the request back; ctx ending is its error.
func Serve(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	var (
		wg                      sync.WaitGroup
		rows                    []Row
		countErr, boxErr        error
		boxes, prizes           int64
		sticker, remix, reviews int64
	)
	degraded := func(part string) {
		if ctx.Err() == nil && d.Observe != nil {
			d.Observe(part)
		}
	}
	wg.Add(5)
	go func() {
		defer wg.Done()
		var err error
		boxes, err = d.heldBoxes(ctx, req)
		var hb *fallback.Error
		switch {
		case errors.As(err, &hb):
			boxErr = err
		case err != nil:
			degraded(PartBoxes)
			boxes = 0
		}
	}()
	go func() {
		defer wg.Done()
		if !req.UserMenuV2 {
			return
		}
		var err error
		if prizes, err = d.unclaimedPrizes(ctx, req.ViewerID); err != nil {
			degraded(PartPrizes)
			prizes = 0
		}
	}()
	go func() {
		defer wg.Done()
		var err error
		rows, err = d.Notifications.Count(ctx, req.ViewerID)
		if errors.Is(err, ErrCountFailed) {
			degraded(PartNotifications)
			rows, err = nil, nil
		}
		countErr = err
	}()
	go func() {
		defer wg.Done()
		var err error
		if sticker, remix, err = d.pendingPlacements(ctx, req.ViewerID); err != nil {
			degraded(PartPlacements)
			sticker, remix = 0, 0
		}
	}()
	go func() {
		defer wg.Done()
		var err error
		if reviews, err = d.pendingReviews(ctx, req.ViewerID, req.Levels); err != nil {
			degraded(PartCollectionReviews)
			reviews = 0
		}
	}()
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if countErr != nil {
		return nil, countErr
	}
	if boxErr != nil {
		return nil, boxErr
	}
	return answer(rows, boxes, prizes, sticker, remix, reviews)
}

// answer is the handler's value: summarizeUnreadCounts(rows) (`all` first, then each lower-cased
// category where it was first set, the last count of a category winning, then unreadCountsAreFloors),
// then the menu's counts.
func answer(rows []Row, boxes, prizes, sticker, remix, reviews int64) (superjson.Object, error) {
	out := superjson.Object{{Key: "all", Val: float64(0)}}
	var all int64
	floors := 0
	for _, r := range rows {
		out.Set(strings.ToLower(r.Category), float64(r.Count))
		all += r.Count
		if all > maxSafe {
			return nil, fallback.Newf(ReasonCountValue, "a total past %d", int64(maxSafe))
		}
		if r.Floor {
			floors = 1
		}
	}
	out.Set("all", float64(all))
	out.Set("unreadCountsAreFloors", float64(floors))
	out.Set("pendingPlacements", float64(sticker+remix))
	out.Set("pendingStickerPlacements", float64(sticker))
	out.Set("pendingRemixSubmissions", float64(remix))
	out.Set("pendingCollectionReviews", float64(reviews))
	out.Set("unopenedBoxes", float64(boxes))
	out.Set("unclaimedPrizes", float64(prizes))
	return out, nil
}

// ---- unopened boxes: countHeldMysteryBoxes(mysteryBoxViewer(ctx)) ---------------------------------

// heldBoxes is countHeldMysteryBoxes for a viewer who is not a moderator: 0 with the flag off or the
// boxes hidden in the viewer's country (mysteryBoxesHiddenIn); else the held rows per box kind
// (HeldCountsSQL), and for any, the kinds' definitions (DefinitionsSQL, Node's itemDefinition
// findMany): the sum of the held rows of each kind found. A kind of an event is ReasonEventBox.
func (d *Deps) heldBoxes(ctx context.Context, req Request) (int64, error) {
	if !req.MysteryBox {
		return 0, nil
	}
	hidden, err := d.boxesHidden(ctx, req.Country)
	if err != nil || hidden {
		return 0, err
	}
	sql, args := HeldCountsSQL(req.ViewerID)
	ids, held, err := heldCounts(ctx, d.Replica, sql, args)
	if err != nil || len(ids) == 0 {
		return 0, err
	}
	rs, err := d.Replica.Query(ctx, DefinitionsSQL, ids)
	if err != nil {
		return 0, err
	}
	defer rs.Close()
	var total int64
	for rs.Next() {
		var id int
		var params []byte
		if err := rs.Scan(&id, &params); err != nil {
			return 0, err
		}
		if IsEventBox(params) {
			return 0, fallback.Newf(ReasonEventBox, "box %d", id)
		}
		total += held[id]
	}
	return total, rs.Err()
}

// heldCounts runs HeldCountsSQL: the box kinds in row order (the Map Node builds) and their counts.
func heldCounts(ctx context.Context, q Querier, sql string, args []any) ([]int, map[int]int64, error) {
	rs, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rs.Close()
	var ids []int
	held := map[int]int64{}
	for rs.Next() {
		var id int
		var n int64
		if err := rs.Scan(&id, &n); err != nil {
			return nil, nil, err
		}
		if _, ok := held[id]; !ok {
			ids = append(ids, id)
		}
		held[id] = n
	}
	return ids, held, rs.Err()
}

// IsEventBox is isEventShopItemData(params): a JSON object whose `event` is a string.
func IsEventBox(params []byte) bool {
	var obj map[string]json.RawMessage
	if json.Unmarshal(params, &obj) != nil || obj == nil {
		return false
	}
	var event string
	return json.Unmarshal(obj["event"], &event) == nil && len(obj["event"]) > 0 && obj["event"][0] == '"'
}

// BlockedRegionsKey is MYSTERY_BOX_BLOCKED_REGIONS_KEY.
const BlockedRegionsKey = "mysteryBox:blockedRegions"

// BlockedRegionsTTL is blockedRegionsForDisplay's memo TTL (createTtlMemo, 60 s, per process).
const BlockedRegionsTTL = time.Minute

// regions is one read of the blocked list: getMysteryBoxBlockedRegions().catch(() => null).
type regions struct {
	// readable is false for Node's null: a failed read or a value that is not an array of strings.
	readable bool
	// codes are the entries trimmed and upper-cased.
	codes []string
	// unported: an entry that is not ASCII (ReasonBlockedRegions).
	unported bool
}

// regionMemo is blockedRegionsForDisplay: one read per BlockedRegionsTTL, shared by every caller
// (single-flight), a failed read kept as unreadable for the TTL as Node keeps its null.
type regionMemo struct {
	mu      sync.Mutex
	set     bool
	value   regions
	expires time.Time
	wait    chan struct{}
}

func (d *Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

// blockedRegions is the memo's value, read once per TTL. The read runs detached from the caller (one
// caller's end must not be remembered as the list's failure); a caller whose ctx ends while it waits
// gets ctx's error.
func (d *Deps) blockedRegions(ctx context.Context) (regions, error) {
	m := &d.regions
	m.mu.Lock()
	if m.set && d.now().Before(m.expires) {
		v := m.value
		m.mu.Unlock()
		return v, nil
	}
	if m.wait == nil {
		w := make(chan struct{})
		m.wait = w
		go func() {
			rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			v := readBlockedRegions(rctx, d.Replica)
			cancel()
			m.mu.Lock()
			m.value, m.set, m.expires, m.wait = v, true, d.now().Add(BlockedRegionsTTL), nil
			m.mu.Unlock()
			close(w)
		}()
	}
	w := m.wait
	m.mu.Unlock()
	select {
	case <-w:
		m.mu.Lock()
		defer m.mu.Unlock()
		return m.value, nil
	case <-ctx.Done():
		return regions{}, ctx.Err()
	}
}

// BlockedRegionsSQL reads the KeyValue row (Node's keyValue.findUnique, `select: { value: true }`).
const BlockedRegionsSQL = `SELECT "value" FROM "KeyValue" WHERE "key" = $1`

// readBlockedRegions is getMysteryBoxBlockedRegions: no row is an empty list; a value that is not an
// array of strings, or a failed read, is unreadable (Node's throw, caught to null).
func readBlockedRegions(ctx context.Context, q Querier) regions {
	rs, err := q.Query(ctx, BlockedRegionsSQL, BlockedRegionsKey)
	if err != nil {
		return regions{}
	}
	defer rs.Close()
	var raw []byte
	found := false
	for rs.Next() {
		if err := rs.Scan(&raw); err != nil {
			return regions{}
		}
		found = true
	}
	if rs.Err() != nil {
		return regions{}
	}
	if !found {
		return regions{readable: true}
	}
	return parseBlockedRegions(raw)
}

// parseBlockedRegions is the value check and `code.trim().toUpperCase()` of each entry.
func parseBlockedRegions(raw []byte) regions {
	var list []any
	if json.Unmarshal(raw, &list) != nil || list == nil {
		return regions{}
	}
	out := regions{readable: true, codes: make([]string, 0, len(list))}
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			return regions{}
		}
		if !isASCII(s) {
			out.unported = true
		}
		out.codes = append(out.codes, strings.ToUpper(jsTrimASCII(s)))
	}
	return out
}

// boxesHidden is mysteryBoxesHiddenIn(country): an unreadable list hides the boxes; an empty one
// shows them; else isMysteryBoxBlockedIn.
func (d *Deps) boxesHidden(ctx context.Context, country string) (bool, error) {
	r, err := d.blockedRegions(ctx)
	if err != nil {
		return false, err
	}
	if !r.readable {
		return true, nil
	}
	if r.unported {
		return false, fallback.New(ReasonBlockedRegions)
	}
	return BlockedIn(country, r.codes), nil
}

// BlockedIn is isMysteryBoxBlockedIn for an ASCII country: no list blocks nothing; with one, a
// country that is absent, not two letters, or XX (unknown) is blocked, else a listed one.
func BlockedIn(country string, blocked []string) bool {
	if len(blocked) == 0 {
		return false
	}
	code := strings.ToUpper(jsTrimASCII(country))
	if len(code) != 2 || code[0] < 'A' || code[0] > 'Z' || code[1] < 'A' || code[1] > 'Z' || code == "XX" {
		return true
	}
	return slices.Contains(blocked, code)
}

// jsTrimASCII is String.prototype.trim over the ASCII whitespace it strips (a non-ASCII value is
// handed back before it gets here).
func jsTrimASCII(s string) string { return strings.Trim(s, " \t\n\v\f\r") }

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

// ---- unclaimed prizes, pending placements -------------------------------------------------------

// unclaimedPrizes is countUnclaimedPrizes (PrizesSQL, executeTakeFirstOrThrow: no row is an error).
func (d *Deps) unclaimedPrizes(ctx context.Context, userID int) (int64, error) {
	rs, err := d.Replica.Query(ctx, PrizesSQL, userID)
	if err != nil {
		return 0, err
	}
	defer rs.Close()
	if !rs.Next() {
		if err := rs.Err(); err != nil {
			return 0, err
		}
		return 0, errors.New("no result")
	}
	var n int64
	if err := rs.Scan(&n); err != nil {
		return 0, err
	}
	rs.Close()
	return n, rs.Err()
}

// pendingPlacements is getPendingPlacementCounts (PlacementsSQL): the `sticker` and `remixGallery`
// surfaces' counts, 0 for one with no row.
func (d *Deps) pendingPlacements(ctx context.Context, ownerID int) (sticker, remix int64, err error) {
	sql, args := PlacementsSQL(ownerID)
	rs, err := d.Replica.Query(ctx, sql, args...)
	if err != nil {
		return 0, 0, err
	}
	defer rs.Close()
	for rs.Next() {
		var surface string
		var n int64
		if err := rs.Scan(&surface, &n); err != nil {
			return 0, 0, err
		}
		switch surface {
		case "sticker":
			sticker = n
		case "remixGallery":
			remix = n
		}
	}
	return sticker, remix, rs.Err()
}

// ---- pending collection reviews: getPendingCollectionReviewCounts --------------------------------

// pendingReviews is getPendingCollectionReviewCounts({ userId, levels, views: { asOwner: true,
// asModerator: false } }).total: the exclusions resolved for the viewer at levels
// (resolveReviewQueueExclusions), then ReviewsSQL, its rows' counts summed.
func (d *Deps) pendingReviews(ctx context.Context, userID, levels int) (int64, error) {
	var addons []browsing.Addon
	if d.Addons != nil {
		addons = d.Addons.Addons(ctx)
	} else {
		addons = browsing.DefaultAddons
	}
	sql, args := ReviewsSQL(userID, levels, ResolveExclusions(addons, levels))
	rs, err := d.Replica.Query(ctx, sql, args...)
	if err != nil {
		return 0, err
	}
	defer rs.Close()
	var total int64
	for rs.Next() {
		var collectionID int
		var pending int64
		if err := rs.Scan(&collectionID, &pending); err != nil {
			return 0, err
		}
		total += pending
	}
	return total, rs.Err()
}

// Exclusions are resolveImageFeedAddonExclusions' answer for a viewer who is not a moderator.
type Exclusions struct {
	DisableMinor, DisablePoi bool
	// ExcludedTagIDs are the addons' tag ids, each once, in first-seen order.
	ExcludedTagIDs []int
}

// ResolveExclusions is resolveImageFeedAddonExclusions({ browsingLevel: levels, viewer: { id,
// isModerator: false } }): the addons resolved at `onlySelectableLevels(levels || PG) || PG`, the
// target carrying no owner scope, so the tag ids always apply.
func ResolveExclusions(addons []browsing.Addon, levels int) Exclusions {
	level := levels
	if level == 0 {
		level = browsing.PublicLevels
	}
	level = browsing.OnlySelectable(level)
	if level == 0 {
		level = browsing.PublicLevels
	}
	r := browsing.ResolveAddons(addons, level, false, "")
	out := Exclusions{DisableMinor: r.DisableMinor, DisablePoi: r.DisablePoi}
	seen := map[int]bool{}
	for _, id := range r.ExcludedTagIDs {
		if !seen[id] {
			seen[id] = true
			out.ExcludedTagIDs = append(out.ExcludedTagIDs, id)
		}
	}
	return out
}
