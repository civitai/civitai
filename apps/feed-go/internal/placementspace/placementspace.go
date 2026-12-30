// Package placementspace answers `placement.getSpace` (src/server/routers/placement.router.ts) for the
// one input the web client sends it, a sticker space on an image (useImagePlacementSpace,
// src/components/Sticker/placement.util.ts): resolvePlacementSpaceFor (placement-space.service.ts) on
// the flag-off path of `placement-space-read-cache`, through the shared rules and reads of
// internal/placement. DESIGN.md §32.
package placementspace

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Surface and TargetType are the one space this port resolves.
const (
	Surface    = "sticker"
	TargetType = "image"
)

// surfaces is placementSurfaces (PLACEMENT_SURFACES' keys): the input schema's enum.
var surfaces = []string{"sticker", "remixGallery", "galleryPromotion", "modelPromotion", "storyline"}

// maxSafeInteger is Number.MAX_SAFE_INTEGER.
const maxSafeInteger = 1<<53 - 1

// ReadCacheFlag is FLIPT_FEATURE_FLAGS.PLACEMENT_SPACE_READ_CACHE: on, Node serves the space rows from
// its Redis display cache (resolvePlacementSpaceForDisplay), which this port does not read.
const ReadCacheFlag = "placement-space-read-cache"

// Switch is the global flag's state as flipt.Switch keeps it.
type Switch interface {
	// Off reports whether the flag is known to be off.
	Off() bool
}

// Deps is what Serve reads.
type Deps struct {
	// Primary answers the statements Node sends to the primary: the target, the space rows and the
	// owner's subscriptions.
	Primary placement.Querier
	// Replica answers the placement config, the owner's score and the reserved free-slot counts.
	Replica placement.Querier
	// ReadCache is ReadCacheFlag (nil, or not known to be off: every request is errReadCache).
	ReadCache Switch
	// TierKey is TIER_METADATA_KEY as config reads it (`tier` when unset): the product metadata key Node
	// reads a subscription's tier under. Any other value leaves the owner's tier unknown (errTier).
	TierKey string
}

// The hand-backs. Each is a shape this port does not answer; Node answers it.
var (
	// errSurface is a surface other than sticker: storyline (Node refuses it), the promotion surfaces
	// (gated per viewer by creatorPromotions or sponsoredModelSlots), and remixGallery (no client asks this route for it).
	errSurface = fallback.New("placement-space-surface")
	// errTarget is a model target: no sticker is placed on a model, and Node refuses it.
	errTarget = fallback.New("placement-space-target")
	// errReadCache is ReadCacheFlag on, or not known to be off.
	errReadCache = fallback.New("placement-space-read-cache")
	// errNoImage is an image the primary does not hold: Node refuses ("that image no longer exists").
	errNoImage = fallback.New("placement-space-no-image")
	// errSettings is a space's settings this port does not merge and write as Node does: not a JSON
	// object (null aside), or one holding, at any depth, a `__proto__` key, an array-index key (which JS
	// orders first), a number past float64 or a negative zero.
	errSettings = fallback.New("placement-space-settings")
	// errProductMetadata is placement.ErrProductMetadata: an owner's subscription whose product metadata
	// this port cannot say subscriptionProductMetadataSchema.parse accepts (Node throws on a refusal).
	errProductMetadata = fallback.New("placement-space-product-metadata")
	// errTier is an owner in good standing on a subscription whose cap tier is not read here
	// (TIER_METADATA_KEY other than `tier`), where the caps would differ by tier.
	errTier = fallback.New("placement-space-tier")
	// errValue is a string member the superjson and devalue writers here would not write as Node does.
	errValue = fallback.New("placement-space-value")
)

// Input is a parsed getPlacementSpaceSchema input.
type Input struct {
	Surface    string
	TargetType string
	TargetID   int
}

// transportKeys are the keys the site's tRPC client adds to a signed-in browser's object input
// (`authed`, authedCacheBypassLink) that getPlacementSpaceSchema strips, whatever their value: ignored,
// as the resolver never sees them.
var transportKeys = map[string]bool{"authed": true}

