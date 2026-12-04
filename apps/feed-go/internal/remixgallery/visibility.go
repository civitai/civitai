package remixgallery

import (
	"context"
	"encoding/json"
	"errors"
	"math"

	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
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
	// errOwner is the host's owner asking: their pending count and accepted ceiling are not modelled.
	errOwner = fallback.New("remix-visibility-owner")
	// errViewerPending is a viewer with pending submissions to this host: the rows Node lists (dates,
	// queue images) are not modelled.
	errViewerPending = fallback.New("remix-visibility-viewer-pending")
	// errSettings is a space whose settings carry a `__proto__` key: Object.assign would set the merged
	// object's prototype, which is not modelled.
	errSettings = fallback.New("remix-visibility-settings")
)

// ParseVisibilityInput reads the input getRemixGalleryVisibilitySchema accepts, as ParseCardsInput
// does: `input-unknown-key` for a key outside it, `input-invalid` for an `imageId` that is not a
// positive safe integer or a `browsingLevel` that is not an integer from 0 to 2^31-1 (the schema takes
// any number at or above 0; a fraction is not modelled), and `input-invalid` too for an id past int4
// (the schema accepts it; Node's primary read of the target then fails).
func ParseVisibilityInput(raw map[string]any) (VisibilityInput, error) {
	for k := range raw {
		if k != "imageId" && k != "browsingLevel" {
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

// ServeVisibility answers the call as getRemixGalleryVisibility does, for a viewer who is not the
// host's owner: the space (resolvePlacementSpaceFor: the target and space rows from the primary, the
// placement config and the owner's score from the replica, the owner's subscriptions from the
// primary), whether the gallery has visible entries and the host's rating, concurrently as Node's
// Promise.all; then, for a signed-in viewer, their pending submissions. Handed back: errNoImage,
// errOwner, errViewerPending, errSettings, errProductMetadata, errTier, and `remix-gallery-value` for a username
// the writer here would not write as JSON.stringify does.
//
// The reserved free-slot count is read only where it is shown (a signed-in viewer who may submit
// here): Node reads it for every caller whenever the space has free slots, and shows it to none but
// that one.
func ServeVisibility(ctx context.Context, d *Deps, req VisibilityRequest) (superjson.Object, error) {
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
	if req.ViewerID != 0 {
		pending, err := hasPending(ctx, d, id, req.ViewerID)
		if err != nil {
			return nil, err
		}
		if pending {
			return nil, errViewerPending
		}
	}
	canSubmit := req.ViewerID != 0 && sp.mode != "off" && host != nil && host.showable
	var maxLevel, remaining any
	if canSubmit {
		ceiling := host.nsfwLevel
		if sp.contentRule == "any" {
			ceiling = nsfwXXX
		}
		if host.minor {
			ceiling = min(ceiling, minorHostMaxLevel)
		}
		maxLevel = ceiling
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
		{Key: "pendingCount", Val: 0},
		{Key: "viewerPending", Val: []any{}},
		{Key: "maxSubmissionLevel", Val: maxLevel},
		{Key: "acceptedMaxLevel", Val: nil},
	}, nil
}

// resolveSpace is resolvePlacementSpaceFor({ surface: remixGallery, targetType: image, targetId: id })
// as far as the visibility reads it. The viewer is checked against the owner as soon as the target is
// read: the owner's view is errOwner.
func resolveSpace(ctx context.Context, d *Deps, id, viewerID int) (space, error) {
	var (
		ownerID, postID *int
		typ             *string
		username        *string
		imgID           int
	)
	err := queryRow(ctx, d.Primary, targetSQL, []any{id}, &imgID, &ownerID, &postID, &typ, &username)
	if errors.Is(err, errNoRow) {
		return space{}, errNoImage
	}
	if err != nil {
		return space{}, err
	}
	if ownerID == nil {
		return space{}, errNoImage
	}
	if viewerID != 0 && viewerID == *ownerID {
		return space{}, errOwner
	}
	levels := []spaceLevel{{"image", id}}
	if postID != nil && *postID != 0 {
		levels = append(levels, spaceLevel{"post", *postID})
	}
	levels = append(levels, spaceLevel{"user", *ownerID})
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
		var raw []byte
		var key string
		err := queryRow(gctx, d.Replica, configSQL, []any{configKey}, &key, &raw)
		if err != nil && !errors.Is(err, errNoRow) {
			return err
		}
		if string(raw) == "null" {
			raw = nil
		}
		cfg = parseConfig(raw)
		return nil
	})
	g.Go(func() error {
		var s *int32
		err := queryRow(gctx, d.Replica, scoreSQL, []any{*ownerID}, &s)
		if err != nil && !errors.Is(err, errNoRow) {
			return err
		}
		if s != nil {
			score = int(*s)
		}
		return nil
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

// spaceRows reads the levels' rows, keyed by entityType.
func spaceRows(ctx context.Context, d *Deps, levels []spaceLevel) (map[string]spaceRow, error) {
	sql, args := spacesSQL(levels)
	rows, err := d.Primary.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]spaceRow{}
	for rows.Next() {
		var (
			entity string
			r      spaceRow
			p, f   *int32
		)
		if err := rows.Scan(&entity, &r.mode, &p, &f, &r.settings); err != nil {
			return nil, err
		}
		if p != nil {
			v := int(*p)
			r.price = &v
		}
		if f != nil {
			v := int(*f)
			r.freeSlots = &v
		}
		// rows.find(entityType): the first row of a type (the triple is unique, so the only one).
		if _, seen := out[entity]; !seen {
			out[entity] = r
		}
	}
	return out, rows.Err()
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

// ownerCapTiers is the tiers placementPriceRange's tier may be: getCapTierViaKysely's rows (the primary)
// through capTiers.
func ownerCapTiers(ctx context.Context, d *Deps, ownerID int) ([]string, error) {
	sql, args := subscriptionsSQL(ownerID)
	rows, err := d.Primary.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var subs []subscriptionRow
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		if len(vals) != 23 {
			return nil, errProductMetadata
		}
		status, _ := vals[1].(string)
		subs = append(subs, subscriptionRow{status: status, metadata: vals[9], productMetadata: vals[14]})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return capTiers(subs)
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
	if err := queryRow(ctx, d.Replica, sql, args, &exists); err != nil && !errors.Is(err, errNoRow) {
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
	err := queryRow(ctx, d.Replica, sql, args, &level, &minor, &showable)
	if errors.Is(err, errNoRow) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &hostImage{nsfwLevel: int(level), minor: minor, showable: showable}, nil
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

// reservedFreeSlots is displayedReservedFreeSlots: countFreeTier over reservedFreeSlotsWhere, net of
// team- and event-waived rows, read in sequence and skipped past an empty base count.
func reservedFreeSlots(ctx context.Context, d *Deps, id int) (int, error) {
	count := func(waiver string) (int, error) {
		sql, args := reservedSQL(id, waiver)
		var n int64
		if err := queryRow(ctx, d.Replica, sql, args, &n); err != nil {
			return 0, err
		}
		return int(n), nil
	}
	all, err := count("")
	if err != nil || all == 0 {
		return 0, err
	}
	team, err := count("team")
	if err != nil {
		return 0, err
	}
	event, err := count("event")
	if err != nil {
		return 0, err
	}
	return all - team - event, nil
}

// errNoRow is queryRow's answer for a statement returning no row (never a fallback: each caller
// decides what no row means).
var errNoRow = errors.New("remixgallery: no row")

// queryRow runs a statement and scans its first row.
func queryRow(ctx context.Context, q Querier, sql string, args []any, dest ...any) error {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return errNoRow
	}
	if err := rows.Scan(dest...); err != nil {
		return err
	}
	rows.Close()
	return rows.Err()
}
