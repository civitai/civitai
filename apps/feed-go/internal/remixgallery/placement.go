package remixgallery

// The placement layer's rules for the remix-gallery surface, as getRemixGalleryVisibility reaches them.
// STUB: the tests and goldens land first; the rules follow.

// capTier is one band of a cap table (PlacementPriceTier).
type capTier struct {
	minScore int
	caps     map[string]int
}

// priceCapTiers is PLACEMENT_PRICE_CAP_TIERS.
var priceCapTiers []capTier

// placementConfig is what getPlacementConfig answers for the remix-gallery surface.
type placementConfig struct {
	declineFeeRate          float64
	priceTiers, slotTiers   []capTier
	sellerShare, platformSh float64
}

func parseConfig([]byte) placementConfig { return placementConfig{} }

func tierCap(int, string, []capTier) int { return 0 }

func declineFeeAmount(int, float64) int { return 0 }

// subscriptionRow is one listUserSubscriptionRows row's fields capTiers reads.
type subscriptionRow struct {
	status                    string
	metadata, productMetadata any
}

func capTiers([]subscriptionRow) ([]string, error) { return nil, nil }
