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
	// (gated per viewer by creatorPromotions), and remixGallery (no client asks this route for it).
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

// errUnimplemented marks the port as stubbed: every call fails until the port lands.
var errUnimplemented = errors.New("placementspace: not implemented")

// ParseInput is stubbed.
func ParseInput(map[string]any) (Input, error) { return Input{}, errUnimplemented }

// Serve is stubbed.
func Serve(context.Context, *Deps, Input) (superjson.Object, error) { return nil, errUnimplemented }

// objectSettings is stubbed.
func objectSettings([]byte) (superjson.Object, error) { return nil, errUnimplemented }

// jsValue is stubbed.
func jsValue(*json.Decoder) (any, error) { return nil, errUnimplemented }

// arrayIndex is stubbed.
func arrayIndex(string) bool { return false }

// The port's names, held until it lands.
var _ = []any{surfaces, maxSafeInteger, errSurface, errTarget, errReadCache, errNoImage, errSettings,
	errProductMetadata, errTier, errValue, fallback.Reason, placement.QueryRow}
