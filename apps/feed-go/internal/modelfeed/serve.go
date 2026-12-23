package modelfeed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// imagesPerModelSlim is GET_ALL_IMAGES_PER_MODEL_SLIM (src/server/utils/model-getall-images.ts):
// the slim cap production serves (getAllModelImagesSlim on). The flag-off 12-image cap is not ported.
const imagesPerModelSlim = 6

// maxLoops is getModelsFeed's page loop bound (`loopCount < 3`).
const maxLoops = 3

// Querier is the replica (a *pgxpool.Pool satisfies it).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Sources are the cache readers (implemented by *hydrate.Sources).
type Sources interface {
	ModelPage(ctx context.Context, req hydrate.ModelPageRequest) (*hydrate.ModelPage, error)
	VersionImages(ctx context.Context, versionIDs []int) (map[int][]superjson.Object, error)
	CreatorMemberships(ctx context.Context, userIDs []int) (map[int]bool, error)
	// CreatorMembershipsComputed is CreatorMemberships with its misses computed
	// (hydrate.Sources.CreatorMembershipsComputed), read only with Config.ServeMembershipMiss.
	CreatorMembershipsComputed(ctx context.Context, userIDs []int) (map[int]bool, error)
	UserIDByUsername(ctx context.Context, username string) (int, bool, error)
	// FollowedUserIDs is the ids the user follows, read from the replica (hydrate.Sources).
	FollowedUserIDs(ctx context.Context, userID int) ([]int, error)
	// OfficialModels is getOfficialModelIds (hydrate.Sources.OfficialModels).
	OfficialModels(ctx context.Context) ([]hydrate.OfficialModel, error)
}

// NewCreatorBoards reads a "new & upcoming" board's creator ids (implemented by
// *feed.NewCreatorBoards: a fresh cached entry, else a fallback).
type NewCreatorBoards interface {
	UserIDs(ctx context.Context, boardID string) ([]int, error)
}

// Gallery reads the cached gallery settings the showcase hold reads (implemented by
// *feed.GalleryStore).
type Gallery interface {
	SettingsMany(ctx context.Context, modelIDs []int) (map[int]*feed.GallerySettings, error)
}

// Config is the flags model.getAll reads, mirrored (DESIGN.md §15.3). Only the state production
// runs is ported: a mirror that reads off makes every request the `flag-off-state` fallback.
type Config struct {
	// BaseModelMetrics mirrors `base-model-feed-metrics` (on: the per-base-model metric tables back
	// a base-model filter).
	BaseModelMetrics bool
	// ImagesSlim mirrors the `getAllModelImagesSlim` feature (Flipt `get-all-model-images-slim`; on:
	// 6 images per model by the coverage slice).
	ImagesSlim bool
	// CoverageNext mirrors `generation-coverage-next`; LoadingOpenToAll mirrors
	// `generation-loading-open-to-all` (both on: canGenerate reads coveredNext, every viewer a member).
	CoverageNext     bool
	LoadingOpenToAll bool
	// VisibleDecorationEvents is FEED_GO_DECORATION_EVENTS (as the image feed reads it).
	VisibleDecorationEvents map[string]bool
	// Ports are the input shapes served behind their own switch (ParseWith), all off by default.
	Ports Ports
	// ServeUserCosmeticsMiss is FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS (default off): compute an
	// owner's user-cosmetics miss (hydrate.ModelPageRequest.ComputeUserCosmetics) instead of the
	// `user-cosmetics-miss` fallback.
	ServeUserCosmeticsMiss bool
	// ServeMembershipMiss is FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS (default off): compute an owner's
	// creator-membership miss (Sources.CreatorMembershipsComputed) instead of the `membership-miss`
	// fallback.
	ServeMembershipMiss bool
	// ServeGallerySettingsMiss is FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS (default off): answer a
	// gallery-settings key absent from the cache on the showcase hold from the model's row
	// (Deps.GalleryHolds, feed.HoldComputingGallery), as getShowcaseHeldLevels' rebuild decides the
	// hold, instead of the `gallery-settings-miss` fallback.
	ServeGallerySettingsMiss bool
	// ServeLevelAbsent is FEED_GO_GETALL_SERVE_LEVEL_ABSENT (default off): a signed-in request with no
	// `browsingLevel` is read at the viewer's saved level (Request.ViewerLevel, which the server fills
	// only with this on) instead of the `model-level-absent` fallback.
	ServeLevelAbsent bool
	// ServePersonalLeadFailed is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED (default off): answer as
	// getPersonalLeadModelIds does a flagged viewer's lead read that fails (page 1: no lead, nothing
	// computed or written; a later page: no exclusion) and, on page 1, a compute that fails (a database
	// error, or a follow list whose fill failed: `'failed'`, no lead, nothing written), instead of the
	// model-getall-personal-hot-lead-read-failed / -failed / user-follows-miss hand-backs.
	ServePersonalLeadFailed bool
	// ServePendingHeld is FEED_GO_GETALL_SERVE_PENDING_HELD (default off): the `pending` image read
	// applies getImagesForModelVersion's review-hold rule (pendingImageQuery.Held).
	ServePendingHeld bool
	// HandBackPendingHeld is FEED_GO_GETALL_HANDBACK_PENDING_HELD (default off): with ServePendingHeld
	// off, a `pending` page whose image read the rule changes (pendingImageQuery.heldDiffers) falls
	// back, ReasonPendingHeld, instead of being answered without it.
	HandBackPendingHeld bool
}

// Deps are model.getAll's collaborators.
type Deps struct {
	DB      Querier
	Sources Sources
	Gallery Gallery
	// Addons returns the browsing-settings addons (system redis, or the defaults).
	Addons func(context.Context) []browsing.Addon
	// Blocked is the blocked browsing tag list, shared with image.getInfinite (one memo, as in Node).
	Blocked *feed.BlockedTags
	// NewCreators reads the "new & upcoming" boards `newCreators` filters by (nil: such a request
	// falls back, `new-creators-unconfigured`).
	NewCreators NewCreatorBoards
	// PersonalLeads reads a viewer's cached personal Hot lead, which a later page of a flagged viewer's
	// Hot feed excludes (Request.PersonalLeadCursor; nil: such a page falls back,
	// ReasonPersonalLeadReadFailed).
	PersonalLeads PersonalLeads
	// PersonalLeadPage1 computes and caches a flagged viewer's lead for page 1 of their Hot feed
	// (Request.PersonalLeadFirstPage; nil: such a page falls back, ReasonPersonalHotLead).
	PersonalLeadPage1 *PersonalLeadPage1
	// ObservePersonalLead, when set, counts each PersonalLeadMissCases case Config.ServePersonalLeadFailed
	// answers (feed_go_personal_lead_miss_total).
	ObservePersonalLead func(miss string)
	// ObservePersonalLeadCompute, when set, times each page 1 lead compute by its
	// PersonalLeadComputeOutcomes outcome (feed_go_personal_lead_compute_seconds).
	ObservePersonalLeadCompute func(outcome string, took time.Duration)
	// Tx opens shape 5's read-only transaction (the replica pool; nil: shape 5 is skipped,
	// skipped_no_tx). MultiBaseMerge is the MultiBaseMergeFlag switch (nil: off).
	// MultiBaseMergeTimeout is shape 5's statement_timeout (0: multiBaseMergeTimeout).
	Tx                    TxBeginner
	MultiBaseMerge        Switch
	MultiBaseMergeTimeout time.Duration
	// ObserveMultiBaseMerge, when set, times each multi-pick Hot page by its MultiBaseMergeOutcomes
	// outcome and legs label (feed_go_multi_base_merge_seconds; skips observe 0).
	ObserveMultiBaseMerge func(outcome, legs string, took time.Duration)
	// LogMultiBaseMerge, when set, writes a failed shape-5 page's line (server.EventLog.MultiBaseMerge,
	// rate-limited per outcome and legs label); attrs is called only for a line it writes.
	LogMultiBaseMerge func(ctx context.Context, outcome, legs string, attrs func() []slog.Attr)
	// Primary is the primary database (Node's dbWrite), read only by a creator name (`username ||
	// user`) the replica has no user for (FEED_GO_GETALL_SERVE_USERNAME_MISS sets it): a user there is
	// the creator filter, none getModelsRaw's 404 (userNotFound, written by the server behind the same
	// switch); nil = that miss falls back (`model-username-miss`).
	Primary hydrate.Querier
	// Search answers the text search (`query`, Ports.Query): the search index the Node app's
	// searchClient reads. nil = not configured (such a request falls back, `input-query`).
	Search v1models.ModelSearcher
	// GalleryHolds computes a gallery-settings miss's hold (Config.ServeGallerySettingsMiss); nil = not
	// configured (the miss falls back).
	GalleryHolds feed.GalleryHoldSource
	// Featured reads the featured list `isFeatured` filters by (Ports.IsFeatured); nil = not
	// configured (such a request falls back, `featured-models-unconfigured`).
	Featured FeaturedModels
	// PendingTags reads a pending request's image tag ids (Ports.Pending, beside excluded tags); nil =
	// not configured (such a page falls back, `pending-tags-unconfigured`).
	PendingTags PendingTags
	Config      Config
	Now         func() time.Time
}

// holdGallery is the gallery the showcase hold reads: Gallery, computing an absent gallery-settings
// key's hold when Config.ServeGallerySettingsMiss is on, GalleryHolds is set and Gallery is the
// settings store (feed.HoldComputingGallery). Otherwise the miss falls back as it always has.
func (d *Deps) holdGallery() Gallery {
	if !d.Config.ServeGallerySettingsMiss || d.GalleryHolds == nil {
		return d.Gallery
	}
	store, ok := d.Gallery.(*feed.GalleryStore)
	if !ok {
		return d.Gallery
	}
	return feed.HoldComputingGallery(store, d.GalleryHolds)
}

