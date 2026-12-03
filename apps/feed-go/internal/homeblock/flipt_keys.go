package homeblock

import (
	_ "embed"
	"encoding/json"
	"sync"
)

// fliptKeysJSON is every FeatureFlagKey with a Flipt key, mapped to it (featureFlags[key].fliptKey,
// src/server/services/feature-flags.service.ts), written from the real registry by
// testdata/golden/gen-home-block.mjs and held to it by
// src/server/__tests__/feed-go-home-block-flipt-keys.test.ts.
//
//go:embed flipt_keys.json
var fliptKeysJSON []byte

var (
	fliptKeysOnce sync.Once
	fliptKeysMap  map[string]string
)

// fliptKeys is getFeatureFliptKey over featureFlagKeys: a home block's `featureFlag` name to its Flipt
// key; a name absent here is one fliptKeyOfHomeBlockFlag answers undefined for. A table that does not
// parse is empty, so every flagged block is handed back (`home-block-flag-unknown`).
func fliptKeys() map[string]string {
	fliptKeysOnce.Do(func() {
		var m map[string]string
		if err := json.Unmarshal(fliptKeysJSON, &m); err != nil {
			m = map[string]string{}
		}
		fliptKeysMap = m
	})
	return fliptKeysMap
}
