package config

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"slices"
	"strings"
	"testing"
)

// The switches the primary database or the key-miss fill gates. Spelled out here (not read from
// evalNeeds) so the table cannot vouch for itself.
var evalGatedSwitches = []string{
	"FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS",
	"FEED_GO_BEARER_KEY_MISS_FILL",
	"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS",
	"FEED_GO_V1_MODELS_SERVE_USERNAME_MISS",
	"FEED_GO_INFINITE_SERVE_USERNAME_MISS",
	"FEED_GO_V1_MODELS_SERVE_OAUTH_KEY",
	// Same need, the images routes' own switches.
	"FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS",
	"FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY",
	// Same need, site search's own switch.
	"FEED_GO_SEARCH_SERVE_OAUTH_KEY",
	// Same need, model.getAll's own username switch.
	"FEED_GO_GETALL_SERVE_USERNAME_MISS",
}

func evalForceBaseEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	// Bearer auth on, so the bearer fill is refused for the primary alone, not for the missing resolver.
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
}

// An eval-mode config with every gated switch on loads, validates and reads each of them off, with one
// list of what was forced.
func TestEvalModeForcesPrimaryAndFillSwitchesOff(t *testing.T) {
	evalForceBaseEnv(t)
	t.Setenv("FEED_GO_EVAL_MODE", "true")
	for _, k := range evalGatedSwitches {
		t.Setenv(k, "true")
	}
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load in eval mode with every gated switch on: %v, want it to load", err)
	}
	mc := LoadV1Models()
	forced, err := cfg.ForceEvalOffV1Models(&mc)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range evalGatedSwitches {
		if !slices.Contains(forced, k) {
			t.Errorf("%s was not reported forced off: %v", k, forced)
		}
	}
	if len(forced) != len(evalGatedSwitches) {
		t.Errorf("forced = %v, want exactly %v", forced, evalGatedSwitches)
	}
	if cfg.V1ImagesServeGallerySettingsMiss || cfg.BearerKeyMissFill || cfg.GetAllServePersonalLeadHiddenMiss ||
		cfg.InfiniteServeUsernameMiss || cfg.V1ImagesServeUsernameMiss || cfg.GetAllServeUsernameMiss ||
		mc.ServeUsernameMiss || mc.ServeOAuthKey || mc.ImagesServeOAuthKey || mc.SearchServeOAuthKey {
		t.Fatalf("a gated switch is still on: config %+v, v1 models %+v", cfg, mc)
	}
	// run()'s validators, with the arguments run() passes in eval mode, all pass.
	for name, err := range map[string]error{
		"ValidateBearerKeyMissFill":            cfg.ValidateBearerKeyMissFill(),
		"ValidateInfiniteUsernameMiss":         cfg.ValidateInfiniteUsernameMiss(cfg.OpensPrimary()),
		"ValidateGetAllUsernameMiss":           cfg.ValidateGetAllUsernameMiss(cfg.OpensPrimary()),
		"ValidateV1ImagesUsernameMiss":         cfg.ValidateV1ImagesUsernameMiss(cfg.OpensPrimary()),
		"ValidateUsernameMiss":                 mc.ValidateUsernameMiss(cfg.OpensPrimary()),
		"ValidateOAuthKey":                     mc.ValidateOAuthKey(false),
		"ValidateImagesOAuthKey":               mc.ValidateImagesOAuthKey(false),
		"ValidateSearchOAuthKey":               mc.ValidateSearchOAuthKey(false),
		"ValidateGetAllPersonalLeadHiddenMiss": cfg.ValidateGetAllPersonalLeadHiddenMiss(),
		"ValidateV1ImagesGallerySettingsMiss":  cfg.ValidateV1ImagesGallerySettingsMiss(),
	} {
		if err != nil {
			t.Errorf("%s after forcing: %v", name, err)
		}
	}
	// A second call finds nothing more to turn off: only Load's names come back.
	if again, err := cfg.ForceEvalOffV1Models(&mc); err != nil || !slices.Equal(again, cfg.EvalForcedOff) {
		t.Errorf("second call reported %v, want only Load's %v", again, cfg.EvalForcedOff)
	}
}

// The startup refusal itself, through Load alone: an eval-mode config with the Config-level gated
// switches on must load (it is red wherever Load refuses them, whatever else exists).
func TestEvalModeLoadsWithGatedConfigSwitchesOn(t *testing.T) {
	evalForceBaseEnv(t)
	t.Setenv("FEED_GO_EVAL_MODE", "true")
	for _, k := range []string{
		"FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS",
		"FEED_GO_BEARER_KEY_MISS_FILL",
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS",
	} {
		t.Setenv(k, "true")
	}
	if _, err := Load(); err != nil {
		t.Fatalf("Load in eval mode: %v, want it to load", err)
	}
}

// Eval mode with none of them on forces nothing.
func TestEvalModeForcesNothingWhenNothingIsOn(t *testing.T) {
	evalForceBaseEnv(t)
	t.Setenv("FEED_GO_EVAL_MODE", "true")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	mc := LoadV1Models()
	if forced, err := cfg.ForceEvalOffV1Models(&mc); err != nil || len(forced) != 0 {
		t.Fatalf("forced = %v, %v, want none", forced, err)
	}
}