// Viewer is the session user; nil in a Request when signed out or banned.
type Viewer struct {
	ID          int
	Username    string
	IsModerator bool
	// KeyUser: the viewer is an API key's user read without the owner's view (credentialViews: any key
	// but a full-scope personal one; withModeratorRightsFor has already cleared IsModerator). As
	// getModelsFeed reads such a key (modelFeedQueryOptions' `heldViewer: isSessionOrFullUserKey(ctx)`,
	// getModelsRaw's `ownerView`): the owner's carve-outs of the taken-down, poi and minor clauses
	// (ownerViewOrModerator) and of the showcase hold (`holdExempt`) are no one's; every other read of
	// the user's id (hidden, followed, collections, excluded tags, metric privacy, the image filter) is
	// the session's.
	KeyUser bool
}

// Request is one call.
type Request struct {
	Input  *Input
	Viewer *Viewer
	// Cap is the domain cap (browsing.DomainCap); 0 = uncapped.
	Cap int
	// ViewerLevel is getRequestBrowsingLevel for the signed-in viewer (browsing.RequestLevel: their
	// saved level, SFW where NSFW is not viewable, PG with mature content off), the level
	// resolveRequestBrowsingLevels fills a request with no `browsingLevel` with. 0 = not read: the
	// server reads it only with Config.ServeLevelAbsent on and the saved preferences readable
	// (auth.SessionUser.BrowsingPrefsUnread unset); such a request then falls back
	// (`model-level-absent`), as before.
	ViewerLevel int
	// ViewerLevelUnread: with Config.ServeLevelAbsent on, the viewer's saved browsingLevel or
	// showNsfw is of another kind (auth.SessionUser.BrowsingPrefsUnread), so ViewerLevel was not
	// read. A request with no level then falls back under its own reason, ReasonLevelPrefsUnread,
	// so the signed-in leftover is countable apart from the crawler's `model-level-absent`.
	ViewerLevelUnread bool
	// BoardColor is the request's board color (getRequestBoardDomainColor): which "new & upcoming"
	// board `newCreators` reads.
	BoardColor string
	// PersonalLeadCursor: the viewer is one the `personal-hot-lead` flag is on for, on a page of a feed
	// Node leads (Input.PersonalHotLeadEligible), and FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR is on.
	// Serve then answers a later page (a cursor) with the viewer's cached lead excluded, as
	// getPersonalLeadModelIds answers `firstPage: false`; page 1 (no cursor) with this mark falls back
	// (ReasonPersonalHotLead): page 1 is PersonalLeadFirstPage's.
	PersonalLeadCursor bool
	// PersonalLeadFirstPage: the same viewer and feed on page 1 (no cursor), with
	// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 on. Serve then leads the page with the viewer's lead as
	// getPersonalLeadModelIds answers `firstPage: true` (personalLeadFirstPage): the cached entry, or one
	// computed under Node's budget and cached for the later pages.
	PersonalLeadFirstPage bool
	// PersonalLeadNoCompute (a shadow sample, which Node has already answered) hands back a page 1 whose
	// lead is not cached instead of computing and caching one.
	PersonalLeadNoCompute bool
}

// Answer is one computed answer.
type Answer struct {
	// Value is `{ items, nextCursor }` as getModelsFeed returns it.
	Value superjson.Object
	// Trivial: no model row was loaded (limit 0, a blocked tag, pages the query answered empty).
	Trivial bool
	// Uncacheable: a shape-5 scroll ended early because shape 5 failed on it, a transient answer no
	// shared cache may keep (signed-out viewers with the same filters walk the same cursors).
	Uncacheable bool
}

// Serve is getModelsInfiniteHandler for the supported subset, then getModelsFeed. The
// official-checkpoint pin (Hot with a base-model filter) leads the first page only; pinned items do
// not count towards `limit` and are excluded from every loop page, so a cursor never re-emits them.
// A flagged viewer's later page (Request.PersonalLeadCursor) also excludes their cached lead; their
// page 1 (Request.PersonalLeadFirstPage) leads with it, ahead of the official pin, and excludes it.
func Serve(ctx context.Context, d *Deps, req Request) (*Answer, error) {
	in := req.Input
	level, err := resolveLevel(in, req)
	if err != nil {
		return nil, err
	}
	if c := d.Config; !c.BaseModelMetrics || !c.ImagesSlim || !c.CoverageNext || !c.LoadingOpenToAll {
		// A flag in the state production does not run: not ported (DESIGN.md §15.3).
		return nil, fallback.New("flag-off-state")
	}
	now := clock.Now()
	if d.Now != nil {
		now = d.Now()
	}
	var pinnedIDs []int
	// `input.sort === ModelSort.Hot && input.baseModels?.length && !input.query`.
	if in.Sort == SortHot && len(in.BaseModels) > 0 && in.Query == "" {
		official, err := d.Sources.OfficialModels(ctx)
		if err != nil {
			return nil, err
		}
		for _, m := range official {
			if m.Type == "Checkpoint" {
				pinnedIDs = append(pinnedIDs, m.ID)
			}
		}
	}
	officialIDs := pinnedIDs
	var leadIDs []int
	switch {
	case req.PersonalLeadCursor:
		lead, err := personalLeadExclusion(ctx, d, req, level)
		if err != nil {
			return nil, err
		}
		pinnedIDs = leadFirst(lead, pinnedIDs)
	case req.PersonalLeadFirstPage:
		if leadIDs, err = personalLeadFirstPage(ctx, d, req, level); err != nil {
			return nil, err
		}
		pinnedIDs = leadFirst(leadIDs, pinnedIDs)
	}
	var pinned []any
	loaded := false
	// One board read for the whole request, made where the first page reaches it.
	board := &newCreatorsRead{color: req.BoardColor}
	// And one read of the featured list (`isFeatured`).
	featured := &featuredRead{}
	if in.Cursor == "" {
		// Page 1: `fetchPinned(leadIds)`, its items in the lead's own order, then
		// `fetchPinned(officialIds.filter((id) => !leadIds.includes(id)))` in the query's Hot order.
		if len(leadIDs) > 0 {
			page, err := servePage(ctx, d, in, level, "", req.Viewer, now, pageScope{take: len(leadIDs), only: leadIDs, board: board, featured: featured})
			if err != nil {
				return nil, err
			}
			pinned, loaded = inLeadOrder(page.items, leadIDs), page.loaded
		}
		if rest := without(officialIDs, leadIDs); len(rest) > 0 {
			page, err := servePage(ctx, d, in, level, "", req.Viewer, now, pageScope{take: len(rest), only: rest, board: board, featured: featured})
			if err != nil {
				return nil, err
			}
			pinned, loaded = append(pinned, page.items...), loaded || page.loaded
		}
	}
	items := make([]any, 0, len(pinned)+in.Limit)
	var nextCursor any = superjson.Undefined{}
	cursor := in.Cursor
	var results []any
	uncacheable := false
	for loop := 0; len(results) < in.Limit && loop < maxLoops; {
		page, err := servePage(ctx, d, in, level, cursor, req.Viewer, now, pageScope{take: in.Limit, exclude: pinnedIDs, board: board, featured: featured})
		if errors.Is(err, errMergeCursorLost) {
			// Items already served (pinned included) stand, with the cursor after them; with none, the
			// feed ends. Never an empty page with a cursor, nor a 503: the /models loader refetches both
			// at once for as long as it is in view.
			if len(results) == 0 && len(pinned) == 0 {
				nextCursor = superjson.Undefined{}
			}
			uncacheable = true
			break
		}
		if err != nil {
			return nil, err
		}
		results = append(results, page.items...)
		loaded = loaded || page.loaded
		if page.next == "" {
			break
		}
		cursor = page.next
		if nextCursor, err = cursorWire(in.Sort, page.next); err != nil {
			return nil, err
		}
		loop++
	}
	items = append(append(items, pinned...), results...)
	return &Answer{
		Value:       superjson.Object{{Key: "items", Val: items}, {Key: "nextCursor", Val: nextCursor}},
		Trivial:     !loaded,
		Uncacheable: uncacheable,
	}, nil
}

// personalLeadExclusion is getPersonalLeadIdsForFeed's answer for a flagged viewer's later page: the
// lead ids cached for the viewer at the request's resolved level (getModelsInfiniteHandler's
// input.browsingLevel), which getModelsFeed then excludes from every loop page beside the official
// pin. A level of 0 is Node's `!browsingLevel`: no lead, nothing read. Page 1 never reaches this read
// (personalLeadFirstPage answers it, with Request.PersonalLeadFirstPage).
func personalLeadExclusion(ctx context.Context, d *Deps, req Request, level int) ([]int, error) {
	if req.Input.Cursor == "" || req.Viewer == nil {
		return nil, fallback.New(ReasonPersonalHotLead)
	}
	if level == 0 {
		return nil, nil
	}
	if d.PersonalLeads == nil {
		return nil, fallback.New(ReasonPersonalLeadReadFailed)
	}
	ids, err := d.PersonalLeads.LeadIDs(ctx, req.Viewer.ID, level)
	if err != nil && personalLeadUnavailable(ctx, d, err) {
		// `cached === 'unavailable'`: a later page excludes nothing.
		return nil, nil
	}
	return ids, err
}

