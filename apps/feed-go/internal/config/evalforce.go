package config

import (
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// Eval mode never opens the primary database and never wires the principal-cache miss fill (run()). A
// switch that needs either would refuse startup, so an eval deployment copying a serving config had to
// strip each such switch by hand and fell behind whenever one was added. Instead eval mode turns them
// off, and logs which.
//
// What decides is the switch's own validator, never a separate rule: a switch is forced off only when
// its validator refuses it with the primary closed and the fill unwired AND accepts it when both are
// available, so eval mode is the cause. A switch its validator still refuses with both available is
// misconfigured on its own terms: that error is returned and startup refuses, eval mode or not.
//
// Coverage. TestEveryValidatorIsEvalClassified fails when an exported Validate* method declared in this
// package is neither an evalNeeds entry nor named in evalIndependent. It sees nothing else (a check
// outside this package, an unexported check, a refusal that is not named Validate*). The behavioural
// test TestEvalModeForcesPrimaryAndFillSwitchesOff, which turns every known switch on in eval mode and
// runs the startup validators, is the real coverage: a new switch of this kind needs a line there too.

// evalNeed is one switch that needs the primary database or the key-miss fill.
type evalNeed struct {
	// Env is the switch's environment name, for the log line.
	Env string
	// Validator is the Validate* method that refuses the switch (the coverage test's key).
	Validator string
	// On points at the switch; mc is nil in Load, which has no V1Models yet: a V1Models switch returns
	// nil there and is handled by ForceEvalOffV1Models.
	On func(c *Config, mc *V1Models) *bool
	// Refuses is the validator's verdict on the switch. With available false the primary is closed and
	// the fill unwired (eval mode); with it true both are there (the question: is anything else wrong).
	Refuses func(c *Config, mc *V1Models, available bool) error
}

// withPrimary is c as if the primary database were open: the miss computation on and every
// primary-reading cache written back.
func withPrimary(c *Config) *Config {
	cc := *c
	cc.ComputeMisses = true
	cc.CacheWriteBack = hydrate.WriteSet{}
	for _, name := range hydrate.PrimaryCaches {
		cc.CacheWriteBack[name] = true
	}
	return &cc
}

// viewOf is c as the validator should see it: eval's own when available is false, else with the
// primary open.
func viewOf(c *Config, available bool) *Config {
	if available {
		return withPrimary(c)
	}
	return c
}

// evalNeeds is every switch a validator refuses for want of the primary database or the key-miss fill.
var evalNeeds = []evalNeed{
	{"FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS", "ValidateV1ImagesGallerySettingsMiss",
		func(c *Config, _ *V1Models) *bool { return &c.V1ImagesServeGallerySettingsMiss },
		func(c *Config, _ *V1Models, a bool) error { return viewOf(c, a).ValidateV1ImagesGallerySettingsMiss() }},
	{"FEED_GO_BEARER_KEY_MISS_FILL", "ValidateBearerKeyMissFill",
		func(c *Config, _ *V1Models) *bool { return &c.BearerKeyMissFill },
		func(c *Config, _ *V1Models, a bool) error { return viewOf(c, a).ValidateBearerKeyMissFill() }},
	{"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS", "ValidateGetAllPersonalLeadHiddenMiss",
		func(c *Config, _ *V1Models) *bool { return &c.GetAllServePersonalLeadHiddenMiss },
		func(c *Config, _ *V1Models, a bool) error { return viewOf(c, a).ValidateGetAllPersonalLeadHiddenMiss() }},
	{"FEED_GO_INFINITE_SERVE_USERNAME_MISS", "ValidateInfiniteUsernameMiss",
		func(c *Config, _ *V1Models) *bool { return &c.InfiniteServeUsernameMiss },
		func(c *Config, _ *V1Models, a bool) error { return c.ValidateInfiniteUsernameMiss(a) }},
	{"FEED_GO_GETALL_SERVE_USERNAME_MISS", "ValidateGetAllUsernameMiss",
		func(c *Config, _ *V1Models) *bool { return &c.GetAllServeUsernameMiss },
		func(c *Config, _ *V1Models, a bool) error { return c.ValidateGetAllUsernameMiss(a) }},
	{"FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS", "ValidateV1ImagesUsernameMiss",
		func(c *Config, _ *V1Models) *bool { return &c.V1ImagesServeUsernameMiss },
		func(c *Config, _ *V1Models, a bool) error { return c.ValidateV1ImagesUsernameMiss(a) }},
	{"FEED_GO_V1_MODELS_SERVE_USERNAME_MISS", "ValidateUsernameMiss",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.ServeUsernameMiss })
		},
		func(_ *Config, mc *V1Models, a bool) error { return mc.ValidateUsernameMiss(a) }},
	{"FEED_GO_V1_MODELS_SERVE_OAUTH_KEY", "ValidateOAuthKey",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.ServeOAuthKey })
		},
		func(_ *Config, mc *V1Models, a bool) error { return mc.ValidateOAuthKey(a) }},
	{"FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY", "ValidateImagesOAuthKey",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.ImagesServeOAuthKey })
		},
		func(_ *Config, mc *V1Models, a bool) error { return mc.ValidateImagesOAuthKey(a) }},
	{"FEED_GO_SEARCH_SERVE_OAUTH_KEY", "ValidateSearchOAuthKey",
		func(_ *Config, mc *V1Models) *bool {
			return v1Switch(mc, func(m *V1Models) *bool { return &m.SearchServeOAuthKey })
		},
		func(_ *Config, mc *V1Models, a bool) error { return mc.ValidateSearchOAuthKey(a) }},
}

