package feed

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"sort"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Config holds the values the Node path reads from feature flags or env that this service takes as
// configuration (see DESIGN.md "Flags"). When a flag turns on a shape not ported here, the matching
// field makes those requests fall back instead of being answered wrong.
type Config struct {
	// CreatorPromotions mirrors the `creator-promotions` flag's audience: who a first model-version
	// gallery page may carry a sponsored post for (PromotionAudience).
	CreatorPromotions PromotionAudience
	// LazyPostImages mirrors `gallery-lazy-post-images`: on, each post is completed to its whole
	// image set, then sent as its first GalleryPostImageSlice images plus `imageCount`.
	LazyPostImages bool
	// ImageIndexFeed mirrors `image-index-feed`: on, the pages come from the feed service
	// (getAllImagesIndex) instead of the Postgres query (getAllImages).
	ImageIndexFeed bool
	// PrioritizedVersionCache mirrors `use-model-version-cache-for-images` (image.getInfinite only):
	// on, a prioritizedUserIds request on the Postgres path takes its ids from
	// imagesForModelVersionsCache in Node, which is not ported, so it falls back here.
	PrioritizedVersionCache bool
	// VisibleDecorationEvents is the set of event decorations every viewer may see.
	VisibleDecorationEvents map[string]bool
	// CompletionConcurrency caps the lazy-post-images completion fetches one request runs at once
	// (FEED_GO_COMPLETION_CONCURRENCY; <= 0 = DefaultCompletionConcurrency, sized for shadow load).
	CompletionConcurrency int
	// Gallery are the gallery's switched input ports (ParseGallery), each off by default.
	Gallery GalleryPorts
}

// AddonSource reads `system:browsing-setting-addons` from the system redis.
type AddonSource struct {
	Sys redis.UniversalClient
}

// Addons returns the configured addons, or the defaults when the key is absent, unreadable or invalid
// (getBrowsingSettingAddons fails to the defaults the same way).
func (a *AddonSource) Addons(ctx context.Context) []browsing.Addon {
	if a == nil || a.Sys == nil {
		return browsing.DefaultAddons
	}
	raw, err := a.Sys.Get(ctx, "system:browsing-setting-addons").Bytes()
	if err != nil {
		return browsing.DefaultAddons
	}
	var addons []browsing.Addon
	if json.Unmarshal(raw, &addons) != nil || addons == nil {
		return browsing.DefaultAddons
	}
	return addons
}

// Deps are the handler's collaborators.
type Deps struct {
	DB       Querier
	Cache    *QueryCache
	Hydrator Hydrator
	// Model3Ds answers which 3D models a viewer may reach by id, for a feed scoped to one
	// (model3dServed). Not Hydrator: a go-first probe replaces that, and must still resolve this.
	Model3Ds Model3DVisibility
	Gallery  *GalleryStore
	Addons   *AddonSource
	// Feed is the feed service; nil = not configured (index-path requests fall back).
	Feed FeedFetcher
	// Blocked is the blocked browsing tag list a `tags` filter is stripped against; nil = not
	// configured (a request with `tags` falls back). image.getInfinite reads InfiniteDeps.Blocked.
	Blocked *BlockedTags
	// Promotions and Resources default to Gallery (tests replace them).
	Promotions PromotionStore
	Resources  ImageResourceReader
	// Models resolves a post's version and a version's model (resolveImageModelIds' caches) for the
	// gates of a request with a `postId`; nil = not configured (such a request falls back).
	Models modelResolver
	// Usernames resolves a `username` (the creator scope); nil = not configured (a request naming a
	// creator by username falls back).
	Usernames UsernameLookup
	// NewCreators reads the "new & upcoming" boards (`newCreators`); nil = not configured (a request
	// with `newCreators: true` falls back).
	NewCreators *NewCreatorBoards
	// GalleryHolds rebuilds a gallery-settings miss (Config.Gallery.SettingsMiss): with the
	// `gallery-settings` write-back on it writes the whole entry, as Node does, which is then read;
	// otherwise the miss still falls back. nil = not configured (a miss falls back).
	GalleryHolds GalleryHoldSource
	Config       Config
	Now          func() time.Time
}

func (d *Deps) promotions() PromotionStore {
	if d.Promotions != nil {
		return d.Promotions
	}
	return d.Gallery
}

func (d *Deps) resources() ImageResourceReader {
	if d.Resources != nil {
		return d.Resources
	}
	return d.Gallery
}

