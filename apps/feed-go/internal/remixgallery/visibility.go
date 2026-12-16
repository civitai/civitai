package remixgallery

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"

	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// VisibilityInput is a parsed getRemixGalleryVisibilitySchema input.
type VisibilityInput struct {
	ImageID int
	// Level is `browsingLevel` as sent (nil: absent).
	Level *int
}

// The visibility fallbacks.
var (
	// errNoImage is a host image the primary does not hold: Node refuses ("that image no longer exists").
	errNoImage = fallback.New("remix-visibility-no-image")
	// errOwner is the host's owner asking, with Deps.ServeOwnerView off.
	errOwner = fallback.New("remix-visibility-owner")
	// errOwnerBlockedHost is the host's owner asking about their own host carrying a block marker:
	// ownerMediaAllowed lets the owner through an exempt block only, which is not modelled.
	errOwnerBlockedHost = fallback.New("remix-visibility-owner-blocked-host")
	// errViewerPending is a viewer with pending submissions to this host: the rows Node lists (dates,
	// queue images) are not modelled.
	errViewerPending = fallback.New("remix-visibility-viewer-pending")
	// errSettings is a space whose settings carry a `__proto__` key: Object.assign would set the merged
	// object's prototype, which is not modelled.
	errSettings = fallback.New("remix-visibility-settings")
	// errHostNotVisible is a host this port cannot show the viewer may open under the router's host check
	// (assertImageMediaVisible): the visibility statement returns no row, the host's owner blocked the
	// viewer, the host carries a block marker, or its rating is outside the request's domain cap. Node
	// answers each with its NOT_FOUND (or, for a song the viewer's music flag shows, or a capped host in a
	// post-collection the viewer manages, with the gallery).
	errHostNotVisible = fallback.New("remix-visibility-host-not-visible")
	// errPrefsMiss is a signed-in viewer whose blocked-by list is not cached (or no reader is wired): Node
	// reads the database for amIBlockedByUser and fills it, as this port does with Deps.BlockedByFill.
	errPrefsMiss = fallback.New(reasonPrefsMiss)
)

// ReasonPrefsUnread is the hand-back for a blocked-by list that could not be read (Node's read throws).
const ReasonPrefsUnread = "remix-visibility-prefs-unread"

// reasonPrefsMiss is errPrefsMiss's reason.
const reasonPrefsMiss = "remix-visibility-prefs-miss"

// BlockedBy reads the viewer's BlockedByUsers cache (modelfeed.PackedHiddenPrefs.BlockedByUserIDs): ok
// false when it is not cached.
type BlockedBy interface {
	BlockedByUserIDs(ctx context.Context, userID int) (ids []int, ok bool, err error)
}