// cursorWire is a page's nextCursor as Node hands it on: the row's cursorId, a CONCAT string for every
// multi-field sort and, for Recently Added, the bare `ci."id"` column, an int4 node-postgres reads as
// a JS number (the query selects it as text).
func cursorWire(sort, next string) (any, error) {
	if sort != SortRecentlyAdded {
		return next, nil
	}
	n, err := strconv.ParseInt(next, 10, 32)
	if err != nil {
		return nil, fallback.Safef("model-cursor", "an item id that is not an int4")
	}
	return n, nil
}

// pageScope is what one getModelsWithImagesAndModelVersions call of getModelsFeed varies: its take
// (`limit`), and the pin's onlyModelIds / excludeModelIds; board is the request's "new & upcoming"
// board read, shared by every call.
type pageScope struct {
	take          int
	only, exclude []int
	board         *newCreatorsRead
	// featured is the request's read of the featured list (`isFeatured`), shared by every call.
	featured *featuredRead
}

// newCreatorsRead is a request's read of its "new & upcoming" board (`newCreators`): getModelsRaw
// reads it through fetchThroughCache on every call, so every page of a request reads the same fresh
// entry; here it is read once, on the first page that reaches getModelsRaw's read, and kept for the
// later pages. A miss, a stale entry or a failed read is the reader's fallback.
type newCreatorsRead struct {
	color string // the request's board color (getRequestBoardDomainColor)
	done  bool
	ids   []int
}

func (b *newCreatorsRead) userIDs(ctx context.Context, d *Deps) ([]int, error) {
	if b.done {
		return b.ids, nil
	}
	if d.NewCreators == nil {
		return nil, fallback.New("new-creators-unconfigured")
	}
	ids, err := d.NewCreators.UserIDs(ctx, feed.NewCreatorModelBoardID(b.color))
	if err != nil {
		return nil, err
	}
	b.done, b.ids = true, ids
	return ids, nil
}

// ReasonLevelPrefsUnread is a signed-in request with no `browsingLevel` whose saved preferences are of
// a kind getServerBrowsingLevel's JavaScript truthiness is not reproduced for (Request.ViewerLevelUnread).
const ReasonLevelPrefsUnread = "model-level-prefs-unread"

// resolveLevel is resolveRequestBrowsingLevels after applyDomainFeature: a signed-in caller with no
// level gets their saved one (Request.ViewerLevel; not read: falls back), which the domain cap then
// clamps (it is not held to the viewer again: getServerBrowsingLevel already held it); a sent level
// is held to the viewer (stripBlockedForNonModerator), then the domain cap clamps it (an absent or
// disjoint level becomes the cap). Uncapped and absent signed out is a verified crawler's request,
// which still falls back.
func resolveLevel(in *Input, req Request) (int, error) {
	if in.BrowsingLevel == nil {
		if req.Viewer != nil {
			if req.ViewerLevel == 0 {
				if req.ViewerLevelUnread {
					return 0, fallback.New(ReasonLevelPrefsUnread)
				}
				return 0, fallback.New("model-level-absent")
			}
			return browsing.ClampToCap(req.ViewerLevel, req.Cap), nil
		}
		if req.Cap == 0 {
			return 0, fallback.New("model-level-absent")
		}
		return req.Cap, nil
	}
	level := browsing.ForViewer(*in.BrowsingLevel, req.Viewer != nil && req.Viewer.IsModerator)
	if req.Cap != 0 {
		return browsing.ClampToCap(level, req.Cap), nil
	}
	return level, nil
}

type page struct {
	items  []any
	next   string
	loaded bool
}

// modelRow is one row of the page query.
type modelRow struct {
	ID              int
	Name            string
	SfwName         *string
	CoverImageID    *int
	SfwCoverImageID *int
	Type            string
	Minor           bool
	SfwOnly         bool
	Poi             bool
	Nsfw            bool
	NsfwLevel       int
	// ModelNsfwLevel is the model's own level (the face reads it); NsfwLevel is the metric copy.
	ModelNsfwLevel int
	Status         string
	CreatedAt      time.Time
	LastVersionAt  *time.Time
	PublishedAt    *time.Time
	Locked         bool
	Meta           []byte
	Mode           *string
	Availability   string
	Rank           []byte
	UserID         int
	CursorID       *string
}