// postScopeGates are getHeldGalleryLevel's and isModelGalleryWithheld's model resolution for a request
// with a `postId` (the gallery's single selectors: model, version, post): the models whose hold
// intersects (the post's version's model included), and whether the gallery is withheld from viewerID.
// A selector that cannot be resolved (a post or version the caches do not hold) withholds everything,
// held level 0 (resolveImageModelIds' null). Withheld models withhold it unless the viewer wrote the
// post on a model only its owner may otherwise see: the gallery's own models must then not be withheld,
// and the post not withheld from them (getWithheldPostIds), as image.getInfinite reads it
// (singleGalleryWithheld).
func postScopeGates(ctx context.Context, d *Deps, in *Input, viewerID int) (modelIDs []int, withheld bool, err error) {
	if d.Models == nil {
		return nil, false, fallback.New("gallery-post-models-unconfigured")
	}
	modelIDs, ok, err := resolveImageModelIDs(ctx, d.Models, in.ModelID, in.ModelVersionID, in.PostID, nil)
	if err != nil || !ok {
		return nil, err == nil, err
	}
	if w, err := d.Gallery.Withheld(ctx, modelIDs, viewerID); err != nil || !w {
		return modelIDs, false, err
	}
	if viewerID <= 0 {
		return nil, true, nil
	}
	galleryIDs, ok, err := resolveImageModelIDs(ctx, d.Models, in.ModelID, in.ModelVersionID, 0, nil)
	if err != nil || !ok {
		return nil, err == nil, err
	}
	if w, err := d.Gallery.Withheld(ctx, galleryIDs, viewerID); err != nil || w {
		return nil, err == nil, err
	}
	posts, err := d.Gallery.WithheldPosts(ctx, []int{in.PostID}, viewerID)
	if err != nil {
		return nil, false, err
	}
	return modelIDs, len(posts) > 0, nil
}

// UsernameLookup is the user-by-username read (findUserIdByUsername's replica read).
type UsernameLookup interface {
	UserIDByUsername(ctx context.Context, username string) (int, bool, error)
}

// gallerySettings is getGallerySettingsByModelId for the gallery: the cached entry, or with
// Config.Gallery.SettingsMiss and GalleryHolds a miss rebuilt as Node rebuilds it. GalleryHolds writes
// the whole entry back when the `gallery-settings` write-back is on, and the entry is then read as any
// other (a model the rebuild finds no row for has Node's "none" marker: no settings). Without the
// write-back only the hold would be known, which cannot name a version's pinned posts (skipped on every
// page) or hidden images, so the miss still falls back.
func (d *Deps) gallerySettings(ctx context.Context, modelID int) (*GallerySettings, error) {
	s, err := d.Gallery.Settings(ctx, modelID)
	if fallback.Reason(err) != "gallery-settings-miss" || !d.Config.Gallery.SettingsMiss || d.GalleryHolds == nil {
		return s, err
	}
	if _, err := d.GalleryHolds.GalleryHolds(ctx, []int{modelID}); err != nil {
		return nil, err
	}
	if s, err := d.Gallery.Settings(ctx, modelID); fallback.Reason(err) != "gallery-settings-miss" {
		// Written back by the rebuild (or by Node meanwhile): the entry Node would read.
		return s, err
	}
	// Not written back (the `gallery-settings` write-back off): only the hold is known, which cannot
	// say which posts a version pins (skipped on every page) or hides. Hand back as before.
	return nil, fallback.New("gallery-settings-miss")
}

// unmappedSortFirstPage is what the app answers to `sort: 'Random'` / `'Recently Added'` before the
// page query, on the feed path. On a version's first page the handler fetches the pinned posts, then
// the sponsored post, with getAllImages, which refuses either sort without a collection: `Recently
// Added sort requires a collectionId` first thing, `Random sort requires a collectionId` only past its
// blocked-tag check (every requested tag blocked is that call's empty page, and the next fetch runs).
// Returned as that 400 (nodeanswer.GallerySort) when a fetch would run and refuse; nil when the page
// decides (indexSource.serve: the mapper's 400, or an earlier refusal's empty page). The Postgres page
// is getAllImages too (not answered here: gallery-sort-query), as is a Random first page whose
// getAllImages call answers something else before its refusal (a username scope, an unselectable level).
func unmappedSortFirstPage(ctx context.Context, d *Deps, in *Input, req Request, pinned []int,
	browsingLevel int, preCap *int, allBlocked bool, inCursor Cursor, now time.Time) error {
	if !d.Config.ImageIndexFeed {
		return fallback.New("gallery-sort-query")
	}
	if !inCursor.None() || in.ModelVersionID == 0 {
		return nil
	}
	random := in.UnmappedSort == "Random"
	if random && allBlocked {
		// Each getAllImages call returns its empty page before the refusal; so does the page.
		return nil
	}
	if random && (in.UserID == 0 && in.Username != "" || browsingLevel != 0 && browsing.OnlySelectable(browsingLevel) == 0) {
		// Ahead of the Random refusal getAllImages resolves the username (a miss is its 404) and
		// returns an empty page for a level of unselectable bits only: left to the app.
		return fallback.New("gallery-sort-query")
	}
	refuses := len(pinned) > 0
	if !refuses {
		var err error
		if refuses, err = sponsoredWouldFetch(ctx, firstPageArgs{
			promotions: d.promotions(), audience: d.Config.CreatorPromotions, viewer: req.Viewer,
			bannedSession: req.BannedSession, modelID: in.ModelID, modelVersionID: in.ModelVersionID,
			pinnedIDs: pinned, browsingLevel: browsingLevel, preCap: preCap, now: now,
		}); err != nil {
			return err
		}
	}
	if !refuses {
		return nil
	}
	return nodeanswer.Wrap(fallback.New("gallery-sort-collection"), nodeanswer.Answer{Kind: nodeanswer.GallerySort,
		Status: http.StatusBadRequest, TRPCCode: "BAD_REQUEST", TRPCMessage: in.UnmappedSort + " sort requires a collectionId"})
}