// evalIndependent are the exported Validate* methods whose refusal does not come from a closed primary
// or an unwired fill, so eval mode leaves their switches alone: each reads other settings, which eval
// mode does not change.
var evalIndependent = []string{
	"Validate",                        // V1Models, SiteSearch: fallback URLs, bearer auth
	"ValidateOrigin",                  // block-app origin settings
	"ValidateModelVersionsParityKeys", // Config.ParityReplaySecret, which eval mode does not change
	"ValidateOwnList",                 // sibling serve switches
	"ValidateMisses",                  // FEED_GO_COMPUTE_MISSES, which eval mode leaves as set (replica reads)
	"ValidateV1ImagesInput",           // images input switch pairs (tags, date cursor, other methods)
	"ValidateUnknownKey",              // SiteSearch: bearer auth and the route's credential switch (the miss fill only makes it act)
	"ValidateGetAllUnknownKey",        // model.getAll: bearer auth (the miss fill only makes it act)
}

func v1Switch(mc *V1Models, f func(*V1Models) *bool) *bool {
	if mc == nil {
		return nil
	}
	return f(mc)
}

// forceEvalOff turns off, in eval mode, every evalNeeds switch that is on, whose validator refuses it
// with the primary closed and the fill unwired, and accepts it with both available; it returns their
// names in table order. A switch the validator refuses even with both available returns that error
// (startup refuses, as outside eval mode). Outside eval mode it does nothing.
func (c *Config) forceEvalOff(mc *V1Models) ([]string, error) {
	if !c.Eval.Mode {
		return nil, nil
	}
	var off []string
	for _, n := range evalNeeds {
		on := n.On(c, mc)
		if on == nil || !*on {
			continue
		}
		if n.Refuses(c, mc, false) == nil {
			continue
		}
		if err := n.Refuses(c, mc, true); err != nil {
			return nil, err
		}
		*on = false
		off = append(off, n.Env)
	}
	return off, nil
}

// ForceEvalOffV1Models is forceEvalOff once V1Models is loaded (it is loaded apart from Config): call
// it on mc after mc.Validate, so a switch missing its own prerequisite still refuses. Config's
// switches are already off from Load, so this turns off mc's; it returns Config's forced-off names
// followed by mc's, for one log line (nil outside eval mode, or when none were on).
func (c *Config) ForceEvalOffV1Models(mc *V1Models) ([]string, error) {
	if !c.Eval.Mode {
		return nil, nil
	}
	off, err := c.forceEvalOff(mc)
	if err != nil {
		return nil, err
	}
	return append(append([]string(nil), c.EvalForcedOff...), off...), nil
}

// EvalForcedOffMessage is the one log line text for the names ForceEvalOffV1Models returns.
func EvalForcedOffMessage(names []string) string {
	return "EVAL MODE: forced off, each needs the primary database or the key-miss fill that eval mode never opens: " +
		strings.Join(names, ", ")
}