func scanModelRows(rows pgx.Rows) ([]modelRow, error) {
	defer rows.Close()
	var out []modelRow
	for rows.Next() {
		var r modelRow
		if err := rows.Scan(&r.ID, &r.Name, &r.SfwName, &r.CoverImageID, &r.SfwCoverImageID, &r.Type, &r.Minor,
			&r.SfwOnly, &r.Poi, &r.Nsfw, &r.NsfwLevel, &r.ModelNsfwLevel, &r.Status, &r.CreatedAt, &r.LastVersionAt, &r.PublishedAt,
			&r.Locked, &r.Meta, &r.Mode, &r.Availability, &r.Rank, &r.UserID, &r.CursorID); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// feedItem is one getModelsRaw item, before getModelsWithImagesAndModelVersions maps it.
type feedItem struct {
	row        *modelRow
	name       string // the face's name
	hasSfwFace bool
	// showSfwFace is whether this request shows .com faces (showsSfwFace of its level).
	showSfwFace bool
	// version is the one version the card shows (getModelsRaw keeps the first without `details`), in
	// the cached record's key order.
	version   superjson.Object
	versionID int
	// baseModels is the distinct base models of the visible versions.
	baseModels []any
	hashes     []any
	tagIDs     []int
	user       superjson.Object
	cosmetic   any
	decoration any
	gate       *paidGate
	privacy    metaPrivacy
}

type paidGate struct {
	deadline *time.Time
	// versionIDs are the model's versions behind a live gate (getModelPaidAccessGates' versionIds).
	versionIDs []int
}

// rawInput is getModelsRaw's view of the input after enforceBlockedBrowsingTagsForModels.
type rawInput struct {
	disablePoi, disableMinor bool
	// excluded is the resolved excludedTagIds; nil when the input has none and the addons add none
	// (the image filter tests the list for presence, the SQL for length).
	excluded []int
}

// servePage is one getModelsWithImagesAndModelVersions call.
func servePage(ctx context.Context, d *Deps, in *Input, level int, cursor string, viewer *Viewer, now time.Time, scope pageScope) (*page, error) {
	viewerID, isMod := 0, false
	if viewer != nil {
		viewerID, isMod = viewer.ID, viewer.IsModerator
	}
	// enforceBlockedBrowsingTagsForModels: any blocked tag name is an empty page; then the addons.
	if len(in.Tags) > 0 {
		if d.Blocked == nil {
			return nil, fallback.New("blocked-tags-unconfigured")
		}
		blocked, err := d.Blocked.Names(ctx)
		if err != nil {
			return nil, err
		}
		for _, name := range in.Tags {
			if blocked[strings.ToLower(name)] {
				return &page{items: []any{}}, nil
			}
		}
	}
	raw := resolveAddons(in, level, d.Addons(ctx), viewer)

	// The text search, on every page (getModelsRaw searches on each call), before the tag and creator
	// lookups: no hit is an empty page with no other read.
	// A creator's or a collection's name query (nameQuery) is matched in SQL instead: no search call.
	var searchIDs []int
	if in.Query != "" && in.NameQuery == "" && (!in.HasIDs || len(in.IDs) == 0) {
		var err error
		if searchIDs, err = d.searchModelIDs(ctx, in.Query, level, scope.take); err != nil {
			return nil, err
		}
		if len(searchIDs) == 0 {
			return &page{items: []any{}}, nil
		}
	}

	var tagIDs []int
	for _, name := range in.Tags {
		id, found, err := hydrate.TagIDByName(ctx, d.DB, name)
		if err != nil {
			return nil, err
		}
		if found {
			tagIDs = append(tagIDs, id)
		} else if len(in.Tags) > 1 {
			// One name no tag has adds no filter; among several, no model carries it.
			return &page{items: []any{}}, nil
		}
	}
	targetUserID := 0
	if name := in.creatorName(); name != "" {
		id, found, err := d.Sources.UserIDByUsername(ctx, name)
		if err != nil {
			return nil, err
		}
		if !found {
			// `?? (await dbWrite.user.findUnique(userFindArgs))`: the primary next (with
			// FEED_GO_GETALL_SERVE_USERNAME_MISS), and the 404 for a name neither holds.
			if d.Primary == nil {
				return nil, fallback.New("model-username-miss")
			}
			if id, found, err = hydrate.UserIDByUsername(ctx, d.Primary, name); err != nil {
				return nil, err
			}
			if !found {
				return nil, userNotFound()
			}
		}
		targetUserID = id
	}
	var follows []int
	followed := in.Followed && viewerID != 0
	if followed {
		// `followed && sessionUser?.id`: the viewer's Follow rows on the replica (Node's dbRead read),
		// after the creator lookup, as Node orders them.
		var err error
		if follows, err = d.Sources.FollowedUserIDs(ctx, viewerID); err != nil {
			return nil, err
		}
	}
	// `newCreators`: the board of the request's board color, after the follows and before the
	// collection check, as getModelsRaw orders them. Global per domain, so unlike `followed` it turns
	// neither hidePrivateModels nor the cache policy.
	var board []int
	if in.NewCreators {
		if scope.board == nil {
			return nil, fallback.New("new-creators-unconfigured")
		}
		var err error
		if board, err = scope.board.userIDs(ctx, d); err != nil {
			return nil, err
		}
	}
	// `availability`, after the creator lookup and the boards, before the featured read and the
	// collection check (getModelsRaw's order): `Private` lists only to the listed creator themself
	// (`listedUserId === sessionUser.id`) and moderators; anyone else gets Node's
	// throwAuthorizationError (a 401), handed back.
	if in.Availability == "Private" && !isMod && (viewerID == 0 || targetUserID != viewerID) {
		return nil, fallback.New("model-availability-private")
	}
	// `isFeatured`: getFeaturedModels, after supportsGeneration (whose coverage audience is the
	// request's, read nothing here) and before the collection check.
	var featuredIDs []int
	if in.IsFeatured {
		var err error
		if featuredIDs, err = scope.featured.modelIDs(ctx, d); err != nil {
			return nil, err
		}
	}
	if in.CollectionID != 0 {
		// Node checks the collection after the tag/creator lookups (an unknown creator stays a 404)
		// and before parsing the cursor, on every page of its loop.
		read, err := collectionReadable(ctx, d.DB, in.CollectionID, viewerID)
		if err != nil {
			return nil, err
		}
		if !read {
			return &page{items: []any{}}, nil
		}
	}
	// `!ids && !username && !user && !followed && !collectionId`: `ids` present at all, `[]` included,
	// and `followed` signed out too. The page query reads it under Hide Paid, a price range and
	// Download Available (PageQuery.HidePrivate), the per-row transform for the versions it lists.
	hidePrivateModels := !in.HasIDs && in.Username == "" && in.User == "" && !in.Followed && in.CollectionID == 0
	q := PageQuery{
		Take: scope.take, Sort: in.Sort, BrowsingLevel: level, ViewerID: viewerID,
		IsModerator: isMod, Archived: in.Archived, DisablePoi: raw.disablePoi, DisableMinor: raw.disableMinor,
		ExcludedTagIDs: raw.excluded, TagIDs: tagIDs, FromPlatform: in.FromPlatform, TargetUserID: targetUserID,
		Types: in.Types, BaseModels: in.BaseModels,
		CheckpointType: in.CheckpointType, AllowCommercialUse: in.AllowCommercialUse,
		AllowDerivatives: in.AllowDerivatives, AllowDifferentLicense: in.AllowDifferentLicense,
		AllowNoCredit: in.AllowNoCredit, EarlyAccess: in.EarlyAccess, PaidAccess: in.PaidAccess,
		HidePaid: in.HidePaid, HidePrivate: hidePrivateModels, OnSale: in.OnSale, ExcludedUserIDs: in.ExcludedUserIDs, FileFormats: in.FileFormats,
		CollectionID: in.CollectionID, CollectionTagID: in.CollectionTagID,
		OnlyModelIDs: scope.only, ExcludeModelIDs: scope.exclude,
		IDs: in.IDs, Followed: followed, FollowedUserIDs: follows,
		NewCreators: in.NewCreators, NewCreatorUserIDs: board,
		SearchIDs: searchIDs, Hidden: in.Hidden && viewerID != 0,
		Availability: in.Availability, SupportsGeneration: in.SupportsGeneration, FeaturedModelIDs: featuredIDs,
		Pending: in.Pending, PoiOnly: in.PoiOnly, MinorOnly: in.MinorOnly,
		PriceMin: in.PriceMin, PriceMax: in.PriceMax, Downloadable: in.Downloadable, NameQuery: in.NameQuery,
		DownloadDisabled: in.DownloadDisabled, ModelVersionIDs: in.ModelVersionIDs,
		// `needsReview && sessionUser?.isModerator`: anyone else's adds nothing.
		NeedsReview: in.NeedsReview && isMod,
		Statuses:    moderatorStatuses(in.Status, isMod),
	}
	// `hasDraftModels`: a status list naming Draft reads the page as `pending` (the level clause only;
	// the image read stays on `input.pending`), whoever the viewer is, as getModelsRaw does.
	if slices.Contains(in.Status, "Draft") {
		q.Pending = true
	}
	q.Cursor, q.MergeCursor = parsePageCursor(cursor)
	// getModelsRaw's `ownerView` (modelFeedQueryOptions' heldViewer): false for a key user.
	q.KeyUser = viewer != nil && viewer.KeyUser
	q.Period, q.PeriodMode = in.Period, in.PeriodMode
	if in.Period != "AllTime" && in.PeriodMode != "stats" {
		q.PeriodCutoff = decreaseDate(now, in.Period)
	}
	// publishedRangeBounds: the start day's midnight, and the midnight after the end day, each by its
	// end's flag (both or neither: ParseWith refuses one end). 0001-01-01 is a bound like any other.
	if in.HasPublishedFrom {
		q.PublishedGte, q.HasPublishedGte = in.PublishedFrom, true
	}
	if in.HasPublishedTo {
		q.PublishedLt, q.HasPublishedLt = in.PublishedTo.AddDate(0, 0, 1), true
	}
	stmt, err := q.Build()
	if err != nil {
		return nil, err
	}
	// Where Node sends its page query: after every early return above and after Build, whose cursor
	// refusals (getCursorClauses' parseCursor 400) Node also throws before the query is sent.
	if err := publishedBoundRefused(q); err != nil {
		return nil, err
	}
	rows, err := pageRows(ctx, d, &q, stmt)
	if err != nil {
		return nil, err
	}
	out := &page{loaded: len(rows) > 0}
	if len(rows) == 0 {
		out.items = []any{}
		return out, nil
	}
	modelIDs := make([]int, len(rows))
	ownerIDs := make([]int, len(rows))
	for i := range rows {
		modelIDs[i], ownerIDs[i] = rows[i].ID, rows[i].UserID
	}
	var (
		hy    *hydrate.ModelPage
		gates map[int]*paidGate
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(safe.Go(func() (err error) {
		pctx, phase := tracing.StartPhase(gctx, tracing.PhaseHydrate)
		defer phase.End()
		phase.SetInt(tracing.AttrItems, len(modelIDs))
		hy, err = d.Sources.ModelPage(pctx, hydrate.ModelPageRequest{
			OwnerIDs: ownerIDs, ModelIDs: modelIDs, VisibleEvents: d.Config.VisibleDecorationEvents,
			ComputeUserCosmetics: d.Config.ServeUserCosmeticsMiss,
		})
		return
	}))
	g.Go(safe.Go(func() (err error) { gates, err = paidAccessGates(gctx, d.DB, modelIDs); return }))
	if err := g.Wait(); err != nil {
		return nil, err
	}
	// The lookahead row is the cursor (the predicate is inclusive on the last field), then popped.
	if len(rows) > q.Take && q.Take > 0 {
		if c := rows[len(rows)-1].CursorID; c != nil {
			out.next = *c
		}
		rows = rows[:len(rows)-1]
	}
	showSfwFace := level != 0 && level&table.Levels.NSFW == 0
	face := faceOptions{red: scope.board != nil && scope.board.color == "red"}
	// The build phase: the per-row transform and finishItems (whose version-image and membership
	// reads are their own child spans).
	bctx, phase := tracing.StartPhase(ctx, tracing.PhaseBuild)
	phase.SetInt(tracing.AttrItems, len(rows))
	items := make([]*feedItem, 0, len(rows))
	for i := range rows {
		if it := buildFeedItem(&rows[i], in, raw, hy, gates, showSfwFace, hidePrivateModels, len(q.Statuses) > 0, face); it != nil {
			items = append(items, it)
		}
	}
	out.items, err = finishItems(bctx, d, in, level, raw, items, hy, viewer, showSfwFace)
	phase.End()
	if err != nil {
		return nil, err
	}
	return out, nil
}

// moderatorStatuses is getModelsRaw's status filter: a moderator's non-empty `status` list, with
// UnpublishedViolation added beside Unpublished (`status.push(ModelStatus.UnpublishedViolation)`);
// nil for anyone else or no list, which keeps the page on Published models.
func moderatorStatuses(status []string, isMod bool) []string {
	if !isMod || len(status) == 0 {
		return nil
	}
	out := append([]string(nil), status...)
	if slices.Contains(out, "Unpublished") {
		out = append(out, "UnpublishedViolation")
	}
	return out
}

// resolveAddons is applyAddonExclusions over the level the request is served at: the poi and minor
// switches, and the addon tag exclusions unless the request is scoped to the viewer's own name. A
// `newCreators` request resolves them under the `newCreators` scope (loadBlockedBrowsingContext).
func resolveAddons(in *Input, level int, addons []browsing.Addon, viewer *Viewer) rawInput {
	lv := level
	if lv == 0 {
		lv = browsing.PublicLevels
	}
	if lv = browsing.OnlySelectable(lv); lv == 0 {
		lv = browsing.PublicLevels
	}
	isMod := viewer != nil && viewer.IsModerator
	scope := ""
	if in.NewCreators {
		scope = "newCreators"
	}
	resolved := browsing.ResolveAddons(addons, lv, isMod, scope)
	raw := rawInput{
		disablePoi:   in.DisablePoi || resolved.DisablePoi,
		disableMinor: in.DisableMinor || resolved.DisableMinor,
		excluded:     in.ExcludedTagIDs,
	}
	// isViewerUsername: the slugified name against the session's, case-insensitively.
	ownScoped := viewer != nil && in.Username != "" && strings.EqualFold(in.Username, viewer.Username)
	if !ownScoped && len(resolved.ExcludedTagIDs) > 0 {
		raw.excluded = uniqueInts(append(append([]int{}, in.ExcludedTagIDs...), resolved.ExcludedTagIDs...))
	}
	return raw
}

// decreaseDate is decreaseDate(new Date(), 1, period) (dayjs subtract): a calendar month or year
// back clamps the day to the end of a shorter month, as dayjs does.
func decreaseDate(now time.Time, period string) time.Time {
	now = now.UTC()
	switch period {
	case "Day":
		return now.AddDate(0, 0, -1)
	case "Week":
		return now.AddDate(0, 0, -7)
	case "Month":
		return subtractMonths(now, 1)
	case "Year":
		return subtractMonths(now, 12)
	}
	return now
}

func subtractMonths(t time.Time, n int) time.Time {
	first := time.Date(t.Year(), t.Month(), 1, t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), time.UTC).AddDate(0, -n, 0)
	last := time.Date(first.Year(), first.Month()+1, 0, 0, 0, 0, 0, time.UTC).Day()
	day := t.Day()
	if day > last {
		day = last
	}
	return time.Date(first.Year(), first.Month(), day, t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), time.UTC)
}

// paidAccessGates is getModelPaidAccessGates: per model with a live gate, its latest deadline and
// its gated version ids (the ones Hide Paid drops, buildFeedItem).
func paidAccessGates(ctx context.Context, db Querier, modelIDs []int) (map[int]*paidGate, error) {
	rows, err := db.Query(ctx, `
    SELECT mv."modelId", MAX(pa."endsAt") AS deadline, array_agg(pa."entityId") AS "versionIds"
    FROM "PaidAccess" pa
    JOIN "ModelVersion" mv ON mv.id = pa."entityId"
    WHERE `+paidAccessLiveSQL+`
      AND mv."modelId" = ANY($1::int[])
    GROUP BY mv."modelId"
  `, modelIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int]*paidGate{}
	for rows.Next() {
		var id int
		var deadline *time.Time
		var versionIDs []int
		if err := rows.Scan(&id, &deadline, &versionIDs); err != nil {
			return nil, err
		}
		out[id] = &paidGate{deadline: deadline, versionIDs: versionIDs}
	}
	return out, rows.Err()
}

// buildFeedItem is getModelsRaw's per-row transform: the face, the visible versions, the selection
// filters and the excluded-tag drop. nil = the row is left out.
//
// face is the served face's options: red is the site (modelFaceSite of the board color). anyStatus is
// isCardVisibleVersion's (`!!sessionUser?.isModerator && !!status?.length`): a version of any status
// may be shown; otherwise only Published ones.
func buildFeedItem(r *modelRow, in *Input, raw rawInput, hy *hydrate.ModelPage, gates map[int]*paidGate, showSfwFace, hidePrivate, anyStatus bool, face faceOptions) *feedItem {
	data, ok := hy.Data[r.ID]
	if !ok {
		return nil
	}
	it := &feedItem{row: r, name: r.Name, showSfwFace: showSfwFace}
	it.hasSfwFace = modelface.HasComplete(r.SfwName, r.SfwCoverImageID, r.ModelNsfwLevel)
	served := modelface.Served(modelface.Model{
		Nsfw: r.Nsfw, NsfwLevel: r.ModelNsfwLevel, SfwName: r.SfwName, SfwCoverImageID: r.SfwCoverImageID,
		ComFaceRemoved: metaComFaceRemoved(r.Meta),
	}, face.red, showSfwFace)
	if served == modelface.Com {
		it.name = *r.SfwName
	}
	var versions []superjson.Object
	for _, v := range data.Versions {
		// `if (!anyStatus && version.status !== ModelStatus.Published) return false`.
		if s, _ := recField(v, "status").(string); !anyStatus && s != "Published" {
			continue
		}
		level, _ := hydrate.Int(recField(v, "nsfwLevel"))
		bm, _ := recField(v, "baseModel").(string)
		if level&table.Levels.NSFW != 0 && isMatureRestrictedModels(bm) {
			continue
		}
		if hidePrivate {
			if a, _ := recField(v, "availability").(string); a != "Public" {
				continue
			}
		}
		if in.HidePaid {
			if g := gates[r.ID]; g != nil {
				id, _ := hydrate.Int(recField(v, "id"))
				if slices.Contains(g.versionIDs, id) {
					continue
				}
			}
		}
		versions = append(versions, v)
	}
	seen := map[string]bool{}
	for _, v := range versions {
		bm, _ := recField(v, "baseModel").(string)
		if !seen[bm] {
			seen[bm] = true
			it.baseModels = append(it.baseModels, recField(v, "baseModel"))
		}
	}
	if it.baseModels == nil {
		it.baseModels = []any{}
	}
	if in.BaseModels != nil {
		kept := versions[:0:0]
		for _, v := range versions {
			bm, _ := recField(v, "baseModel").(string)
			if contains(in.BaseModels, bm) {
				kept = append(kept, v)
			}
		}
		versions = kept
	}
	// `if (!!modelVersionIds?.length)`: the card shows only the named versions, after the visibility
	// filters and the base-model list (so a named version the viewer may not see drops the card).
	if len(in.ModelVersionIDs) > 0 {
		kept := versions[:0:0]
		for _, v := range versions {
			if id, _ := hydrate.Int(recField(v, "id")); slices.Contains(in.ModelVersionIDs, id) {
				kept = append(kept, v)
			}
		}
		versions = kept
	}
	if len(versions) == 0 {
		return nil
	}
	if len(raw.excluded) > 0 {
		for _, t := range data.TagIDs {
			for _, x := range raw.excluded {
				if t == x {
					return nil
				}
			}
		}
	}
	it.version = versions[0]
	it.versionID, _ = hydrate.Int(recField(it.version, "id"))
	it.hashes = data.Hashes
	it.tagIDs = data.TagIDs
	if served != modelface.Own {
		// The .com face has no per-version description.
		it.version = withField(it.version, "description", "")
	}
	it.user = userWire(r.UserID, hy)
	if f, ok := hy.Frames[r.ID]; ok {
		it.cosmetic = f
	}
	if e, ok := hy.Decorations[r.ID]; ok {
		it.decoration = e
	}
	if !in.HidePaid {
		// Under Hide Paid the card shows only free versions, so the model-level chip would contradict it.
		it.gate = gates[r.ID]
	}
	it.privacy = parseMetaPrivacy(r.Meta)
	return it
}

// withField returns a copy of o with key set as `{...o, [key]: val}` does: an existing member keeps
// its place, a new one goes last (cache entries are shared, so o is not changed).
func withField(o superjson.Object, key string, val any) superjson.Object {
	c := append(make(superjson.Object, 0, len(o)+1), o...)
	c.Set(key, val)
	return c
}

// imageRecord is a showcase image as the card filters read it: an ordered cache record (model.getAll,
// hydrate.Sources.VersionImages) or a replica row (the associated resources, assocImages).
type imageRecord interface {
	superjson.Object | map[string]any
}

// recField is r's member k (nil when absent).
func recField[T imageRecord](r T, k string) any {
	switch x := any(r).(type) {
	case superjson.Object:
		v, _ := x.Get(k)
		return v
	case map[string]any:
		return x[k]
	}
	return nil
}

// userWire is the item's `user`: the creator's basic data, profile picture and cosmetics.
func userWire(id int, hy *hydrate.ModelPage) superjson.Object {
	var username, deletedAt, image any
	if b, ok := hy.Basic[id]; ok {
		username, deletedAt, image = b.Username, b.DeletedAt, b.Image
	}
	var pp any
	if p, ok := hy.ProfilePics[id]; ok {
		pp = p
	}
	var cosmetics any = []any{}
	if c, ok := hy.UserCosmetics[id]; ok {
		cosmetics = c
	}
	return superjson.Object{
		{Key: "id", Val: int64(id)},
		{Key: "username", Val: username},
		{Key: "deletedAt", Val: deletedAt},
		{Key: "image", Val: image},
		{Key: "profilePicture", Val: pp},
		{Key: "cosmetics", Val: cosmetics},
	}
}

// metaPrivacy is pickMetaMetricPrivacy(meta) as the resolvers read it.
type metaPrivacy struct {
	// visibility is getMetaMetricVisibility: per metric "hide", "show" or "" (inherit).
	visibility [3]string
}

var privacyKeys = [3]string{"buzz", "downloads", "generations"}
var legacyHideKeys = [3]string{"hideBuzz", "hideDownloads", "hideGenerations"}

// metaComFaceRemoved is `!!meta.comFaceRemoved`.
func metaComFaceRemoved(raw []byte) bool {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return false
	}
	return modelface.Truthy(m["comFaceRemoved"])
}