// galleryFeedSort is the sort the feed query carries: the input's unmapped sort when it has one (the
// mapper rejects it), else its sort.
func galleryFeedSort(in *Input) string {
	if in.UnmappedSort != "" {
		return in.UnmappedSort
	}
	return in.Sort
}

// Request is one call.
type Request struct {
	Input *Input
	// Viewer is nil when signed out.
	Viewer *Viewer
	// BannedSession is a session whose user is banned. Viewer is then nil (the procedures see no
	// user), but Node still evaluates feature flags with that session's user.
	BannedSession bool
	// Cap is the domain cap (browsing.DomainCap); 0 = uncapped.
	Cap int
	// BoardColor is getRequestBoardDomainColor of the request's host: getAllImages' `domain` in each of
	// the handler's calls (ImagesQuery.Domain).
	BoardColor string
	// ViewerUsername is the session user's name (the own-scope check of the addon exclusions reads
	// it); "" when signed out.
	ViewerUsername string
}

// AddonFilters is what enforceBlockedBrowsingTags (the addon half; tag filters are a fallback
// shape) and applyHideChallengesExclusion leave on a getAllImages input.
type AddonFilters struct {
	ExcludedTagIDs []int
	DisablePoi     bool
	DisableMinor   bool
}

// stripBlockedTags is enforceBlockedBrowsingTags' W2 (stripBlockedTagIds) on an input's `tags`: the
// ids the blocked browsing tag list does not hold, in order. allBlocked: every id was blocked, which
// getAllImages and getAllImagesIndex each answer with their own empty page. No tags reads nothing. A
// list that cannot be read falls back (BlockedTags), as does a nil list (not configured).
func stripBlockedTags(ctx context.Context, blocked *BlockedTags, tags []int) (kept []int, allBlocked bool, err error) {
	if len(tags) == 0 {
		return tags, false, nil
	}
	if blocked == nil {
		return nil, false, fallback.New("blocked-tags-unconfigured")
	}
	ids, err := blocked.IDs(ctx)
	if err != nil {
		return nil, false, err
	}
	kept = make([]int, 0, len(tags))
	for _, t := range tags {
		if !ids[t] {
			kept = append(kept, t)
		}
	}
	return kept, len(kept) == 0, nil
}

// ResolveAddonFilters is those two steps for one getAllImages call at browsingLevel: Node runs them
// on a copy of the input for every call, so each call resolves the addons at its own level.
func ResolveAddonFilters(in *Input, addons []browsing.Addon, browsingLevel int, isModerator bool) AddonFilters {
	return resolveGalleryAddons(in, addons, browsingLevel, isModerator, false)
}

// resolveGalleryAddons is ResolveAddonFilters with applyAddonExclusions' own-scope carve-out: on the
// viewer's own creator scope (ownScope) the addons' tags are not excluded.
func resolveGalleryAddons(in *Input, addons []browsing.Addon, browsingLevel int, isModerator, own bool) AddonFilters {
	// enforceBlockedBrowsingTags' `scope: input.newCreators ? 'newCreators' : undefined`.
	scope := ""
	if in.Filters.NewCreators {
		scope = "newCreators"
	}
	resolved := browsing.ResolveAddons(addons, AddonLevel(browsingLevel), isModerator, scope)
	// In the order Node's input holds them: as sent, then (when any) the addons' tags unioned in by a
	// Set, then the challenge tag unioned in. The feed-service query sends this list as is.
	excluded := append([]int(nil), in.ExcludedTagIDs...)
	if !own && len(resolved.ExcludedTagIDs) > 0 {
		excluded = unionInts(excluded, resolved.ExcludedTagIDs)
	}
	if in.HideChallenges {
		excluded = unionInts(excluded, []int{challengeTagID})
	}
	return AddonFilters{
		ExcludedTagIDs: excluded,
		DisablePoi:     in.DisablePoi || resolved.DisablePoi,
		DisableMinor:   in.DisableMinor || resolved.DisableMinor,
	}
}

// Result is the procedure's value: `{nextCursor, items}`.
type Result struct {
	NextCursor Cursor
	Items      []any
}

// Value returns the superjson value of the result.
func (r *Result) Value() superjson.Object {
	next := r.NextCursor.value()
	items := r.Items
	if items == nil {
		items = []any{}
	}
	return superjson.Object{{Key: "nextCursor", Val: next}, {Key: "items", Val: items}}
}

var empty = &Result{}

