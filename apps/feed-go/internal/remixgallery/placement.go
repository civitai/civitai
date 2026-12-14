package remixgallery

import (
	"errors"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
)

// The placement layer's pure rules for the remix-gallery surface, as getRemixGalleryVisibility reaches
// them through resolvePlacementSpaceFor. The rules themselves are internal/placement's (shared with
// placement.getSpace); these are this surface's names for them.

// The remixGallery row of PLACEMENT_SURFACES, and NsfwLevel.XXX.
var (
	defaultPrice     = placement.Surfaces[Surface].Price
	defaultFreeSlots = placement.Surfaces[Surface].FreeSlots
)

const nsfwXXX = 16 // NsfwLevel.XXX

// capTier is one band of a cap table (placement.CapTier).
type capTier struct {
	minScore int
	caps     map[string]int
}

func toCapTiers(tiers []placement.CapTier) []capTier {
	out := make([]capTier, 0, len(tiers))
	for _, t := range tiers {
		out = append(out, capTier{t.MinScore, t.Caps})
	}
	return out
}

func fromCapTiers(tiers []capTier) []placement.CapTier {
	out := make([]placement.CapTier, 0, len(tiers))
	for _, t := range tiers {
		out = append(out, placement.CapTier{MinScore: t.minScore, Caps: t.caps})
	}
	return out
}

// priceCapTiers is PLACEMENT_PRICE_CAP_TIERS.
var priceCapTiers = toCapTiers(placement.PriceCapTiers)

// placementConfig is what getPlacementConfig answers for the remix-gallery surface.
type placementConfig struct {
	declineFeeRate          float64
	priceTiers, slotTiers   []capTier
	sellerShare, platformSh float64
}

func fromConfig(c placement.Config) placementConfig {
	return placementConfig{
		declineFeeRate: c.DeclineFeeRate,
		priceTiers:     toCapTiers(c.PriceTiers),
		slotTiers:      toCapTiers(c.SlotTiers),
		sellerShare:    c.SellerShare,
		platformSh:     c.PlatformShare,
	}
}

// parseConfig is placement.ParseConfig for this surface.
func parseConfig(raw []byte) placementConfig { return fromConfig(placement.ParseConfig(raw, Surface)) }

// tierCap is placement.TierCap.
func tierCap(score int, tier string, tiers []capTier) int {
	return placement.TierCap(score, tier, fromCapTiers(tiers))
}

// declineFeeAmount is placement.DeclineFeeAmount.
func declineFeeAmount(amount int, rate float64) int { return placement.DeclineFeeAmount(amount, rate) }

// productMetadataValid is placement.ProductMetadataValid.
func productMetadataValid(m map[string]any) bool { return placement.ProductMetadataValid(m) }

// errProductMetadata is placement.ErrProductMetadata on this route: a subscription whose product
// metadata is not one this port can say subscriptionProductMetadataSchema.parse accepts (Node throws on a
// refusal). The schema's own `tier` field is required; which key the tier is then read from is errTier's
// question.
var errProductMetadata = fallback.New("remix-visibility-product-metadata")

// subscriptionRow is one listUserSubscriptionRows row's fields capTiers reads.
type subscriptionRow struct {
	status                    string
	metadata, productMetadata any
}

// errTier is an owner with a good-standing subscription whose cap tier would change the answer, when the
// tier is not read here. Node reads the tier from the product metadata under env.TIER_METADATA_KEY. With
// Deps.TierKey `tier` (FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER on, TIER_METADATA_KEY unset or `tier`)
// the owner's one tier is read as Node reads it (placement.CapTiers) and errTier is never returned; with
// none (the default) or another key, no tier is read: an answer that is the same for every tier (free,
// bronze, silver, gold; anything else reads as free) is served, any other is handed back.
var errTier = fallback.New("remix-visibility-tier")

// capTiers is placement.CapTiers with no tier key: free alone when no row is in good standing, else every
// tier (errTier decides), a refused product metadata being errProductMetadata.
func capTiers(rows []subscriptionRow) ([]string, error) {
	subs := make([]placement.SubscriptionRow, 0, len(rows))
	for _, r := range rows {
		subs = append(subs, placement.SubscriptionRow{Status: r.status, Metadata: r.metadata, ProductMetadata: r.productMetadata})
	}
	return remixTiers(placement.CapTiers(subs, ""))
}

// remixTiers names placement.ErrProductMetadata for this route.
func remixTiers(tiers []string, err error) ([]string, error) {
	if errors.Is(err, placement.ErrProductMetadata) {
		return nil, errProductMetadata
	}
	return tiers, err
}