// faceOptions is what buildFeedItem's served face reads from the request.
type faceOptions struct {
	red bool
}

func parseMetaPrivacy(raw []byte) metaPrivacy {
	var p metaPrivacy
	if len(raw) == 0 {
		return p
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return p
	}
	vis, _ := m["metricVisibility"].(map[string]any)
	for i, k := range privacyKeys {
		// metricVisibility's explicit choice wins over a legacy `hideX: true`.
		s, _ := vis[k].(string)
		switch {
		case s == "hide" || s == "show":
			p.visibility[i] = s
		case truthy(m[legacyHideKeys[i]]):
			p.visibility[i] = "hide"
		}
	}
	return p
}

func (p metaPrivacy) anyHidden() bool {
	return p.visibility[0] == "hide" || p.visibility[1] == "hide" || p.visibility[2] == "hide"
}

func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case float64:
		return t != 0
	}
	return true
}

// hidden is resolveModelHiddenMetrics.
func hidden(p metaPrivacy, defaults hydrate.PrivacyDefaults, ownerOrMod, member bool) [3]bool {
	var out [3]bool
	if ownerOrMod || !member {
		return out
	}
	def := [3]bool{defaults.Buzz, defaults.Downloads, defaults.Generations}
	for i := range out {
		if p.visibility[i] != "" {
			out[i] = p.visibility[i] == "hide"
		} else {
			out[i] = def[i]
		}
	}
	return out
}