// Serve is getImagesAsPostsInfiniteHandler for the supported subset.
func Serve(ctx context.Context, d *Deps, req Request) (*Result, error) {
	in := req.Input
	now := clock.Now()
	if d.Now != nil {
		now = d.Now()
	}
	if d.Config.ImageIndexFeed && d.Feed == nil {
		return nil, fallback.New("index-feed-unconfigured")
	}
	inCursor := Cursor{N: in.Cursor, S: in.CursorText}
	var viewer Viewer
	if req.Viewer != nil {
		viewer = *req.Viewer
	}
	browsingLevel, preCap := in.ApplyDomainCap(req.Cap, viewer.IsModerator)

	// The owner's hidden view (`hidden && input.modelId`), checked first: only a moderator or the
	// model's owner (galleryOwnerId: the session user; a banned session has none) gets anything.
	fetchHidden := in.Hidden && in.ModelID != 0
	if fetchHidden && !viewer.IsModerator {
		owner, found, err := d.Gallery.ModelOwner(ctx, in.ModelID)
		if err != nil {
			return nil, err
		}
		if viewer.ID == 0 || !found || owner != viewer.ID {
			return empty, nil
		}
	}
	if served, err := model3dServed(ctx, d.Model3Ds, in.Model3DID, viewer); err != nil {
		return nil, err
	} else if !served {
		return empty, nil
	}

	// Model-gallery gates: settings, the held level of minor / SFW-only models, taken-down and owner-only models.
	var modelIDs []int
	if in.ModelID != 0 {
		modelIDs = append(modelIDs, in.ModelID)
	}
	versionMissing := false
	if in.ModelVersionID != 0 {
		mid, err := d.Gallery.VersionModel(ctx, in.ModelVersionID)
		if err != nil {
			return nil, err
		}
		if mid == 0 {
			versionMissing = true
		} else if mid != in.ModelID {
			modelIDs = append(modelIDs, mid)
		}
	}
	var settings *GallerySettings
	if in.ModelID != 0 {
		s, err := d.gallerySettings(ctx, in.ModelID)
		if err != nil {
			return nil, err
		}
		settings = s
	}
	if !viewer.IsModerator {
		if in.PostID != 0 {
			// The post is a selector too (resolveImageModelIds): its version's model joins the hold and
			// the withholding, with the post author's carve-out (isModelGalleryWithheld).
			ids, withheld, err := postScopeGates(ctx, d, in, viewer.ID)
			if err != nil {
				return nil, err
			}
			if withheld {
				return empty, nil
			}
			modelIDs = ids
		} else {
			if versionMissing {
				// resolveImageModelIds returned null: held level 0 and withheld.
				return empty, nil
			}
			withheld, err := d.Gallery.Withheld(ctx, modelIDs, viewer.ID)
			if err != nil {
				return nil, err
			}
			if withheld {
				return empty, nil
			}
		}
		held, isHeld := 0, false
		for _, mid := range modelIDs {
			s := settings
			if mid != in.ModelID {
				var err error
				if s, err = d.gallerySettings(ctx, mid); err != nil {
					return nil, err
				}
			}
			if lvl, ok := s.HeldLevel(); ok {
				if !isHeld {
					held = browsing.AllLevels
				}
				held &= lvl
				isHeld = true
			}
		}
		if isHeld {
			// preCapBrowsingLevel: (preCap ?? browsingLevel) & held, from the level before the hold.
			pc := browsingLevel
			if preCap != nil {
				pc = *preCap
			}
			pc &= held
			preCap = &pc
			browsingLevel &= held
			if browsingLevel == 0 {
				return empty, nil
			}
		}
	}
	pinned := settings.PinnedFor(in.ModelVersionID)

	// Every getAllImages call below (the pinned and sponsored posts, each page, each completion)
	// strips the blocked tags from its own copy of `tags`: when all of them are blocked, each call is
	// an empty page, so the gallery is empty.
	tags, allBlocked, err := stripBlockedTags(ctx, d.Blocked, in.Tags)
	if err != nil {
		return nil, err
	}
	if in.UnmappedSort != "" {
		if err := unmappedSortFirstPage(ctx, d, in, req, pinned, browsingLevel, preCap, allBlocked, inCursor, now); err != nil {
			return nil, err
		}
	}
	if allBlocked {
		return empty, nil
	}

	// getAllImages resolves its addon exclusions at each call's own browsing level, so the page and
	// the sponsored fetch (which runs at the sponsored level) each get their own.
	addons := d.Addons.Addons(ctx)
	// applyAddonExclusions reads the raw input: the viewer's own `userId`, or (without one) their
	// `username`, case-insensitively.
	own := ownScope(viewer.ID, req.ViewerUsername, in.UserID, in.Username)
	filtersAt := func(lvl int) AddonFilters { return resolveGalleryAddons(in, addons, lvl, viewer.IsModerator, own) }
	pageFilters := filtersAt(browsingLevel)
	excluded := pageFilters.ExcludedTagIDs
	disablePoi := pageFilters.DisablePoi
	disableMinor := pageFilters.DisableMinor

	// The creator scope: `userId ?? findUserIdByUsername(username)` (prepareImageFeedRequest; the pinned
	// and sponsored posts' getAllImages resolve the same name to the same id), after the gates that
	// answer an empty gallery without reading it.
	creatorID := in.UserID
	if creatorID == 0 && in.Username != "" {
		if d.Usernames == nil {
			return nil, fallback.New("username-unconfigured")
		}
		id, found, err := d.Usernames.UserIDByUsername(ctx, in.Username)
		if err != nil {
			return nil, err
		}
		if !found {
			// The feed path answers 404 (getAllImagesIndex); getAllImages reads the primary next.
			return nil, fallback.New("username-miss")
		}
		creatorID = id
	}

	// `newCreators`: the board of the request's color, read once for the feed query and every
	// getAllImages call (each reads the same cache entry in Node).
	var board []int
	if in.Filters.NewCreators {
		if d.NewCreators == nil {
			return nil, fallback.New("new-creators-unconfigured")
		}
		var err error
		if board, err = d.NewCreators.UserIDs(ctx, NewCreatorBoardID(req.BoardColor)); err != nil {
			return nil, err
		}
	}
	q := ImagesQuery{
		Limit:          int(math.Ceil(float64(in.Limit) * 2)), // overscan, so posts can be merged
		Sort:           in.Sort,
		Period:         in.Period,
		PeriodMode:     in.PeriodMode,
		BrowsingLevel:  browsingLevel,
		ModelID:        in.ModelID,
		ModelVersionID: in.ModelVersionID,
		Model3DID:      in.Model3DID,
		Types:          in.Types,
		Generation:     in.Generation,
		WithMeta:       in.WithMeta,
		FromPlatform:   in.FromPlatform,
		DisablePoi:     disablePoi,
		DisableMinor:   disableMinor,
		ExcludedTagIDs: excluded,
		ExcludedUsers:  in.ExcludedUserIDs,
		ViewerID:       viewer.ID,
		IsModerator:    viewer.IsModerator,
		CanSeeSongs:    viewer.CanSeeSongs,
		// Every fetch below reads it: the page, the post completion, the hydrate of the feed's ids,
		// and the pinned and sponsored posts (`...input` in each of the handler's getAllImages calls).
		// So do the tags and the techniques.
		Tools:      in.Tools,
		TagIDs:     tags,
		Techniques: in.Techniques,
		// So does `requiringMeta`, with the request's `domain`. On the feed path the mapper refuses it
		// (an empty page, so no hydrate reads it); the pinned and sponsored posts still apply it.
		RequiringMeta: in.RequiringMeta,
		Domain:        req.BoardColor,
		// `scheduled` too (each call spreads the input): the owner's own scheduled posts are kept by
		// the pinned and sponsored posts, and on the Postgres path by the page and its completions (on
		// the feed path the mapper refuses it first, so no page is hydrated).
		Scheduled: in.Scheduled,
		// So does `postId` (getAllImages' `i."postId" = <postId>`), ordered by the post's own index
		// where there is no model scope (`postId && !modelId`).
		PostID:     in.PostID,
		IndexOrder: in.PostID != 0 && in.ModelID == 0,
		// And the creator scope (`i."userId" = <creator>`, a page of the viewer's own never cached).
		TargetUserID: creatorID,
		// And the filter store's keys: `pending`, `notPublished` where getAllImages honours it
		// (canRequestUnpublished), a moderator's `poiOnly` / `minorOnly`.
		Pending:           in.Filters.Pending,
		NotPublished:      in.Filters.NotPublished && (viewer.IsModerator || (viewer.ID != 0 && creatorID == viewer.ID)),
		PoiOnly:           in.Filters.PoiOnly,
		MinorOnly:         in.Filters.MinorOnly,
		BaseModels:        in.Filters.BaseModels,
		NewCreators:       in.Filters.NewCreators,
		NewCreatorUserIDs: board,
		// A version's gallery reads every image's resources for the post card's auto-detected and
		// manually-added resource icons: the page and its completions (`!!input.modelVersionId`), and
		// the pinned and sponsored posts (only fetched for a version) through extraQuery. A cold
		// image-resources entry falls the request back unless FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS is on
		// (see DESIGN.md, `image-resources-miss`); with Node's implementation deleted (§20.1) that
		// fallback is the hand-back-off 503, not a Node answer.
		IncludeBaseModel: in.ModelVersionID != 0,
	}

	overscan := int(math.Ceil(float64(in.Limit) * 2)) // so posts can be merged
	// The hidden view's page (and its completions) lists the version's hidden images: `ids` is on the
	// page fetch's arguments only, never on the pinned or sponsored posts.
	var hiddenIDs []int
	if fetchHidden {
		hiddenIDs = settings.HiddenFor(in.ModelVersionID)
		postImageIDs, err := d.Gallery.PostImageIDs(ctx, settings.HiddenPostsFor(in.ModelVersionID))
		if err != nil {
			return nil, err
		}
		if len(postImageIDs) > 0 {
			hiddenIDs = hydrate.Unique(append(slices.Clone(hiddenIDs), postImageIDs...))
		}
	}
	pageQ := q
	pageQ.IDs = hiddenIDs
	var src pageSource
	if d.Config.ImageIndexFeed {
		// feedHydrateQuery: the feed already applied the paging, the period and the model scope.
		hq := pageQ
		hq.ModelID, hq.ModelVersionID, hq.Period, hq.Cursor = 0, 0, "AllTime", 0
		hq.ThrowOnStatementTimeout = true
		src = &indexSource{
			feed: d.Feed,
			base: feedsvc.Query{
				BrowsingLevel:   browsingLevel,
				ExcludedTagIDs:  excluded,
				ExcludedUserIDs: in.ExcludedUserIDs,
				ModelID:         in.ModelID,
				ModelVersionID:  in.ModelVersionID,
				Model3DID:       in.Model3DID,
				Types:           in.Types,
				WithMeta:        in.WithMetaFlag,
				FromPlatform:    in.FromPlatform,
				DisableMinor:    disableMinor,
				DisablePoi:      disablePoi,
				ViewerID:        viewer.ID,
				Sort:            galleryFeedSort(in),
				Period:          in.Period,
				HasGeneration:   len(in.Generation) > 0,
				HasRemixOfID:    in.HasRemixOfID,
				RequiringMeta:   in.RequiringMeta,
				Tools:           in.Tools,
				Tags:            tags,
				Techniques:      in.Techniques,
				// Without a creator scope the feed refuses it (an empty page); with one it is
				// `visibility=scheduled`.
				Scheduled: in.Scheduled,
				// `[...postIds, postId]`: refused on the page (`input:postId`), sent beside a completion.
				PostID: in.PostID,
				IDs:    hiddenIDs,
				UserID: creatorID,
				// The mapper refuses `pending` (flag:pending) and reads `notPublished` as sent.
				Pending:           in.Filters.Pending,
				NotPublished:      in.Filters.NotPublished,
				BaseModels:        in.Filters.BaseModels,
				NewCreators:       in.Filters.NewCreators,
				NewCreatorUserIDs: board,
			},
			hydrate: func(ctx context.Context, ids, postIDs []int) ([]Image, error) {
				h := hq
				h.IDs, h.PostIDs, h.Limit = ids, postIDs, len(ids)
				page, err := FetchImages(ctx, d.DB, d.Cache, d.Hydrator, h, viewer, d.Config.VisibleDecorationEvents, now)
				if err != nil {
					return nil, err
				}
				return page.Images, nil
			},
		}
	} else {
		if q.IndexOrder {
			// A post's own media paged on its nullable index (getCursor('i."index"')): not ported for
			// the gallery's page loop.
			return nil, fallback.New("gallery-post-index-order")
		}
		if !in.NumericCursor() {
			// getCursor reads a single-field sort's cursor as one integer; anything else is a 400.
			return nil, fallback.Newf("input-cursor", "%q", in.CursorText)
		}
		src = &dbSource{d: d, q: pageQ, viewer: viewer, now: now}
	}

	// The first page's pinned posts and sponsored post, before the page loop (which skips both).
	fp := &firstPage{}
	if inCursor.None() {
		fetch := func(ctx context.Context, q ImagesQuery) ([]Image, error) {
			page, err := FetchImages(ctx, d.DB, d.Cache, d.Hydrator, q, viewer, d.Config.VisibleDecorationEvents, now)
			if err != nil {
				return nil, err
			}
			return page.Images, nil
		}
		var err error
		fp, err = loadFirstPage(ctx, firstPageArgs{
			fetch:          fetch,
			resources:      d.resources(),
			promotions:     d.promotions(),
			audience:       d.Config.CreatorPromotions,
			viewer:         req.Viewer,
			q:              q,
			filtersAt:      filtersAt,
			bannedSession:  req.BannedSession,
			modelID:        in.ModelID,
			modelVersionID: in.ModelVersionID,
			pinnedIDs:      pinned,
			browsingLevel:  browsingLevel,
			preCap:         preCap,
			now:            now,
		})
		if err != nil {
			return nil, err
		}
	}
	// Past page 1 the pinned posts are not fetched, but their images are still kept off the page.
	skip := make(map[int]bool, len(pinned)+1)
	for _, id := range pinned {
		skip[id] = true
	}
	if id := fp.sponsoredPostID(); id != 0 {
		skip[id] = true
	}
	// Outside the hidden view the version's hidden posts and images are dropped here, not left to the
	// client's filter (ImagesAsPostsInfinite), so their media never leave the server and a page still
	// fills to the limit.
	var hiddenPosts, hiddenImages map[int]bool
	if !fetchHidden {
		hiddenPosts = intSet(settings.HiddenPostsFor(in.ModelVersionID))
		hiddenImages = intSet(settings.HiddenFor(in.ModelVersionID))
		for id := range hiddenPosts {
			skip[id] = true
		}
	}

	posts, cursor, err := collectPosts(ctx, src, inCursor, overscan, in.Limit, skip, hiddenImages)
	if err != nil {
		return nil, err
	}

	// Object.values over integer keys: ascending postId. The sorts below are stable on that order.
	postIDs := make([]int, 0, len(posts))
	for id := range posts {
		postIDs = append(postIDs, id)
	}
	sort.Ints(postIDs)

	if d.Config.LazyPostImages {
		// Without counts every post is completed (getPostImageCounts' failure is logged, not thrown).
		counts, err := PostImageCounts(ctx, d.DB, postIDs)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			counts = nil
		}
		if err := completePosts(ctx, src, posts, postIDs, counts, d.Config.CompletionConcurrency); err != nil {
			return nil, err
		}
	}
	// A completion brings a post's other images back, hidden ones too; a pinned post is fetched by id.
	dropHidden(posts, nil, hiddenImages)
	dropHidden(fp.pinned, hiddenPosts, hiddenImages)

	var reviews map[int]Review
	if in.ModelID != 0 || in.ModelVersionID != 0 {
		// The creators of every merged post, pinned ones included (not the sponsored post).
		var userIDs []int
		seen := map[int]bool{}
		for _, id := range mergedPostIDs(fp.pinned, posts) {
			images, ok := fp.pinned[id]
			if !ok {
				images = posts[id]
			}
			uid := userIDOf(images[0])
			if !seen[uid] {
				seen[uid] = true
				userIDs = append(userIDs, uid)
			}
		}
		var err error
		if reviews, err = d.Gallery.Reviews(ctx, userIDs, in.ModelID, in.ModelVersionID, viewer.ID); err != nil {
			return nil, err
		}
	}

	items := assemble(fp, posts, in.Sort, reviews, d.Config.LazyPostImages)
	return &Result{NextCursor: cursor, Items: items}, nil
}