// ParseVisibilityInput reads the input getRemixGalleryVisibilitySchema accepts, as ParseCardsInput
// does: `input-unknown-key` for a key outside it other than `authed` (transportKeys, ignored),
// `input-invalid` for an `imageId` that is not a positive safe integer or a `browsingLevel` that is
// not an integer from 0 to 2^31-1 (the schema takes any number at or above 0; a fraction is not
// modelled), and `input-invalid` too for an id past int4 (the schema accepts it; Node's primary read
// of the target then fails).
func ParseVisibilityInput(raw map[string]any) (VisibilityInput, error) {
	for k := range raw {
		if k != "imageId" && k != "browsingLevel" && !transportKeys[k] {
			return VisibilityInput{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	f, ok := number(raw["imageId"])
	if !ok || f != math.Trunc(f) || f < 1 || f > maxSafeInteger {
		return VisibilityInput{}, fallback.New("input-invalid")
	}
	in := VisibilityInput{ImageID: int(f)}
	if v, present := raw["browsingLevel"]; present {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f < 0 || f > math.MaxInt32 {
			return VisibilityInput{}, fallback.New("input-invalid")
		}
		l := int(f)
		in.Level = &l
	}
	if !isPgInt4(in.ImageID) {
		return VisibilityInput{}, fallback.New("input-invalid")
	}
	return in, nil
}

// VisibilityLevel is the level the service is called with, as CardsLevel computes it but with this
// schema's default (every browsing level).
func (in VisibilityInput) VisibilityLevel(domainCap int, green bool) int {
	return routerLevel(in.Level, browsing.AllLevels, domainCap, green)
}

// VisibilityRequest is one call.
type VisibilityRequest struct {
	Input VisibilityInput
	// Level is VisibilityInput.VisibilityLevel for the request.
	Level int
	// ViewerID is the signed-in viewer (0: none). A moderator, an API key's user and a banned session
	// are the caller's to hand back.
	ViewerID int
	// Cap is the request's domain cap (requestDomainBrowsingLevelCap: browsing.DomainCap, PG for a request
	// with no Host); 0 is no cap. The host check holds the host's rating to it (canViewImageMedia).
	Cap int
}

// space is the part of resolvePlacementSpaceFor's answer the visibility reads.
type space struct {
	ownerID       int
	ownerUsername *string
	mode          string
	contentRule   string
	price         int
	ownerShare    float64
	freeSlots     int
	declineFee    int
}

// hostImage is readHostImage's row.
type hostImage struct {
	nsfwLevel       int
	minor, showable bool
}

// ServeVisibility answers the call as the router does, for any viewer but a moderator (the host's owner
// only with Deps.ServeOwnerView): first
// the host check (hostVisible: Node answers NOT_FOUND for a host the viewer could not open, before the
// service reads anything), then getRemixGalleryVisibility: the space (resolvePlacementSpaceFor: the target and space rows from the primary, the
// placement config and the owner's score from the replica, the owner's subscriptions from the
// primary), whether the gallery has visible entries and the host's rating, concurrently as Node's
// Promise.all; then, for the owner, their listable pending count, and for any other signed-in viewer,
// their pending submissions. Handed back: errHostNotVisible, errPrefsMiss, ReasonPrefsUnread, errNoImage,
// errOwner, errOwnerBlockedHost, errViewerPending, errSettings,
// errProductMetadata, errTier, and `remix-gallery-value` for a username the writer here would not write as
// JSON.stringify does.
//
// The reserved free-slot count is read only where it is shown (a signed-in viewer who may submit
// here): Node reads it for every caller whenever the space has free slots, and shows it to none but
// that one.
func ServeVisibility(ctx context.Context, d *Deps, req VisibilityRequest) (superjson.Object, error) {
	if err := hostVisible(ctx, d, req); err != nil {
		return nil, err
	}
	id := req.Input.ImageID
	var (
		sp         space
		hasEntries bool
		host       *hostImage
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		var err error
		sp, err = resolveSpace(gctx, d, id, req.ViewerID)
		return err
	})
	g.Go(func() error {
		var err error
		hasEntries, err = galleryHasEntries(gctx, d, id, browsing.OnlySelectable(req.Level))
		return err
	})
	g.Go(func() error {
		var err error
		host, err = readHostImage(gctx, d, id)
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	// The owner is the space's (the primary's target row), as Node's service reads it.
	owner := req.ViewerID != 0 && req.ViewerID == sp.ownerID
	var pendingCount int
	switch {
	case owner:
		// countListablePendingSubmissions: the owner's queue, as the queue can list it.
		var err error
		if pendingCount, err = ownerPendingCount(ctx, d, id, sp.ownerID); err != nil {
			return nil, err
		}
	case req.ViewerID != 0:
		pending, err := hasPending(ctx, d, id, req.ViewerID)
		if err != nil {
			return nil, err
		}
		if pending {
			return nil, errViewerPending
		}
	}
	var accepted any
	if owner {
		// remixGalleryMaxSubmissionLevel over the owner's own setting and host; a host row that no longer
		// resolves fails closed (level 0, minor).
		level, minor := 0, true
		if host != nil {
			level, minor = host.nsfwLevel, host.minor
		}
		accepted = maxSubmissionLevel(sp.contentRule, level, minor)
	}
	canSubmit := req.ViewerID != 0 && !owner && sp.mode != "off" && host != nil && host.showable
	var maxLevel, remaining any
	if canSubmit {
		maxLevel = maxSubmissionLevel(sp.contentRule, host.nsfwLevel, host.minor)
		reserved := 0
		if sp.freeSlots > 0 {
			var err error
			if reserved, err = reservedFreeSlots(ctx, d, id); err != nil {
				return nil, err
			}
		}
		remaining = max(sp.freeSlots-reserved, 0)
	}
	username, err := nullable(sp.ownerUsername)
	if err != nil {
		return nil, err
	}
	open := sp.mode != "off"
	return superjson.Object{
		{Key: "open", Val: open},
		{Key: "hasEntries", Val: hasEntries},
		{Key: "render", Val: open || hasEntries},
		{Key: "price", Val: sp.price},
		{Key: "ownerId", Val: sp.ownerID},
		{Key: "ownerUsername", Val: username},
		{Key: "ownerShare", Val: sp.ownerShare},
		{Key: "freeSlots", Val: sp.freeSlots},
		{Key: "freeSlotsRemaining", Val: remaining},
		{Key: "declineFee", Val: sp.declineFee},
		{Key: "pendingCount", Val: pendingCount},
		{Key: "viewerPending", Val: []any{}},
		{Key: "maxSubmissionLevel", Val: maxLevel},
		{Key: "acceptedMaxLevel", Val: accepted},
	}, nil
}

// hostVisible is the router's host check (assertImageMediaVisible, image-media-visibility.ts) for a
// viewer who is not a moderator, as far as this port can show it passes: nil only when the host is one
// Node's check admits. The visibility statement (hostVisibleSQL, the replica) and, for a signed-in viewer,
// their blocked-by list are read together; then:
//
//   - no row: errHostNotVisible (Node: NOT_FOUND);
//   - the viewer owns the host: errOwner with Deps.ServeOwnerView off (nothing else is read). With it on,
//     the owner passes as canViewImageMedia passes them (their own image, whatever the domain's cap; their
//     blocked-by list is not read, as amIBlockedByUser does not), except over a block marker:
//     errOwnerBlockedHost;
//   - the owner blocked the viewer (amIBlockedByUser): errHostNotVisible; the list not cached: filled
//     with Deps.BlockedByFill (its hidden-prefs-fill-failed and hidden-prefs-shape stand), else
//     errPrefsMiss; not read: ReasonPrefsUnread;
//   - a block marker (a blockedFor, a Blocked scan: ownerMediaAllowed refuses it to anyone but a
//     moderator and, on an exempt block, its owner): errHostNotVisible;
//   - a rating outside the request's domain cap (canViewImageMedia's isRatingWithinCap; unrated and
//     mixed ratings reaching above it fail closed): errHostNotVisible. Node then asks, for a session, the
//     post's collection managers (managesPostCollection), which this port does not.
func hostVisible(ctx context.Context, d *Deps, req VisibilityRequest) error {
	var (
		row       *visibleHost
		blockedBy []int
		prefsOK   bool
		prefsErr  error
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		var err error
		row, err = readVisibleHost(gctx, d, req.Input.ImageID, req.ViewerID)
		return err
	})
	if req.ViewerID != 0 && d.BlockedBy != nil {
		g.Go(func() error {
			blockedBy, prefsOK, prefsErr = d.BlockedBy.BlockedByUserIDs(gctx, req.ViewerID)
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return err
	}
	if row == nil {
		return errHostNotVisible
	}
	if req.ViewerID != 0 {
		// amIBlockedByUser: the viewer's own image is never blocked, and its cache is not read.
		if row.userID == req.ViewerID {
			if !d.ServeOwnerView {
				return errOwner
			}
			if row.blockedFor != nil || row.ingestion == ingestionBlocked {
				return errOwnerBlockedHost
			}
			return nil
		}
		switch {
		case d.BlockedBy == nil:
			return errPrefsMiss
		case prefsErr != nil:
			return fallback.Wrap(ReasonPrefsUnread, prefsErr)
		case !prefsOK:
			// Not cached: BlockedByUsers.getCached fills it (Deps.BlockedByFill), else handed back.
			if d.BlockedByFill == nil {
				return errPrefsMiss
			}
			lists, err := hiddenprefs.UserIDs(ctx, d.BlockedByFill, req.ViewerID, hiddenprefs.FieldBlockedByUsers)
			if err != nil {
				return fillErr(err, reasonPrefsMiss, ReasonPrefsUnread)
			}
			blockedBy = lists[0]
		}
		if slices.Contains(blockedBy, row.userID) {
			return errHostNotVisible
		}
	}
	if row.blockedFor != nil || row.ingestion == ingestionBlocked {
		return errHostNotVisible
	}
	if req.Cap != 0 && (row.nsfwLevel == 0 || row.nsfwLevel&req.Cap != row.nsfwLevel) {
		return errHostNotVisible
	}
	return nil
}

// visibleHost is hostVisibleSQL's row: the host's owner, rating, scan state and block reason.
type visibleHost struct {
	userID, nsfwLevel int
	ingestion         string
	blockedFor        *string
}

// readVisibleHost runs hostVisibleSQL (nil: no row).
func readVisibleHost(ctx context.Context, d *Deps, hostID, viewerID int) (*visibleHost, error) {
	sql, args := hostVisibleSQL(hostID, viewerID)
	var (
		id, userID       int
		level            int32
		postID           *int
		ingestion        string
		blockedFor       *string
		visibleSignedOut *bool
	)
	err := placement.QueryRow(ctx, d.Replica, sql, args, &id, &userID, &level, &postID, &ingestion, &blockedFor, &visibleSignedOut)
	if errors.Is(err, placement.ErrNoRow) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &visibleHost{userID: userID, nsfwLevel: int(level), ingestion: ingestion, blockedFor: blockedFor}, nil
}

// resolveSpace is resolvePlacementSpaceFor({ surface: remixGallery, targetType: image, targetId: id })
// as far as the visibility reads it. The viewer is checked against the owner as soon as the target is
// read: the owner's view is errOwner unless Deps.ServeOwnerView.
func resolveSpace(ctx context.Context, d *Deps, id, viewerID int) (space, error) {
	var (
		ownerID, postID *int
		typ             *string
		username        *string
		imgID           int
	)
	err := placement.QueryRow(ctx, d.Primary, placement.ImageTargetSQL, []any{id}, &imgID, &ownerID, &postID, &typ, &username)
	if errors.Is(err, placement.ErrNoRow) {
		return space{}, errNoImage
	}
	if err != nil {
		return space{}, err
	}
	if ownerID == nil {
		return space{}, errNoImage
	}
	if viewerID != 0 && viewerID == *ownerID && !d.ServeOwnerView {
		return space{}, errOwner
	}
	levels := []placement.Level{{EntityType: "image", EntityID: id}}
	if postID != nil && *postID != 0 {
		levels = append(levels, placement.Level{EntityType: "post", EntityID: *postID})
	}
	levels = append(levels, placement.Level{EntityType: "user", EntityID: *ownerID})
	rows, err := spaceRows(ctx, d, levels)
	if err != nil {
		return space{}, err
	}
	var (
		cfg   placementConfig
		score int
		tiers []string
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		c, err := placement.ReadConfig(gctx, d.Replica, Surface)
		cfg = fromConfig(c)
		return err
	})
	g.Go(func() error {
		var err error
		score, err = placement.ReadScore(gctx, d.Replica, *ownerID)
		return err
	})
	g.Go(func() error {
		var err error
		tiers, err = ownerCapTiers(gctx, d, *ownerID)
		return err
	})
	if err := g.Wait(); err != nil {
		return space{}, err
	}
	sp := space{ownerID: *ownerID, ownerUsername: username, mode: defaultMode, contentRule: defaultContentRule}
	// resolvePlacementSpace: image, then post, then user, for each of mode, price and freeSlots
	// independently; settings merged user < post < image.
	setPrice, setSlots := defaultPrice, defaultFreeSlots
	var modeSet, priceSet, slotsSet bool
	for _, lvl := range []string{"image", "post", "user"} {
		r, ok := rows[lvl]
		if !ok {
			continue
		}
		if !modeSet {
			sp.mode, modeSet = r.mode, true
		}
		if !priceSet && r.price != nil {
			setPrice, priceSet = *r.price, true
		}
		if !slotsSet && r.freeSlots != nil {
			setSlots, slotsSet = *r.freeSlots, true
		}
	}
	rule, err := mergedContentRule(rows)
	if err != nil {
		return space{}, err
	}
	if rule == "any" {
		sp.contentRule = "any"
	}
	// The effective price and free slots under each tier the owner may hold: served only when they agree
	// (errTier).
	for i, tier := range tiers {
		price := max(min(setPrice, tierCap(score, tier, cfg.priceTiers)), 0)
		slots := max(min(setSlots, tierCap(score, tier, cfg.slotTiers)), 0)
		if i > 0 && (price != sp.price || slots != sp.freeSlots) {
			return space{}, errTier
		}
		sp.price, sp.freeSlots = price, slots
	}
	sp.ownerShare = 1 - cfg.sellerShare - cfg.platformSh
	sp.declineFee = declineFeeAmount(sp.price, cfg.declineFeeRate)
	return sp, nil
}

// spaceRow is one PlacementSpace row.
type spaceRow struct {
	mode             string
	price, freeSlots *int
	settings         []byte
}

// spaceRows is placement.SpaceRows for this surface on the primary, keyed by entityType.
func spaceRows(ctx context.Context, d *Deps, levels []placement.Level) (map[string]spaceRow, error) {
	rows, err := placement.SpaceRows(ctx, d.Primary, Surface, levels)
	if err != nil {
		return nil, err
	}
	out := make(map[string]spaceRow, len(rows))
	for k, r := range rows {
		out[k] = spaceRow{mode: r.Mode, price: r.Price, freeSlots: r.FreeSlots, settings: r.Settings}
	}
	return out, nil
}

// mergedContentRule is remixGalleryContentRule's input, `Object.assign({}, user, post, image)
// .contentRule`, over the rows' settings: the most specific object holding the key wins, whatever its
// value. Settings that are not a JSON object contribute no `contentRule`.
func mergedContentRule(rows map[string]spaceRow) (any, error) {
	var rule any
	for _, lvl := range []string{"user", "post", "image"} {
		r, ok := rows[lvl]
		if !ok || r.settings == nil {
			continue
		}
		var m map[string]json.RawMessage
		if json.Unmarshal(r.settings, &m) != nil {
			continue
		}
		if _, bad := m["__proto__"]; bad {
			return nil, errSettings
		}
		if v, has := m["contentRule"]; has {
			var x any
			if err := json.Unmarshal(v, &x); err != nil {
				return nil, err
			}
			rule = x
		}
	}
	return rule, nil
}

// ownerCapTiers is placement.OwnerCapTiers on the primary under Deps.TierKey: the owner's one tier for
// `tier`, every tier for none or another key (errTier decides).
func ownerCapTiers(ctx context.Context, d *Deps, ownerID int) ([]string, error) {
	return remixTiers(placement.OwnerCapTiers(ctx, d.Primary, ownerID, d.TierKey))
}

// galleryHasEntries is galleryHasEntries({ hostImageId: id, browsingLevel }) with levels already
// onlySelectableLevels: the hosts cache first (most hosts have no placement at all), then the
// statement.
func galleryHasEntries(ctx context.Context, d *Deps, id, levels int) (bool, error) {
	with, err := hostsWithEntries(ctx, d, []int{id})
	if err != nil {
		return false, err
	}
	if !with[id] {
		return false, nil
	}
	sql, args := hasEntriesSQL(id, levels)
	var exists bool
	if err := placement.QueryRow(ctx, d.Replica, sql, args, &exists); err != nil && !errors.Is(err, placement.ErrNoRow) {
		return false, err
	}
	return exists, nil
}

// readHostImage is readHostImage(id) (nil: no row).
func readHostImage(ctx context.Context, d *Deps, id int) (*hostImage, error) {
	sql, args := hostImageSQL(id)
	var (
		level           int32
		minor, showable bool
	)
	err := placement.QueryRow(ctx, d.Replica, sql, args, &level, &minor, &showable)
	if errors.Is(err, placement.ErrNoRow) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &hostImage{nsfwLevel: int(level), minor: minor, showable: showable}, nil
}

// maxSubmissionLevel is remixGalleryMaxSubmissionLevel: the host's level, or XXX under the `any` rule,
// held to the minor ceiling on a minor host.
func maxSubmissionLevel(rule string, hostLevel int, hostMinor bool) int {
	ceiling := hostLevel
	if rule == "any" {
		ceiling = nsfwXXX
	}
	if hostMinor {
		ceiling = min(ceiling, minorHostMaxLevel)
	}
	return ceiling
}

// ownerPendingCount is countListablePendingSubmissions (the replica): ownerPendingCountSQL's count.
func ownerPendingCount(ctx context.Context, d *Deps, id, ownerID int) (int, error) {
	sql, args := ownerPendingCountSQL(id, ownerID)
	var n int64
	if err := placement.QueryRow(ctx, d.Replica, sql, args, &n); err != nil {
		if errors.Is(err, placement.ErrNoRow) {
			return 0, nil
		}
		return 0, err
	}
	return int(n), nil
}

// hasPending is whether listViewerPendingRemixPlacements returns any row.
func hasPending(ctx context.Context, d *Deps, id, viewerID int) (bool, error) {
	sql, args := pendingSQL(id, viewerID)
	rows, err := d.Replica.Query(ctx, sql, args...)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	found := rows.Next()
	rows.Close()
	return found, rows.Err()
}

// reservedFreeSlots is placement.ReservedFreeSlots for this surface on the replica.
func reservedFreeSlots(ctx context.Context, d *Deps, id int) (int, error) {
	return placement.ReservedFreeSlots(ctx, d.Replica, Surface, TargetType, id)
}