// finishItems is the rest of getModelsWithImagesAndModelVersions: the showcase images (held for
// the viewer), the covers, the per-viewer image filters, metric privacy, canGenerate and the wire.
func finishItems(ctx context.Context, d *Deps, in *Input, level int, raw rawInput, items []*feedItem, hy *hydrate.ModelPage, viewer *Viewer, showSfwFace bool) ([]any, error) {
	viewerID, isMod := 0, false
	if viewer != nil {
		viewerID, isMod = viewer.ID, viewer.IsModerator
	}
	// holdExempt (`heldViewer ? user : undefined`): the owner whose own showcase is not held; nobody for
	// a key user.
	holdExempt := viewerID
	if viewer != nil && viewer.KeyUser {
		holdExempt = 0
	}
	var versionIDs []int
	for _, it := range items {
		if !it.withheld() {
			versionIDs = append(versionIDs, it.versionID)
		}
	}
	images := map[int][]superjson.Object{}
	var levels map[int]int
	var err error
	if len(versionIDs) > 0 {
		if in.Pending {
			// `if (input.pending)`: the uncached getImagesForModelVersion read, its tags only beside
			// excluded tags (`include: excludedTagIds ? ['tags'] : undefined`), with `ownerSeesHeld:
			// !!heldViewer` (a key user's read has no owner view).
			q := pendingImageQuery{VersionIDs: versionIDs, ViewerID: viewerID, IsModerator: isMod, Level: level,
				Held: d.Config.ServePendingHeld, OwnerSeesHeld: viewer != nil && !viewer.KeyUser}
			if !q.Held && d.Config.HandBackPendingHeld && q.heldDiffers() {
				// Without the rule this read would answer otherwise than the app: hand it back.
				return nil, fallback.New(ReasonPendingHeld)
			}
			images, err = pendingImages(ctx, d, q, raw.excluded != nil)
		} else {
			images, err = d.Sources.VersionImages(ctx, versionIDs)
		}
		if err != nil {
			return nil, err
		}
		if !isMod {
			if levels, err = showcaseHeldLevels(ctx, d.holdGallery(), items); err != nil {
				return nil, err
			}
			images = holdForViewer(images, items, levels, holdExempt)
		}
	}
	// sameVersionOnly: `!!input.baseModels?.length || !!input.hidePaid`.
	covers, err := coverImages(ctx, d, items, images, len(in.BaseModels) > 0 || in.HidePaid, pickCoverImageID)
	if err != nil {
		return nil, err
	}
	if !isMod && len(covers) > 0 {
		if levels == nil {
			if levels, err = showcaseHeldLevels(ctx, d.holdGallery(), items); err != nil {
				return nil, err
			}
		}
		covers = holdCovers(covers, items, levels, holdExempt)
	}

	// Metric privacy: the owners' defaults (read with the page), then the memberships of the owners
	// a viewer would see something hidden for.
	var candidates []int
	for _, it := range items {
		owner := it.row.UserID
		if isMod || owner == viewerID {
			continue
		}
		def := hy.PrivacyDefaults[owner]
		if it.privacy.anyHidden() || def.Buzz || def.Downloads || def.Generations {
			candidates = append(candidates, owner)
		}
	}
	memberships := map[int]bool{}
	if len(candidates) > 0 {
		read := d.Sources.CreatorMemberships
		if d.Config.ServeMembershipMiss {
			read = d.Sources.CreatorMembershipsComputed
		}
		if memberships, err = read(ctx, candidates); err != nil {
			return nil, err
		}
	}

	viewLevel := level
	if viewLevel == 0 {
		viewLevel = table.Levels.Public
	}
	out := make([]any, 0, len(items))
	for _, it := range items {
		r := it.row
		var cover superjson.Object
		if c, ok := covers[r.ID]; ok {
			cover = c
		}
		face := imagesForFace(hoistCover(images[it.versionID], cover), r.Nsfw, it.hasSfwFace, showSfwFace)
		shown := filterImagesForViewer(face, viewLevel, r.Nsfw, raw.disablePoi, raw.disableMinor, viewer)
		filtered := shown
		if raw.excluded != nil && r.UserID != viewerID {
			filtered = filtered[:0:0]
			for _, img := range shown {
				if imageTagsClear(recField(img, "tags"), raw.excluded) {
					filtered = append(filtered, img)
				}
			}
		}
		// `(user?.isModerator || model.user.id === user?.id) && (input.user || input.username ||
		// includeDrafts)`, includeDrafts being a status list naming Draft.
		showImageless := (isMod || (viewer != nil && r.UserID == viewerID)) &&
			(in.User != "" || in.Username != "" || slices.Contains(in.Status, "Draft"))
		if len(filtered) == 0 && !showImageless {
			continue
		}
		isOwner := isMod || (viewer != nil && r.UserID == viewerID)
		hid := hidden(it.privacy, hy.PrivacyDefaults[r.UserID], isOwner, memberships[r.UserID])
		out = append(out, it.wire(hid, filtered))
	}
	return out, nil
}

func (it *feedItem) withheld() bool { return it.row.Mode != nil && *it.row.Mode == "TakenDown" }

// imageTagsClear is `x.tags && x.tags.every((id) => !excludedTagIds.includes(id))`.
func imageTagsClear(tags any, excluded []int) bool {
	list, ok := tags.([]any)
	if !ok {
		return false
	}
	for _, t := range list {
		n, _ := hydrate.Int(t)
		for _, x := range excluded {
			if n == x {
				return false
			}
		}
	}
	return true
}

// showcaseHeldLevels is getShowcaseHeldLevels over the page's models (their flags were read with the
// row): a minor or SFW-only model's level is its cached gallery level when the settings hold it, else
// the level its flags allow (heldGalleryLevel with no stored setting). A settings key Node would
// rebuild falls back (feed.GalleryStore), and so does a held setting with no level.
func showcaseHeldLevels(ctx context.Context, g Gallery, items []*feedItem) (map[int]int, error) {
	var ids []int
	flags := map[int]*modelRow{}
	for _, it := range items {
		if it.row.Minor || it.row.SfwOnly {
			if _, ok := flags[it.row.ID]; !ok {
				ids = append(ids, it.row.ID)
				flags[it.row.ID] = it.row
			}
		}
	}
	levels := map[int]int{}
	if len(ids) == 0 {
		return levels, nil
	}
	settings, err := g.SettingsMany(ctx, ids)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		s := settings[id]
		if s != nil && s.SfwHeld != nil && *s.SfwHeld {
			if s.Level == nil {
				return nil, fallback.New("model-held-level-unset")
			}
			levels[id] = *s.Level
			continue
		}
		levels[id] = modelBrowsingLevelLimit(flags[id].Minor, flags[id].SfwOnly)
	}
	return levels, nil
}

// modelBrowsingLevelLimit is modelBrowsingLevelLimit (src/shared/constants/browsingLevel.constants.ts).
func modelBrowsingLevelLimit(minor, sfwOnly bool) int {
	switch {
	case minor:
		return table.Levels.MinorContent
	case sfwOnly:
		return table.Levels.SFW
	}
	return table.Levels.All
}

// holdForViewer is holdForViewer: every version's images within its model's held level, except the
// viewer's own models, whose showcase is whole. Never mutates byVersion's lists.
func holdForViewer[T imageRecord](byVersion map[int][]T, items []*feedItem, levels map[int]int, viewerID int) map[int][]T {
	modelOf := map[int]*modelRow{}
	for _, it := range items {
		modelOf[it.versionID] = it.row
	}
	out := make(map[int][]T, len(byVersion))
	for vid, list := range byVersion {
		r, ok := modelOf[vid]
		if !ok {
			// A version with no model to clear it serves none of its images. (Unreachable: every
			// version read is one of the page's.)
			out[vid] = []T{}
			continue
		}
		level, held := levels[r.ID]
		if !held || (viewerID != 0 && r.UserID == viewerID) {
			out[vid] = list
			continue
		}
		kept := make([]T, 0, len(list))
		for _, img := range list {
			if n, _ := hydrate.Int(recField(img, "nsfwLevel")); level&n != 0 {
				kept = append(kept, img)
			}
		}
		out[vid] = kept
	}
	return out
}

// holdCovers is holdCovers: each cover held as its model's shown version would hold it.
func holdCovers(covers map[int]superjson.Object, items []*feedItem, levels map[int]int, viewerID int) map[int]superjson.Object {
	out := map[int]superjson.Object{}
	for _, it := range items {
		c, ok := covers[it.row.ID]
		if !ok || it.versionID == 0 {
			continue
		}
		held := holdForViewer(map[int][]superjson.Object{it.versionID: {c}}, []*feedItem{it}, levels, viewerID)
		if l := held[it.versionID]; len(l) > 0 {
			out[it.row.ID] = l[0]
		}
	}
	return out
}

// coverImages is getCoverImages: each model's chosen cover, found among its shown version's (held)
// images, else — unless a base-model filter or Hide Paid pins the card to that version — located on
// the replica (the model owner's image on one of the model's versions) and read from that version's
// cached images. A dangling or foreign id is absent, unless Node's withCommunityCovers could find it
// (communityCoverGuard).
func coverImages(ctx context.Context, d *Deps, items []*feedItem, byVersion map[int][]superjson.Object, sameVersionOnly bool, pick func(*feedItem) int) (map[int]superjson.Object, error) {
	found, pending, err := ownerCovers(ctx, d, items, byVersion, sameVersionOnly, pick)
	if err != nil {
		return nil, err
	}
	if err := communityCoverGuard(ctx, d.DB, found, pending); err != nil {
		return nil, err
	}
	return found, nil
}