// collectPosts is the handler's page loop: fetch from cursor, merge images by postId (skipping images
// with no post and the pinned posts), and stop at the end of the feed or once limit posts are held.
// It returns the posts and the cursor the response carries. skip holds the pinned post ids and the
// sponsored post's id.
func collectPosts(ctx context.Context, src pageSource, cursor Cursor, overscan, limit int, skip, skipImages map[int]bool) (map[int][]Image, Cursor, error) {
	posts := map[int][]Image{}
	for {
		images, next, err := src.Page(ctx, cursor, overscan)
		if err != nil {
			return nil, Cursor{}, err
		}
		for _, img := range images {
			if img.PostID == 0 || skip[img.PostID] || skipImages[img.ID] {
				continue
			}
			posts[img.PostID] = append(posts[img.PostID], img)
		}
		cursor = next
		if cursor.None() || len(posts) >= limit {
			return posts, cursor, nil
		}
	}
}

// dropHidden removes hiddenPosts and hiddenImages from posts, and any post left with no image.
func dropHidden(posts map[int][]Image, hiddenPosts, hiddenImages map[int]bool) {
	if len(hiddenPosts) == 0 && len(hiddenImages) == 0 {
		return
	}
	for id, images := range posts {
		images = slices.DeleteFunc(images, func(img Image) bool { return hiddenImages[img.ID] })
		if hiddenPosts[id] || len(images) == 0 {
			delete(posts, id)
		} else {
			posts[id] = images
		}
	}
}