// ParseInput reads the input getPlacementSpaceSchema accepts: `input-unknown-key` for a key outside it
// other than `authed` (transportKeys, ignored; the schema strips any other one too, not modelled),
// `input-invalid` for a surface outside placementSurfaces, a targetType other than image or model, or a
// targetId that is not a positive safe integer, and `input-invalid` too for an id past int4 (the schema
// accepts it; Node's primary read then fails).
func ParseInput(raw map[string]any) (Input, error) {
	for k := range raw {
		if k != "surface" && k != "targetType" && k != "targetId" && !transportKeys[k] {
			return Input{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	var in Input
	s, ok := raw["surface"].(string)
	if !ok || !contains(surfaces, s) {
		return Input{}, fallback.New("input-invalid")
	}
	in.Surface = s
	t, ok := raw["targetType"].(string)
	if !ok || (t != "image" && t != "model") {
		return Input{}, fallback.New("input-invalid")
	}
	in.TargetType = t
	f, ok := number(raw["targetId"])
	if !ok || f != math.Trunc(f) || f < 1 || f > maxSafeInteger || f > math.MaxInt32 {
		return Input{}, fallback.New("input-invalid")
	}
	in.TargetID = int(f)
	return in, nil
}

// number is a JSON number's value (finite).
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

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Serve answers the call as the router does with `placement-space-read-cache` off:
// assertPromotionSurfaceReadable, then resolvePlacementSpaceFor. Read in Node's pools: the target, then
// the space rows (the primary); the placement config and the owner's score (the replica) with the
// owner's subscriptions (the primary); then, when the space has free slots, the reserved count (the
// replica). Nothing is written. Handed back: errSurface, errTarget, errReadCache, errNoImage,
// errSettings, errProductMetadata, errTier, errValue.
func Serve(ctx context.Context, d *Deps, in Input) (superjson.Object, error) {
	if in.Surface != Surface {
		return nil, errSurface
	}
	if in.TargetType != TargetType {
		return nil, errTarget
	}
	if d.ReadCache == nil || !d.ReadCache.Off() {
		return nil, errReadCache
	}
	id := in.TargetID
	var (
		imgID     int
		ownerID   *int
		postID    *int
		imageType *string
		username  *string
	)
	err := placement.QueryRow(ctx, d.Primary, placement.ImageTargetSQL, []any{id}, &imgID, &ownerID, &postID, &imageType, &username)
	if errors.Is(err, placement.ErrNoRow) {
		return nil, errNoImage
	}
	if err != nil {
		return nil, err
	}
	if ownerID == nil {
		return nil, errNoImage
	}
	owner := *ownerID
	levels := []placement.Level{{EntityType: "image", EntityID: id}}
	if postID != nil && *postID != 0 {
		levels = append(levels, placement.Level{EntityType: "post", EntityID: *postID})
	}
	levels = append(levels, placement.Level{EntityType: "user", EntityID: owner})
	rows, err := placement.SpaceRows(ctx, d.Primary, Surface, levels)
	if err != nil {
		return nil, err
	}
	// at(entityType): the level's setting, its settings `row.settings ?? {}`.
	type level struct {
		mode             string
		price, freeSlots *int
		settings         superjson.Object
	}
	at := map[string]*level{}
	for _, name := range []string{"image", "post", "user"} {
		r, ok := rows[name]
		if !ok {
			continue
		}
		settings, err := objectSettings(r.Settings)
		if err != nil {
			return nil, err
		}
		at[name] = &level{mode: r.Mode, price: r.Price, freeSlots: r.FreeSlots, settings: settings}
	}
	mediaType := "image"
	if imageType != nil && *imageType == "video" {
		mediaType = "video"
	}
	// mediaClosed: the account's media types (stickerMediaTypes) leave this one out, which closes the
	// account level only.
	userMode := ""
	if acc := at["user"]; acc != nil {
		userMode = acc.mode
		if !contains(stickerMediaTypes(acc.settings), mediaType) {
			userMode = "off"
		}
	}
	// resolvePlacementSpace: image, then post, then user, for each of mode, price and freeSlots
	// independently; settings merged user < post < image.
	def := placement.Surfaces[Surface]
	mode, setPrice, setSlots := def.Mode, def.Price, def.FreeSlots
	var modeSet, priceSet, slotsSet bool
	for _, name := range []string{"image", "post", "user"} {
		l := at[name]
		if l == nil {
			continue
		}
		if !modeSet {
			mode, modeSet = l.mode, true
			if name == "user" {
				mode = userMode
			}
		}
		if !priceSet && l.price != nil {
			setPrice, priceSet = *l.price, true
		}
		if !slotsSet && l.freeSlots != nil {
			setSlots, slotsSet = *l.freeSlots, true
		}
	}
	merged := superjson.Object{}
	for _, name := range []string{"user", "post", "image"} {
		if l := at[name]; l != nil {
			for _, f := range l.settings {
				merged.Set(f.Key, f.Val)
			}
		}
	}

	var (
		cfg   placement.Config
		score int
		tiers []string
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		var err error
		cfg, err = placement.ReadConfig(gctx, d.Replica, Surface)
		return err
	})
	g.Go(func() error {
		var err error
		score, err = placement.ReadScore(gctx, d.Replica, owner)
		return err
	})
	g.Go(func() error {
		var err error
		tiers, err = placement.OwnerCapTiers(gctx, d.Primary, owner, d.TierKey)
		if errors.Is(err, placement.ErrProductMetadata) {
			return errProductMetadata
		}
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	// placementPriceRange under each tier the owner may hold: served only when they agree (errTier).
	cp, slotCap := 0, 0
	for i, tier := range tiers {
		c, s := placement.TierCap(score, tier, cfg.PriceTiers), placement.TierCap(score, tier, cfg.SlotTiers)
		if i > 0 && (c != cp || s != slotCap) {
			return nil, errTier
		}
		cp, slotCap = c, s
	}
	price := max(min(setPrice, cp), 0)
	freeSlots := max(min(setSlots, slotCap), 0)
	reserved := 0
	if freeSlots > 0 {
		if reserved, err = placement.ReservedFreeSlots(ctx, d.Replica, Surface, TargetType, id); err != nil {
			return nil, err
		}
	}
	var user any
	if username != nil {
		if user, err = str(*username); err != nil {
			return nil, err
		}
	}
	modeVal, err := str(mode)
	if err != nil {
		return nil, err
	}
	return superjson.Object{
		{Key: "ownerId", Val: owner},
		{Key: "mediaType", Val: mediaType},
		{Key: "ownerUsername", Val: user},
		{Key: "mode", Val: modeVal},
		{Key: "setPrice", Val: setPrice},
		{Key: "price", Val: price},
		{Key: "cap", Val: cp},
		{Key: "ownerShare", Val: 1 - cfg.SellerShare - cfg.PlatformShare},
		{Key: "declineFee", Val: placement.DeclineFeeAmount(price, cfg.DeclineFeeRate)},
		{Key: "declineFeeRate", Val: cfg.DeclineFeeRate},
		{Key: "hostDeclineFeePercent", Val: nil},
		{Key: "setFreeSlots", Val: setSlots},
		{Key: "freeSlots", Val: freeSlots},
		{Key: "freeSlotCap", Val: slotCap},
		{Key: "freeSlotsRemaining", Val: max(freeSlots-reserved, 0)},
		{Key: "settings", Val: merged},
	}, nil
}

// stickerMediaTypes is stickerMediaTypes(settings): the known media types an array `mediaTypes` names,
// both when it is absent, not an array, or names neither.
func stickerMediaTypes(settings superjson.Object) []string {
	both := []string{"image", "video"}
	v, _ := settings.Get("mediaTypes")
	stored, ok := v.([]any)
	if !ok {
		return both
	}
	var known []string
	for _, t := range both {
		for _, e := range stored {
			if s, ok := e.(string); ok && s == t {
				known = append(known, t)
				break
			}
		}
	}
	if len(known) == 0 {
		return both
	}
	return known
}

// objectSettings is a settings column's value as JSON.parse gives it, `?? {}`: SQL NULL and JSON null
// are the empty object; anything but an object is errSettings, and so is any value jsValue refuses.
func objectSettings(raw []byte) (superjson.Object, error) {
	if raw == nil {
		return superjson.Object{}, nil
	}
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.UseNumber()
	v, err := jsValue(d)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return nil, errSettings
	}
	switch t := v.(type) {
	case nil:
		return superjson.Object{}, nil
	case superjson.Object:
		return t, nil
	}
	return nil, errSettings
}

// jsValue reads the next JSON value as JSON.parse builds it, members in the text's order (Postgres
// writes jsonb keys in its own order, which JSON.parse keeps unless a key is an array index: those are
// errSettings, as is `__proto__`), numbers as the double JSON.parse reads (one past float64, or a
// negative zero, errSettings), strings as errValue rules them.
func jsValue(d *json.Decoder) (any, error) {
	tok, err := d.Token()
	if err != nil {
		return nil, errSettings
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := superjson.Object{}
			for d.More() {
				kt, err := d.Token()
				if err != nil {
					return nil, errSettings
				}
				k, ok := kt.(string)
				if !ok || k == "__proto__" || arrayIndex(k) {
					return nil, errSettings
				}
				if _, err := str(k); err != nil {
					return nil, err
				}
				v, err := jsValue(d)
				if err != nil {
					return nil, err
				}
				obj = append(obj, superjson.Field{Key: k, Val: v})
			}
			if _, err := d.Token(); err != nil {
				return nil, errSettings
			}
			return obj, nil
		case '[':
			arr := []any{}
			for d.More() {
				v, err := jsValue(d)
				if err != nil {
					return nil, err
				}
				arr = append(arr, v)
			}
			if _, err := d.Token(); err != nil {
				return nil, errSettings
			}
			return arr, nil
		}
		return nil, errSettings
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		if err != nil || math.IsInf(f, 0) || math.IsNaN(f) || (f == 0 && math.Signbit(f)) {
			return nil, errSettings
		}
		return f, nil
	case string:
		return str(t)
	case bool, nil:
		return t, nil
	}
	return nil, errSettings
}

// arrayIndex reports whether k is a canonical array index (0 to 2^32-2), which a JS object orders
// before its other keys.
func arrayIndex(k string) bool {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for _, r := range k {
		if r < '0' || r > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}

// str is a string member's value, or errValue: valid UTF-8 without U+2028 or U+2029 (which the devalue
// writer escapes otherwise than Node's).
func str(s string) (any, error) {
	if !utf8.ValidString(s) || strings.ContainsAny(s, "  ") {
		return nil, errValue
	}
	return s, nil
}