// Outside eval mode nothing changes: with the primary not configured Load refuses the Config switches,
// the validators refuse the rest, and ForceEvalOffV1Models leaves every switch on.
func TestNonEvalModeStillRefusesEachSwitch(t *testing.T) {
	load := map[string]string{
		"FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS":  "needs gallery-settings in FEED_GO_CACHE_WRITEBACK",
		"FEED_GO_BEARER_KEY_MISS_FILL":                   "without the primary database open",
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS": "needs the primary pool",
	}
	for env, want := range load {
		t.Run(env, func(t *testing.T) {
			evalForceBaseEnv(t)
			t.Setenv(env, "true")
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), env) || !strings.Contains(err.Error(), want) {
				t.Fatalf("Load = %v, want a refusal naming %s and %q", err, env, want)
			}
		})
	}
	evalForceBaseEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	cfg.InfiniteServeUsernameMiss, cfg.V1ImagesServeUsernameMiss = true, true
	mc := V1Models{ServeUsernameMiss: true, ServeOAuthKey: true, ImagesServeOAuthKey: true, SearchServeOAuthKey: true}
	if forced, err := cfg.ForceEvalOffV1Models(&mc); err != nil || len(forced) != 0 {
		t.Fatalf("outside eval mode forced %v, %v", forced, err)
	}
	for name, err := range map[string]error{
		"FEED_GO_INFINITE_SERVE_USERNAME_MISS":  cfg.ValidateInfiniteUsernameMiss(false),
		"FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS": cfg.ValidateV1ImagesUsernameMiss(false),
		"FEED_GO_V1_MODELS_SERVE_USERNAME_MISS": mc.ValidateUsernameMiss(false),
		"FEED_GO_V1_MODELS_SERVE_OAUTH_KEY":     mc.ValidateOAuthKey(false),
		"FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY":     mc.ValidateImagesOAuthKey(false),
		"FEED_GO_SEARCH_SERVE_OAUTH_KEY":        mc.ValidateSearchOAuthKey(false),
	} {
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v, want a refusal naming it", name, err)
		}
	}
}

// A bookkeeping guard, not full coverage: every EXPORTED Validate* method declared in this package is an
// evalNeeds entry or named in evalIndependent, and nothing is both. It sees nothing outside that: not
// another package's check, an unexported one, or a refusal not named Validate*. The real coverage is
// TestEvalModeForcesPrimaryAndFillSwitchesOff, which turns every known switch on in eval mode.
func TestEveryValidatorIsEvalClassified(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	var declared []string
	fset := token.NewFileSet()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, e.Name(), nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range f.Decls {
			if fn, ok := d.(*ast.FuncDecl); ok && fn.Recv != nil && strings.HasPrefix(fn.Name.Name, "Validate") {
				declared = append(declared, fn.Name.Name)
			}
		}
	}
	// Positive control: the scan sees validators at all, and the ones this change relies on.
	for _, must := range []string{"ValidateOAuthKey", "ValidateBearerKeyMissFill", "ValidateOwnList"} {
		if !slices.Contains(declared, must) {
			t.Fatalf("scan found %v, missing %s: the scan is broken", declared, must)
		}
	}
	needs := map[string]bool{}
	for _, n := range evalNeeds {
		needs[n.Validator] = true
	}
	for _, name := range declared {
		inNeeds, independent := needs[name], slices.Contains(evalIndependent, name)
		switch {
		case inNeeds && independent:
			t.Errorf("%s is both an evalNeeds entry and evalIndependent", name)
		case !inNeeds && !independent:
			t.Errorf("%s is neither an evalNeeds entry nor evalIndependent (evalforce.go): if it refuses for want of the primary database or the key-miss fill, add it to evalNeeds so eval mode forces its switch off", name)
		}
	}
	for name := range needs {
		if !slices.Contains(declared, name) {
			t.Errorf("evalNeeds names %s, which no method declares", name)
		}
	}
}

// A switch refused for its own reason, not for eval mode's, still refuses startup in eval mode, with
// the validator's own message, and is not logged as forced off.
func TestEvalModeStillRefusesAnUnrelatedMisconfiguration(t *testing.T) {
	evalForceBaseEnv(t)
	t.Setenv("FEED_GO_BEARER_AUTH", "false")
	t.Setenv("FEED_GO_EVAL_MODE", "true")
	t.Setenv("FEED_GO_BEARER_KEY_MISS_FILL", "true")
	_, err := Load()
	if err == nil || err.Error() != "FEED_GO_BEARER_KEY_MISS_FILL is on without FEED_GO_BEARER_AUTH" {
		t.Fatalf("Load = %v, want the refusal %q", err, "FEED_GO_BEARER_KEY_MISS_FILL is on without FEED_GO_BEARER_AUTH")
	}
}

// The V1Models switches: one refused for want of the fill alone is forced off; with its own
// prerequisite also missing, Validate (which runs first in run()) refuses it before eval mode can hide it.
func TestEvalModeV1ModelsSwitchesRefuseTheirOwnPrerequisites(t *testing.T) {
	evalForceBaseEnv(t)
	t.Setenv("FEED_GO_EVAL_MODE", "true")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	mc := V1Models{Serve: true, FallbackURL: "http://node.invalid", ServeOAuthKey: true}
	if err := mc.Validate(true); err == nil || !strings.Contains(err.Error(), "FEED_GO_V1_MODELS_SERVE_CREDENTIAL") {
		t.Fatalf("Validate = %v, want the missing-credential refusal (it must run before the force)", err)
	}
	mc.ServeCredential = true
	if err := mc.Validate(true); err != nil {
		t.Fatal(err)
	}
	forced, err := cfg.ForceEvalOffV1Models(&mc)
	if err != nil || !slices.Equal(forced, []string{"FEED_GO_V1_MODELS_SERVE_OAUTH_KEY"}) || mc.ServeOAuthKey {
		t.Fatalf("forced = %v, %v, ServeOAuthKey=%v; want only the oauth-key switch, off", forced, err, mc.ServeOAuthKey)
	}
}