func intSet(ids []int) map[int]bool {
	set := make(map[int]bool, len(ids))
	for _, id := range ids {
		set[id] = true
	}
	return set
}

// unionInts is `[...new Set([...a, ...b])]`: a's order first, duplicates dropped.
func unionInts(a, b []int) []int {
	seen := make(map[int]bool, len(a)+len(b))
	out := make([]int, 0, len(a)+len(b))
	for _, list := range [][]int{a, b} {
		for _, n := range list {
			if !seen[n] {
				seen[n] = true
				out = append(out, n)
			}
		}
	}
	return out
}

// AddonLevel is the level the browsing addons resolve at
// (`onlySelectableLevels(browsingLevel || public) || public`): a 0 level, or one of unselectable
// bits only, resolves them at PG.
func AddonLevel(browsingLevel int) int {
	if browsingLevel == 0 {
		browsingLevel = browsing.PublicLevels
	}
	if l := browsing.OnlySelectable(browsingLevel); l != 0 {
		return l
	}
	return browsing.PublicLevels
}

func userIDOf(img Image) int {
	v, _ := img.User.Get("id")
	n, _ := v.(int64)
	return int(n)
}

type post struct {
	wire      superjson.Object
	pinned    bool
	createdAt time.Time
	reactions int64
	comments  int64
	collected int64
}

