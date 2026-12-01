package config

import (
	"fmt"
	"strings"
)

// Eval mode never opens the primary database and never wires the principal-cache miss fill (run()). A
// switch that needs either would refuse startup, so an eval deployment copying a serving config had to
// strip each such switch by hand and fell behind whenever one was added. Instead eval mode turns them
// off, and logs which.
//
// What decides is the validator itself, never a separate rule: a switch is forced off exactly when its
// own validator refuses it in eval's circumstances (primary closed, fill not wired). A new switch with
// the same need is covered by adding its validator here; TestEveryValidatorIsEvalClassified fails
// until every Validate* method in this package is either an evalNeeds entry or named in
// evalIndependent.

// evalNeed is one switch that needs the primary database or the key-miss fill.
type evalNeed struct {
	// Env is the switch's environment name, for the log line.
	Env string
	// Validator is the Validate* method that refuses the switch (the coverage test's key).
	Validator string
	// On points at the switch; mc is nil in Load, which has no V1Models yet: a V1Models switch returns
	// nil there and is handled by ForceEvalOffV1Models.
	On func(c *Config, mc *V1Models) *bool
	// Refuses is the validator called with the primary closed and the fill unwired.
	Refuses func(c *Config, mc *V1Models) error
}

// evalNeeds is every switch a validator refuses for want of the primary database or the key-miss fill.
var evalNeeds = []evalNeed{
	{"FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS", "ValidateV1ImagesGallerySettingsMiss",
		func(c *Config, _ *V1Models) *bool { return &c.V1ImagesServeGallerySettingsMiss },
		func(c *Config, _ *V1Models) error { return c.ValidateV1ImagesGallerySettingsMiss() }},
	{"FEED_GO_BEARER_KEY_MISS_FILL", "ValidateBearerKeyMissFill",
		func(c *Config, _ *V1Models) *bool { return &c.BearerKeyMissFill },
		func(c *Config, _ *V1Models) error { return c.ValidateBearerKeyMissFill() }},
	{"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS", "ValidateGetAllPersonalLeadHiddenMiss",
		func(c *Config, _ *V1Models) *bool { return &c.GetAllServePersonalLeadHiddenMiss },
		func(c *Config, _ *V1Models) error { return c.ValidateGetAllPersonalLeadHiddenMiss() }},
	{"FEED_GO_INFINITE_SERVE_USERNAME_MISS", "ValidateInfiniteUsernameMiss",
		func(c *Config, _ *V1Models) *bool { return &c.InfiniteServeUsernameMiss },
		func(c *Config, _ *V1Models) error { return c.ValidateInfiniteUsernameMiss(false) }},
	{"FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS", "ValidateV1ImagesUsernameMiss",
		func(c *Config, _ *V1Models) *bool { return &c.V1ImagesServeUsernameMiss },
		func(c *Config, _ *V1Models) error { return c.ValidateV1ImagesUsernameMiss(false) }},
	{"FEED_GO_V1_MODELS_SERVE_USERNAME_MISS", "ValidateUsernameMiss",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.ServeUsernameMiss })
		},
		func(_ *Config, mc *V1Models) error { return mc.ValidateUsernameMiss(false) }},
	{"FEED_GO_V1_MODELS_SERVE_OAUTH_KEY", "ValidateOAuthKey",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.ServeOAuthKey })
		},
		func(_ *Config, mc *V1Models) error { return mc.ValidateOAuthKey(false) }},
	{"FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY", "ValidateImagesOAuthKey",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.ImagesServeOAuthKey })
		},
		func(_ *Config, mc *V1Models) error { return mc.ValidateImagesOAuthKey(false) }},
}

// evalIndependent are the Validate* methods whose refusal does not come from a closed primary or an
// unwired fill, so eval mode leaves their switches alone: each reads other settings, which eval mode
// does not change.
var evalIndependent = []string{
	"Validate",        // V1Models, SiteSearch: fallback URLs, bearer auth
	"ValidateOrigin",  // block-app origin settings
	"ValidateOwnList", // sibling serve switches
	"ValidateMisses",  // FEED_GO_COMPUTE_MISSES, which eval mode leaves as set (replica reads)
}

func v1Switch(mc *V1Models, f func(*V1Models) *bool) *bool {
	if mc == nil {
		return nil
	}
	return f(mc)
}

// forceEvalOff turns off, in eval mode, every evalNeeds switch that is on and whose validator refuses
// it with the primary closed and the fill unwired, and returns their names in table order. Outside
// eval mode it does nothing: the validators refuse as before.
func (c *Config) forceEvalOff(mc *V1Models) []string {
	if !c.Eval.Mode {
		return nil
	}
	var off []string
	for _, n := range evalNeeds {
		on := n.On(c, mc)
		if on == nil || !*on {
			continue
		}
		if n.Refuses(c, mc) != nil {
			*on = false
			off = append(off, n.Env)
		}
	}
	return off
}

// ForceEvalOffV1Models is forceEvalOff once V1Models is loaded (it is loaded apart from Config): call
// it on mc before mc's validators run. Config's switches are already off from Load, so this turns off
// mc's; it returns Config's forced-off names followed by mc's, for one log line (nil outside eval
// mode, or when none were on).
func (c *Config) ForceEvalOffV1Models(mc *V1Models) []string {
	if !c.Eval.Mode {
		return nil
	}
	return append(append([]string(nil), c.EvalForcedOff...), c.forceEvalOff(mc)...)
}

// EvalForcedOffMessage is the one log line text for the names ForceEvalOffV1Models returns.
func EvalForcedOffMessage(names []string) string {
	return fmt.Sprintf("EVAL MODE: forced off, each needs the primary database or the key-miss fill that eval mode never opens: %s",
		strings.Join(names, ", "))
}