// coverWant is one model's chosen cover id that is not on its shown version's images.
type coverWant struct {
	it      *feedItem
	coverID int
}

// communityCoverGuard stands in for withCommunityCovers (src/server/services/model-cover.service.ts),
// which getCoverImages runs over every chosen cover its owner lookup did not find: such a cover can
// be a COMMUNITY image the creator featured in one of the model's version showcases
// (getShowcaseCommunityCovers, version-showcase.service.ts), which Node then serves as the cover.
// That is not ported, so the request falls back (`model-community-cover`) when a cover the owner
// lookup did not find has a row in the query getShowcaseCommunityCovers starts from. With no such
// row Node finds nothing either; with one, whatever else Node checks, a fallback is only a lost
// answer.
func communityCoverGuard(ctx context.Context, db Querier, found map[int]superjson.Object, pending []coverWant) error {
	var missing []coverWant
	for _, p := range pending {
		if _, ok := found[p.it.row.ID]; !ok {
			missing = append(missing, p)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	imageIDs := make([]int, len(missing))
	modelIDs := make([]int, len(missing))
	wanted := make(map[[2]int]bool, len(missing))
	for i, p := range missing {
		imageIDs[i], modelIDs[i] = p.coverID, p.it.row.ID
		wanted[[2]int{p.it.row.ID, p.coverID}] = true
	}
	rows, err := db.Query(ctx, `SELECT DISTINCT mv."modelId", s."imageId"
		FROM "ModelVersionShowcaseItem" s
		JOIN "ModelVersion" mv ON mv.id = s."modelVersionId"
		JOIN "Image" i ON i.id = s."imageId"
		WHERE s."imageId" = ANY($1::int[])
		  AND mv."modelId" = ANY($2::int[])
		  AND s.source = 'Community'
		  AND NOT s."removed"`, imageIDs, modelIDs)
	if err != nil {
		return err
	}
	defer rows.Close()
	featured := false
	for rows.Next() {
		var modelID, imageID int
		if err := rows.Scan(&modelID, &imageID); err != nil {
			return err
		}
		if wanted[[2]int{modelID, imageID}] {
			featured = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if featured {
		return fallback.New("model-community-cover")
	}
	return nil
}

// ownerCovers is getCoverImages up to withCommunityCovers: the covers found on the shown version or
// as the owner's image on another version, and every chosen cover not on the shown version.
func ownerCovers(ctx context.Context, d *Deps, items []*feedItem, byVersion map[int][]superjson.Object, sameVersionOnly bool, pick func(*feedItem) int) (map[int]superjson.Object, []coverWant, error) {
	found := map[int]superjson.Object{}
	var pending []coverWant
	for _, it := range items {
		id := pick(it)
		if id == 0 {
			continue
		}
		var hit superjson.Object
		for _, img := range byVersion[it.versionID] {
			if n, _ := hydrate.Int(recField(img, "id")); n == id {
				hit = img
				break
			}
		}
		if hit != nil {
			found[it.row.ID] = hit
		} else {
			pending = append(pending, coverWant{it, id})
		}
	}
	if len(pending) == 0 || sameVersionOnly {
		return found, pending, nil
	}
	ids := make([]int, len(pending))
	for i, p := range pending {
		ids[i] = p.coverID
	}
	rows, err := d.DB.Query(ctx, `SELECT i.id, p."userId", p."modelVersionId", mv."modelId"
		FROM "Image" i
		LEFT JOIN "Post" p ON p.id = i."postId"
		LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
		WHERE i.id = ANY($1::int[])`, ids)
	if err != nil {
		return nil, nil, err
	}
	type located struct{ userID, versionID, modelID *int }
	where := map[int]located{}
	for rows.Next() {
		var id int
		var l located
		if err := rows.Scan(&id, &l.userID, &l.versionID, &l.modelID); err != nil {
			rows.Close()
			return nil, nil, err
		}
		where[id] = l
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	type coverHit struct {
		it        *feedItem
		coverID   int
		versionID int
	}
	var hits []coverHit
	var versionIDs []int
	for _, p := range pending {
		l, ok := where[p.coverID]
		if !ok || l.modelID == nil || l.userID == nil || l.versionID == nil || *l.versionID == 0 {
			continue
		}
		if *l.modelID == p.it.row.ID && *l.userID == p.it.row.UserID {
			hits = append(hits, coverHit{p.it, p.coverID, *l.versionID})
			versionIDs = append(versionIDs, *l.versionID)
		}
	}
	if len(hits) == 0 {
		return found, pending, nil
	}
	others, err := d.Sources.VersionImages(ctx, versionIDs)
	if err != nil {
		return nil, nil, err
	}
	for _, h := range hits {
		for _, img := range others[h.versionID] {
			if n, _ := hydrate.Int(recField(img, "id")); n == h.coverID {
				found[h.it.row.ID] = img
				break
			}
		}
	}
	return found, pending, nil
}

// pickCoverImageID is pickCoverImageId: the .com cover with a complete face for a .com viewer,
// otherwise the creator's pick; 0 = none.
func pickCoverImageID(it *feedItem) int {
	p := it.row.CoverImageID
	if it.showSfwFace && it.hasSfwFace {
		p = it.row.SfwCoverImageID
	}
	if p == nil {
		return 0
	}
	return *p
}

// hoistCover is hoistCoverImage: the cover first, then the rest without it.
func hoistCover(images []superjson.Object, cover superjson.Object) []superjson.Object {
	if cover == nil {
		return images
	}
	id, _ := hydrate.Int(recField(cover, "id"))
	out := make([]superjson.Object, 0, len(images)+1)
	out = append(out, cover)
	for _, img := range images {
		if n, _ := hydrate.Int(recField(img, "id")); n != id {
			out = append(out, img)
		}
	}
	return out
}

// imagesForFace is imagesForFace: a mature model listed on .com through its face sends only its
// PG / PG-13 images.
func imagesForFace(images []superjson.Object, nsfw, hasSfwFace, showSfwFace bool) []superjson.Object {
	if !showSfwFace || !nsfw || !hasSfwFace {
		return images
	}
	out := make([]superjson.Object, 0, len(images))
	for _, img := range images {
		n, _ := hydrate.Int(recField(img, "nsfwLevel"))
		if n != 0 && n&table.Levels.SFW == n {
			out = append(out, img)
		}
	}
	return out
}

// filterImagesForViewer is filterImagesForViewer (src/server/utils/model-getall-images.ts).
func filterImagesForViewer[T imageRecord](images []T, level int, modelNsfw, disablePoi, disableMinor bool, viewer *Viewer) []T {
	level = browsing.OnlySelectable(level)
	maxLevel := 0
	for bit := 1; bit <= level && bit > 0; bit <<= 1 {
		if level&bit != 0 {
			maxLevel = bit
		}
	}
	out := make([]T, 0, len(images))
	for _, img := range images {
		owner, _ := hydrate.Int(recField(img, "userId"))
		isOwner := viewer != nil && owner == viewer.ID
		n, _ := hydrate.Int(recField(img, "nsfwLevel"))
		if n == 0 {
			if isOwner || (viewer != nil && viewer.IsModerator) {
				out = append(out, img)
			}
			continue
		}
		var shown bool
		if modelNsfw {
			shown = n <= maxLevel
		} else {
			shown = n&level != 0
		}
		if !shown {
			continue
		}
		if truthy(recField(img, "poi")) && disablePoi && !isOwner {
			continue
		}
		if truthy(recField(img, "minor")) && disableMinor && !isOwner {
			continue
		}
		out = append(out, img)
	}
	return out
}

// droppedImageKeys is GETALL_DROPPED_IMAGE_FIELDS.
var droppedImageKeys = map[string]bool{"onSite": true, "hasMeta": true, "hasPositivePrompt": true, "modelVersionId": true, "availability": true}

// buildGetAllModelImages is buildGetAllModelImages(images, GET_ALL_IMAGES_PER_MODEL_SLIM, true): the
// slim coverage slice, each image without the dropped keys.
func buildGetAllModelImages(images []superjson.Object) []any {
	reduced := images
	if len(images) > imagesPerModelSlim {
		reduced = selectSlim(images, imagesPerModelSlim)
	}
	out := make([]any, len(reduced))
	for i, img := range reduced {
		out[i] = imageWire(img)
	}
	return out
}

// selectSlim is selectSlimGetAllModelImages: one earliest image per distinct truthy nsfwLevel, then
// the earliest others, in cache order, capped.
func selectSlim(images []superjson.Object, limit int) []superjson.Object {
	selected := make([]bool, len(images))
	count := 0
	seen := map[int]bool{}
	for i := 0; i < len(images) && count < limit; i++ {
		n, _ := hydrate.Int(recField(images[i], "nsfwLevel"))
		if n == 0 || seen[n] {
			continue
		}
		seen[n] = true
		selected[i] = true
		count++
	}
	for i := 0; i < len(images) && count < limit; i++ {
		if !selected[i] {
			selected[i] = true
			count++
		}
	}
	out := make([]superjson.Object, 0, limit)
	for i, img := range images {
		if selected[i] && len(out) < limit {
			out = append(out, img)
		}
	}
	return out
}

// imageWire is one showcase image on the wire: stripGetAllModelImage's `{...rest}`, the cached
// record's members in their order without the dropped keys (a new object: the record is shared).
func imageWire(img superjson.Object) superjson.Object {
	obj := make(superjson.Object, 0, len(img))
	for _, f := range img {
		if !droppedImageKeys[f.Key] {
			obj = append(obj, f)
		}
	}
	return obj
}

// wire is the item as getModelsWithImagesAndModelVersions returns it, in its key order.
func (it *feedItem) wire(hid [3]bool, images []superjson.Object) superjson.Object {
	r := it.row
	var deadline any
	gated := false
	if it.gate != nil {
		gated = true
		if it.gate.deadline != nil {
			deadline = *it.gate.deadline
		}
	}
	obj := make(superjson.Object, 0, 32)
	obj = append(obj, superjson.Object{
		{Key: "id", Val: int64(r.ID)},
		{Key: "name", Val: it.name},
		{Key: "coverImageId", Val: intPtr(r.CoverImageID)},
		{Key: "sfwCoverImageId", Val: intPtr(r.SfwCoverImageID)},
		{Key: "type", Val: r.Type},
		{Key: "minor", Val: r.Minor},
		{Key: "sfwOnly", Val: r.SfwOnly},
		{Key: "poi", Val: r.Poi},
		{Key: "nsfw", Val: r.Nsfw},
		{Key: "nsfwLevel", Val: int64(r.NsfwLevel)},
		{Key: "status", Val: r.Status},
		{Key: "createdAt", Val: r.CreatedAt},
		{Key: "lastVersionAt", Val: timePtr(r.LastVersionAt)},
		{Key: "publishedAt", Val: timePtr(r.PublishedAt)},
		{Key: "locked", Val: r.Locked},
		{Key: "mode", Val: stringPtr(r.Mode)},
		{Key: "availability", Val: r.Availability},
		{Key: "userId", Val: int64(r.UserID)},
		{Key: "earlyAccessDeadline", Val: deadline},
		{Key: "hasActivePaidAccess", Val: gated},
		{Key: "hasSfwFace", Val: it.hasSfwFace},
		{Key: "baseModels", Val: hydrate.Wire(it.baseModels)},
		{Key: "user", Val: it.user},
		{Key: "cosmetic", Val: it.cosmetic},
		{Key: "eventDecoration", Val: it.decoration},
	}...)
	tags := make([]any, len(it.tagIDs))
	for i, t := range it.tagIDs {
		tags[i] = int64(t)
	}
	hashes := make([]any, 0, len(it.hashes))
	for _, h := range it.hashes {
		if s, ok := h.(string); ok {
			hashes = append(hashes, strings.ToLower(s))
		} else {
			hashes = append(hashes, hydrate.Wire(h))
		}
	}
	rank := parseRank(r.Rank)
	downloads, tipped := rank["downloadCount"], rank["tippedAmountCount"]
	if hid[1] {
		downloads = nil
	}
	if hid[0] {
		tipped = nil
	}
	version := versionWire(it.version)
	covered, _ := recField(it.version, "covered").(bool)
	// The expansion's column (generation-coverage-next on), every viewer a member (open to all).
	coveredNext, _ := recField(it.version, "coveredNext").(bool)
	bm, _ := recField(it.version, "baseModel").(string)
	flags, _ := hydrate.Int(recField(it.version, "flags"))
	obj = append(obj,
		superjson.Field{Key: "tags", Val: tags},
		superjson.Field{Key: "hashes", Val: hashes},
		superjson.Field{Key: "hiddenMetrics", Val: superjson.Object{
			{Key: "buzz", Val: hid[0]}, {Key: "downloads", Val: hid[1]}, {Key: "generations", Val: hid[2]},
		}},
		superjson.Field{Key: "rank", Val: superjson.Object{
			{Key: "downloadCount", Val: downloads},
			{Key: "thumbsUpCount", Val: rank["thumbsUpCount"]},
			{Key: "thumbsDownCount", Val: rank["thumbsDownCount"]},
			{Key: "commentCount", Val: rank["commentCount"]},
			{Key: "collectedCount", Val: rank["collectedCount"]},
			{Key: "tippedAmountCount", Val: tipped},
		}},
		superjson.Field{Key: "version", Val: version},
		superjson.Field{Key: "images", Val: buildGetAllModelImages(images)},
		superjson.Field{Key: "canGenerate", Val: isGenerationEligible(coveredNext, covered, bm, r.Type, toPublicAPIVersionFlags(flags))},
	)
	return obj
}

// versionWire is the shown version: the cached version, in its key order, with its public-API flags
// (`{...version, flags}`: flags keeps its place). A new object: the record is shared.
func versionWire(v superjson.Object) superjson.Object {
	if f, ok := hydrate.Int(recField(v, "flags")); ok {
		return withField(v, "flags", int64(toPublicAPIVersionFlags(f)))
	}
	return append(make(superjson.Object, 0, len(v)), v...)
}

// parseRank is the row's `rank` object, each count `?? 0`.
func parseRank(raw []byte) map[string]any {
	keys := []string{"downloadCount", "thumbsUpCount", "thumbsDownCount", "commentCount", "collectedCount", "tippedAmountCount"}
	out := make(map[string]any, len(keys))
	var m map[string]json.Number
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	_ = dec.Decode(&m)
	for _, k := range keys {
		out[k] = rankCount(m[k])
	}
	return out
}

// rankCount is one count `?? 0`: an integer as int64, any other number as float64, null as 0.
func rankCount(n json.Number) any {
	if n == "" {
		return int64(0)
	}
	if i, err := strconv.ParseInt(n.String(), 10, 64); err == nil {
		return i
	}
	if f, err := n.Float64(); err == nil {
		return f
	}
	return int64(0)
}

func intPtr(p *int) any {
	if p == nil {
		return nil
	}
	return int64(*p)
}

func timePtr(p *time.Time) any {
	if p == nil {
		return nil
	}
	return *p
}

func stringPtr(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

func (d *Deps) observePersonalLead(miss string) {
	if d.ObservePersonalLead != nil {
		d.ObservePersonalLead(miss)
	}
}

func (d *Deps) observePersonalLeadCompute(outcome string, took time.Duration) {
	if d.ObservePersonalLeadCompute != nil {
		d.ObservePersonalLeadCompute(outcome, took)
	}
}

// publishedBoundRefused is the page query's answer to a published bound Postgres refuses as Node
// binds it, nil for any other. getModelsRaw binds each bound through pgDbRead.cancellableQuery, which
// sends a Date as its toISOString (formatSqlParam, packages/civitai-db/src/db-helpers.ts), an untyped
// parameter Postgres reads as the column's timestamp(3) and refuses at bind, on the first such
// parameter in statement order:
//
//   - a gte in year 0 (`0000-…T00:00:00.000Z`): 22008 `date/time field value out of range`;
//   - an lt in year 10000, the midnight after publishedTo 9999-12-31 (`+010000-01-01T00:00:00.000Z`,
//     JS's expanded year): 22009 `time zone displacement out of range`.
//
// The gte is the earlier bound, so a year-0 range is refused on it and a year-10000 lt only when the
// gte is readable. getModelsFeed's throwDbError makes either a 500 INTERNAL_SERVER_ERROR, which
// errorFormatter writes client-safe (trpc.WriteAppError). The statement is never sent from here: pgx
// encodes a Go year 0 as 1 BC and year 10000 in binary, both of which Postgres accepts.
// nodeanswer.GetAllPublishedBoundRefused, written with the published-range port on (the only state a
// published day is parsed in).
func publishedBoundRefused(q PageQuery) error {
	refused := func(t time.Time, msg string) error {
		v := jsISOString(t)
		return nodeanswer.Wrap(fallback.NewfSafe("input-published-range", "bound-refused", "a published bound Postgres refuses as Node binds it: %s", v),
			nodeanswer.Answer{Kind: nodeanswer.GetAllPublishedBoundRefused, Status: http.StatusInternalServerError,
				TRPCCode: "INTERNAL_SERVER_ERROR", TRPCMessage: msg + `: "` + v + `"`})
	}
	if q.HasPublishedGte && q.PublishedGte.Year() <= 0 {
		return refused(q.PublishedGte, "date/time field value out of range")
	}
	if q.HasPublishedLt && q.PublishedLt.Year() > 9999 {
		return refused(q.PublishedLt, "time zone displacement out of range")
	}
	return nil
}

// jsISOString is Date.prototype.toISOString for a UTC midnight in years 0..999999: a four-digit year,
// or past 9999 the expanded `+YYYYYY` form.
func jsISOString(t time.Time) string {
	t = t.UTC()
	rest := t.Format("-01-02T15:04:05.000Z")
	if y := t.Year(); y > 9999 {
		return fmt.Sprintf("+%06d%s", y, rest)
	}
	return fmt.Sprintf("%04d%s", t.Year(), rest)
}

// userNotFound is getModelsRaw's 404 to a creator name neither database has a user for
// (throwNotFoundError('User not found'), rethrown by getModelsFeed as the TRPCError it is), on the
// `model-username-miss` fallback. The server writes it only with FEED_GO_GETALL_SERVE_USERNAME_MISS
// (nodeanswer.GetAllUserNotFound); off, it is handed back.
func userNotFound() error {
	return nodeanswer.Wrap(fallback.New("model-username-miss"), nodeanswer.Answer{Kind: nodeanswer.GetAllUserNotFound,
		Status: http.StatusNotFound, TRPCCode: "NOT_FOUND", TRPCMessage: "User not found"})
}