func statOf(stats superjson.Object, key string) int64 {
	v, _ := stats.Get(key)
	n, _ := v.(int64)
	return n
}

// GalleryPostImageSlice is GALLERY_POST_IMAGE_SLICE: the images a post carries with lazy post images on.
const GalleryPostImageSlice = 6

// buildPost is the per-post `results` map of the handler (the sponsored post is buildSponsored).
// lazy is buildPostImagesWire's `lazy`: the first GalleryPostImageSlice images (after the Newest index
// sort) and `imageCount`, the post's whole count, before `images`. pinned is `!!pinned[postId]`.
func buildPost(postID int, images []Image, sortBy string, reviews map[int]Review, lazy, pinned bool) post {
	// The post-level fields come from the first image as fetched: the handler destructures it BEFORE
	// it sorts a Newest post's images by index.
	first := images[0]
	createdAt := EarliestByJSDateString(images)
	if sortBy == SortNewest {
		images = append([]Image(nil), images...)
		sort.SliceStable(images, func(a, b int) bool {
			if images[a].Index != images[b].Index {
				return images[a].Index < images[b].Index
			}
			return images[a].ID < images[b].ID
		})
	}
	nsfw := 0
	for _, img := range images {
		nsfw |= img.NsfwLevel
	}
	shown := images
	if lazy && len(shown) > GalleryPostImageSlice {
		shown = shown[:GalleryPostImageSlice]
	}
	wireImages := make([]any, len(shown))
	for i, img := range shown {
		wireImages[i] = img.Wire
	}
	var review any = superjson.Undefined{}
	if r, ok := reviews[userIDOf(first)]; ok {
		var details any
		if r.Details != nil {
			details = *r.Details
		}
		review = superjson.Object{
			{Key: "rating", Val: int64(r.Rating)},
			{Key: "details", Val: details},
			{Key: "recommended", Val: r.Recommended},
			{Key: "id", Val: int64(r.ID)},
		}
	}
	wire := superjson.Object{
		{Key: "postId", Val: int64(postID)},
		{Key: "pinned", Val: pinned},
		{Key: "sponsored", Val: false},
		{Key: "nsfwLevel", Val: int64(nsfw)},
		{Key: "modelVersionId", Val: first.ModelVerID},
		{Key: "publishedAt", Val: first.PublishedAt},
		{Key: "sortAt", Val: first.SortAtWire()},
		{Key: "createdAt", Val: createdAt},
		{Key: "user", Val: first.User},
	}
	if lazy {
		wire = append(wire, superjson.Field{Key: "imageCount", Val: int64(len(images))})
	}
	wire = append(wire,
		superjson.Field{Key: "images", Val: wireImages},
		superjson.Field{Key: "review", Val: review},
	)
	// getReactionTotals & co. read `images[0]` of the built post, i.e. after the Newest index sort.
	stats := images[0].Stats
	return post{
		wire:      wire,
		pinned:    pinned,
		createdAt: createdAt,
		reactions: statOf(stats, "likeCountAllTime") + statOf(stats, "laughCountAllTime") + statOf(stats, "heartCountAllTime") + statOf(stats, "cryCountAllTime") - statOf(stats, "dislikeCountAllTime"),
		comments:  statOf(stats, "commentCountAllTime"),
		collected: statOf(stats, "collectedCountAllTime"),
	}
}

// EarliestByJSDateString reproduces `images.map((i) => new Date(i.sortAt)).sort()[0]`. Array#sort with
// no comparator orders Dates by their STRING form ("Fri Mar 01 2024 …"), so this picks the
// alphabetically first weekday/month/day string, not the earliest instant. Ported as is: the value is
// on the wire and drives the Newest/Oldest post order. (The process runs in UTC, as the Node pods do.)
func EarliestByJSDateString(images []Image) time.Time {
	best := images[0].SortAt
	bestKey := JSDateString(best)
	for _, img := range images[1:] {
		if k := JSDateString(img.SortAt); k < bestKey {
			best, bestKey = img.SortAt, k
		}
	}
	return best
}

// JSDateString is Date#toString in UTC, e.g. "Fri Mar 01 2024 10:00:00 GMT+0000 (Coordinated Universal Time)".
func JSDateString(t time.Time) string {
	return t.UTC().Format("Mon Jan 02 2006 15:04:05") + " GMT+0000 (Coordinated Universal Time)"
}

// sortPosts is the handler's per-sort comparator: pinned posts first, each group in the sort's
// order (every branch of the handler's comparators reduces to that). sort.SliceStable keeps the
// ascending-postId order on ties, as V8's stable Array#sort does. Any other sort leaves the order.
func sortPosts(results []post, sortBy string) {
	var less func(a, b post) bool
	switch sortBy {
	case SortNewest:
		less = func(a, b post) bool { return a.createdAt.UnixMilli() > b.createdAt.UnixMilli() }
	case SortMostReactions:
		less = func(a, b post) bool { return a.reactions > b.reactions }
	case SortMostComments:
		less = func(a, b post) bool { return a.comments > b.comments }
	case SortMostCollected:
		less = func(a, b post) bool { return a.collected > b.collected }
	case SortOldest:
		less = func(a, b post) bool { return a.createdAt.UnixMilli() < b.createdAt.UnixMilli() }
	default:
		return
	}
	sort.SliceStable(results, func(i, j int) bool {
		if results[i].pinned != results[j].pinned {
			return results[i].pinned
		}
		return less(results[i], results[j])
	})
}
