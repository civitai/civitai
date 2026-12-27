package config

import (
	"maps"
	"os"
	"strings"
	"testing"
	"time"
)

func TestLoadV1Models(t *testing.T) {
	t.Setenv("NEXTAUTH_URL", "https://site.example.test")
	c := LoadV1Models()
	if c.BaseURL != "https://site.example.test" {
		t.Errorf("BaseURL = %q", c.BaseURL)
	}
}

// FEED_GO_SERVE_V1_MODELS is off unless set to a true value; its fallback URL is read as given.
func TestLoadV1ModelsServeDefaultsOff(t *testing.T) {
	t.Setenv("FEED_GO_V1_FALLBACK_URL", "")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "0": false, "true": true, "1": true, "yes": true} {
		t.Setenv("FEED_GO_SERVE_V1_MODELS", in)
		if got := LoadV1Models().Serve; got != want {
			t.Errorf("FEED_GO_SERVE_V1_MODELS=%q -> %v, want %v", in, got, want)
		}
	}
	// Its own switch: the other serve switches do not turn it on.
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "")
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if LoadV1Models().Serve {
		t.Fatal("the model.getAll / image.getInfinite switches turned the v1 models one on")
	}
	t.Setenv("FEED_GO_V1_FALLBACK_URL", " http://upstream.example.test:3000 ")
	if got := LoadV1Models().FallbackURL; got != "http://upstream.example.test:3000" {
		t.Errorf("FallbackURL = %q", got)
	}
}

// Serving without the /api/v1 upstream is refused at startup; every other combination starts.
func TestV1ModelsValidate(t *testing.T) {
	for _, c := range []struct {
		serve bool
		url   string
		ok    bool
	}{
		{false, "", true},
		{false, "http://u.example", true},
		{true, "http://u.example", true},
		{true, "", false},
	} {
		err := V1Models{Serve: c.serve, FallbackURL: c.url}.Validate(false)
		if (err == nil) != c.ok {
			t.Errorf("serve=%v url=%q: %v, want ok %v", c.serve, c.url, err, c.ok)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_QUERY is off unless set to a true value, and is its own switch; the search
// backend is the Node app's own SEARCH_HOST / SEARCH_API_KEY, bounded by MEILI_CALL_TIMEOUT_MS
// (default 2500 ms, Node's default). On without SEARCH_HOST, startup is refused.
func TestLoadV1ModelsServeQuery(t *testing.T) {
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "true")
	t.Setenv("FEED_GO_V1_BEARER_AUTH", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_SERVE_QUERY", in)
		if got := LoadV1Models().ServeQuery; got != want {
			t.Errorf("FEED_GO_V1_MODELS_SERVE_QUERY=%q -> %v, want %v", in, got, want)
		}
	}
	t.Setenv("SEARCH_HOST", " http://search.example.test:7700 ")
	t.Setenv("SEARCH_API_KEY", "k")
	t.Setenv("SEARCH_API_KEY_NEXT", "k-next")
	t.Setenv("MEILI_CALL_TIMEOUT_MS", "")
	c := LoadV1Models()
	if c.SearchAPIKeyNext != "k-next" {
		t.Errorf("SEARCH_API_KEY_NEXT read as %q", c.SearchAPIKeyNext)
	}
	if c.SearchHost != "http://search.example.test:7700" || c.SearchAPIKey != "k" || c.SearchTimeout != 2500*time.Millisecond {
		t.Errorf("search settings %q %q %v", c.SearchHost, c.SearchAPIKey, c.SearchTimeout)
	}
	for in, want := range map[string]time.Duration{"800": 800 * time.Millisecond, "0": 2500 * time.Millisecond, "x": 2500 * time.Millisecond} {
		t.Setenv("MEILI_CALL_TIMEOUT_MS", in)
		if got := LoadV1Models().SearchTimeout; got != want {
			t.Errorf("MEILI_CALL_TIMEOUT_MS=%q -> %v, want %v", in, got, want)
		}
	}
	// The Node app's circuit settings: unset or not a positive integer is 0 (the client's default).
	t.Setenv("MEILI_CIRCUIT_TRIP_THRESHOLD", "")
	t.Setenv("MEILI_CIRCUIT_WINDOW_SECONDS", "x")
	t.Setenv("MEILI_CIRCUIT_COOLDOWN_SECONDS", "-3")
	if c := LoadV1Models(); c.CircuitTripThreshold != 0 || c.CircuitWindow != 0 || c.CircuitCooldown != 0 {
		t.Errorf("circuit defaults %d %v %v, want zeros", c.CircuitTripThreshold, c.CircuitWindow, c.CircuitCooldown)
	}
	t.Setenv("MEILI_CIRCUIT_TRIP_THRESHOLD", "7")
	t.Setenv("MEILI_CIRCUIT_WINDOW_SECONDS", "45")
	t.Setenv("MEILI_CIRCUIT_COOLDOWN_SECONDS", "12")
	if c := LoadV1Models(); c.CircuitTripThreshold != 7 || c.CircuitWindow != 45*time.Second || c.CircuitCooldown != 12*time.Second {
		t.Errorf("circuit settings %d %v %v, want 7 45s 12s", c.CircuitTripThreshold, c.CircuitWindow, c.CircuitCooldown)
	}
	for _, c := range []struct {
		serve bool
		host  string
		ok    bool
	}{{false, "", true}, {true, "h", true}, {true, "", false}} {
		err := V1Models{ServeQuery: c.serve, SearchHost: c.host}.Validate(false)
		if (err == nil) != c.ok {
			t.Errorf("serveQuery=%v host=%q: %v, want ok %v", c.serve, c.host, err, c.ok)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_DATA_MISS is off unless set to a true value; on without the miss
// computation (FEED_GO_COMPUTE_MISSES) startup is refused.
func TestLoadV1ModelsServeDataMiss(t *testing.T) {
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "true")
	t.Setenv("FEED_GO_COMPUTE_MISSES", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_SERVE_DATA_MISS", in)
		if got := LoadV1Models().ServeDataMiss; got != want {
			t.Errorf("FEED_GO_V1_MODELS_SERVE_DATA_MISS=%q -> %v, want %v", in, got, want)
		}
	}
	for _, c := range []struct{ on, compute, ok bool }{
		{false, false, true}, {false, true, true}, {true, true, true}, {true, false, false},
	} {
		err := V1Models{ServeDataMiss: c.on}.ValidateMisses(c.compute)
		if (err == nil) != c.ok {
			t.Errorf("serveDataMiss=%v computeMisses=%v: %v, want ok %v", c.on, c.compute, err, c.ok)
		}
	}
}

// The v1 models miss switches (_TAGS_MISS, _TAG_NAME_STALE, _SHOWCASE_MISS) are each off unless set
// to a true value, each its own (setting one turns no other on), and each refused without
// FEED_GO_COMPUTE_MISSES.
func TestLoadV1ModelsMissSwitches(t *testing.T) {
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "true")
	names := []string{"FEED_GO_V1_MODELS_SERVE_DATA_MISS", "FEED_GO_V1_MODELS_SERVE_TAGS_MISS",
		"FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE", "FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS", "FEED_GO_V1_MODELS_SERVE_FILES_MISS",
		"FEED_GO_V1_MODELS_SERVE_FILENAME"}
	get := func(c V1Models) []bool {
		return []bool{c.ServeDataMiss, c.ServeTagsMiss, c.ServeTagNameStale, c.ServeShowcaseMiss, c.ServeFilesMiss, c.ServeFilename}
	}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			for j, got := range get(c) {
				if w := want && i == j; got != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got, w)
				}
			}
			// The file name reads nothing, so it needs no miss computation.
			refused := want && name != "FEED_GO_V1_MODELS_SERVE_FILENAME"
			if err := c.ValidateMisses(false); (err == nil) != !refused {
				t.Errorf("%s=%q without FEED_GO_COMPUTE_MISSES: %v, want refused %v", name, in, err, refused)
			}
			if err := c.ValidateMisses(true); err != nil {
				t.Errorf("%s=%q with FEED_GO_COMPUTE_MISSES: %v", name, in, err)
			}
		}
	}
}

// FEED_GO_V1_MODELS_ANSWER_NOT_FOUND is off unless set to a true value, and is its own switch: the
// serve switch does not turn it on.
func TestLoadV1ModelsAnswerNotFound(t *testing.T) {
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_ANSWER_NOT_FOUND", in)
		if got := LoadV1Models().AnswerNotFound; got != want {
			t.Errorf("FEED_GO_V1_MODELS_ANSWER_NOT_FOUND=%q -> %v, want %v", in, got, want)
		}
	}
}

// FEED_GO_SERVE_V1_IMAGES is off unless set to a true value, and is its own switch: the models one
// does not turn it on, nor it the models one.
func TestLoadV1ImagesServeDefaultsOff(t *testing.T) {
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "0": false, "true": true, "1": true, "yes": true} {
		t.Setenv("FEED_GO_SERVE_V1_IMAGES", in)
		if got := LoadV1Models().ServeImages; got != want {
			t.Errorf("FEED_GO_SERVE_V1_IMAGES=%q -> %v, want %v", in, got, want)
		}
	}
	t.Setenv("FEED_GO_SERVE_V1_IMAGES", "")
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "true")
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if c := LoadV1Models(); c.ServeImages || !c.Serve {
		t.Fatalf("FEED_GO_SERVE_V1_MODELS=true alone: ServeImages=%v Serve=%v, want false, true", c.ServeImages, c.Serve)
	}
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "")
	t.Setenv("FEED_GO_SERVE_V1_IMAGES", "true")
	if c := LoadV1Models(); !c.ServeImages || c.Serve {
		t.Fatalf("FEED_GO_SERVE_V1_IMAGES=true alone: ServeImages=%v Serve=%v, want true, false", c.ServeImages, c.Serve)
	}
}

// Serving the images route without ITS upstream is refused at startup, the /api/v1 one notwithstanding
// (never used for it); its own alone starts. The models switch still needs the /api/v1 one.
func TestV1ImagesValidate(t *testing.T) {
	err := V1Models{ServeImages: true, FallbackURL: "http://u.example"}.Validate(false)
	if err == nil || !strings.Contains(err.Error(), "FEED_GO_V1_IMAGES_FALLBACK_URL") {
		t.Errorf("serve images with only the /api/v1 upstream: %v, want an error naming FEED_GO_V1_IMAGES_FALLBACK_URL", err)
	}
	for _, c := range []struct {
		serve, serveModels bool
		url, imagesURL     string
		ok                 bool
	}{
		{false, false, "", "", true},
		{true, false, "http://u.example", "", false},
		{true, false, "", "http://heavy.example", true},
		{true, false, "http://u.example", "http://heavy.example", true},
		{true, false, "", "", false},
		{true, true, "", "http://heavy.example", false},
	} {
		err := V1Models{ServeImages: c.serve, Serve: c.serveModels, FallbackURL: c.url, ImagesFallbackURL: c.imagesURL}.Validate(false)
		if (err == nil) != c.ok {
			t.Errorf("serve images=%v models=%v url=%q images url=%q: %v, want ok %v", c.serve, c.serveModels, c.url, c.imagesURL, err, c.ok)
		}
	}
	t.Setenv("FEED_GO_V1_IMAGES_FALLBACK_URL", " http://heavy.example.test:3000 ")
	if got := LoadV1Models().ImagesFallbackURL; got != "http://heavy.example.test:3000" {
		t.Errorf("ImagesFallbackURL = %q", got)
	}
	t.Setenv("FEED_GO_V1_IMAGES_FALLBACK_URL", "")
	if got := LoadV1Models().ImagesFallbackURL; got != "" {
		t.Errorf("ImagesFallbackURL unset = %q, want empty", got)
	}
}

// FEED_GO_V1_BEARER_AUTH defaults off, reads as the other switches do, and is refused at startup
// without FEED_GO_BEARER_AUTH (the key resolver it uses); with it, it starts.
func TestV1ModelsBearerAuthSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_BEARER_AUTH", "")
	if LoadV1Models().BearerAuth {
		t.Fatal("FEED_GO_V1_BEARER_AUTH unset reads as on")
	}
	t.Setenv("FEED_GO_V1_BEARER_AUTH", "true")
	if !LoadV1Models().BearerAuth {
		t.Fatal("FEED_GO_V1_BEARER_AUTH=true reads as off")
	}
	for _, c := range []struct {
		v1, keys, ok bool
	}{
		{false, false, true},
		{false, true, true},
		{true, true, true},
		{true, false, false},
	} {
		err := V1Models{BearerAuth: c.v1}.Validate(c.keys)
		if (err == nil) != c.ok {
			t.Errorf("v1=%v keys=%v: %v, want ok %v", c.v1, c.keys, err, c.ok)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_CREDENTIAL defaults off, reads as the other switches do, and is refused at
// startup without FEED_GO_BEARER_AUTH (the key resolver) or without FEED_GO_SERVE_V1_MODELS (the public
// route computes nothing), each with its own message; with both, it starts.
func TestV1ModelsServeCredentialSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", "")
	if LoadV1Models().ServeCredential {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_CREDENTIAL unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", "true")
	if !LoadV1Models().ServeCredential {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_CREDENTIAL=true reads as off")
	}
	for _, c := range []struct {
		on, serve, keys bool
		refusal         string // "" = starts
	}{
		{false, false, false, ""},
		{false, true, false, ""},
		{true, true, true, ""},
		{true, true, false, "without FEED_GO_BEARER_AUTH"},
		{true, false, true, "without FEED_GO_SERVE_V1_MODELS"},
	} {
		v := V1Models{ServeCredential: c.on, Serve: c.serve}
		if c.serve {
			v.FallbackURL = "http://node.invalid"
		}
		err := v.Validate(c.keys)
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("on=%v serve=%v keys=%v: %v, want it to start", c.on, c.serve, c.keys, err)
		case c.refusal != "" && (err == nil || !strings.Contains(err.Error(), "FEED_GO_V1_MODELS_SERVE_CREDENTIAL is on "+c.refusal)):
			t.Errorf("on=%v serve=%v keys=%v: %v, want the refusal %q", c.on, c.serve, c.keys, err, c.refusal)
		}
	}
}

// FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL and FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD default off, read
// apart from each other and from the list's FEED_GO_V1_MODELS_SERVE_CREDENTIAL, and are refused at
// startup without the route's switch (and the credential one without FEED_GO_BEARER_AUTH).
func TestV1ModelVersionsSwitches(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL", "")
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", "")
	if c := LoadV1Models(); c.ModelVersionsServeCredential || c.ModelVersionsAnswerMethod {
		t.Fatal("unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL", "true")
	if c := LoadV1Models(); !c.ModelVersionsServeCredential || c.ModelVersionsAnswerMethod || c.ServeCredential {
		t.Fatalf("credential=true reads %+v", c)
	}
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL", "")
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD", "true")
	if c := LoadV1Models(); c.ModelVersionsServeCredential || !c.ModelVersionsAnswerMethod {
		t.Fatalf("method=true reads %+v", c)
	}
	for _, c := range []struct {
		cred, method, serve, keys bool
		refusal                   string // "" = starts
	}{
		{false, false, false, false, ""},
		{true, false, true, true, ""},
		{false, true, true, false, ""},
		{true, false, true, false, "FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL is on without FEED_GO_BEARER_AUTH"},
		{true, false, false, true, "FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL is on without FEED_GO_SERVE_V1_MODEL_VERSIONS"},
		{false, true, false, false, "FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD is on without FEED_GO_SERVE_V1_MODEL_VERSIONS"},
	} {
		err := V1Models{ModelVersionsServeCredential: c.cred, ModelVersionsAnswerMethod: c.method, ServeModelVersions: c.serve}.Validate(c.keys)
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%+v: %v, want it to start", c, err)
		case c.refusal != "" && (err == nil || !strings.Contains(err.Error(), c.refusal)):
			t.Errorf("%+v: %v, want the refusal %q", c, err, c.refusal)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_SESSION_ANON defaults off, reads as the other switches do and apart from
// FEED_GO_V1_MODELS_SERVE_CREDENTIAL, and is refused at startup without FEED_GO_SERVE_V1_MODELS (the
// public route computes nothing) with its own message; it needs no key resolver.
func TestV1ListAnonSessionsSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SESSION_ANON", "")
	if LoadV1Models().ServeSessionAnon {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_SESSION_ANON unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SESSION_ANON", "true")
	if c := LoadV1Models(); !c.ServeSessionAnon || c.ServeCredential {
		t.Fatalf("FEED_GO_V1_MODELS_SERVE_SESSION_ANON=true reads session-anon=%v credential=%v, want true, false", c.ServeSessionAnon, c.ServeCredential)
	}
	for _, c := range []struct {
		on, serve, keys bool
		refusal         string // "" = starts
	}{
		{false, false, false, ""},
		{true, true, false, ""},
		{true, true, true, ""},
		{true, false, true, "without FEED_GO_SERVE_V1_MODELS"},
	} {
		v := V1Models{ServeSessionAnon: c.on, Serve: c.serve}
		if c.serve {
			v.FallbackURL = "http://node.invalid"
		}
		err := v.Validate(c.keys)
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("on=%v serve=%v keys=%v: %v, want it to start", c.on, c.serve, c.keys, err)
		case c.refusal != "" && (err == nil || !strings.Contains(err.Error(), "FEED_GO_V1_MODELS_SERVE_SESSION_ANON is on "+c.refusal)):
			t.Errorf("on=%v serve=%v keys=%v: %v, want the refusal %q", c.on, c.serve, c.keys, err, c.refusal)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_SIGNED_IN defaults off, reads as the other switches do and apart from its
// prerequisites, and is refused at startup without FEED_GO_SERVE_V1_MODELS, or with neither
// FEED_GO_V1_MODELS_SERVE_SESSION_ANON nor FEED_GO_V1_MODELS_SERVE_CREDENTIAL (it would answer nobody),
// each with its own message. Red on origin/main by construction: the field does not exist there.
func TestV1ListSignedInSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SESSION_ANON", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SIGNED_IN", "")
	if LoadV1Models().ServeSignedIn {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_SIGNED_IN unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SIGNED_IN", "true")
	if c := LoadV1Models(); !c.ServeSignedIn || c.ServeSessionAnon || c.ServeCredential {
		t.Fatalf("FEED_GO_V1_MODELS_SERVE_SIGNED_IN=true reads signed-in=%v session-anon=%v credential=%v, want true, false, false", c.ServeSignedIn, c.ServeSessionAnon, c.ServeCredential)
	}
	const noServe = "FEED_GO_V1_MODELS_SERVE_SIGNED_IN is on without FEED_GO_SERVE_V1_MODELS"
	const noRead = "FEED_GO_V1_MODELS_SERVE_SIGNED_IN is on without FEED_GO_V1_MODELS_SERVE_SESSION_ANON or FEED_GO_V1_MODELS_SERVE_CREDENTIAL"
	for _, c := range []struct {
		on, serve, session, credential bool
		refusal                        string // "" = starts
	}{
		{false, false, false, false, ""},
		{true, true, true, false, ""},
		{true, true, false, true, ""},
		{true, true, true, true, ""},
		// Its prerequisites off too (each of those is refused without FEED_GO_SERVE_V1_MODELS first).
		{true, false, false, false, noServe},
		{true, true, false, false, noRead},
	} {
		v := V1Models{ServeSignedIn: c.on, Serve: c.serve, ServeSessionAnon: c.session, ServeCredential: c.credential}
		if c.serve {
			v.FallbackURL = "http://node.invalid"
		}
		// FEED_GO_BEARER_AUTH on: the credential switch's own prerequisite never decides a row here.
		err := v.Validate(true)
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%+v: %v, want it to start", c, err)
		case c.refusal != "" && (err == nil || !strings.HasPrefix(err.Error(), c.refusal)):
			t.Errorf("%+v: %v, want the refusal %q", c, err, c.refusal)
		}
	}
}

// The list filter switches (_ALLOW_COMMERCIAL_USE, _PAID_ACCESS, _SUPPORTS_GENERATION) and the two miss
// switches (_GALLERY_SETTINGS_MISS, _MEMBERSHIP_MISS) are each off unless set to a true value, each its
// own; the miss switches alone are refused without FEED_GO_COMPUTE_MISSES (the filters read no cache).
func TestLoadV1ModelsBurnDownSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_SERVE_ALLOW_COMMERCIAL_USE", "FEED_GO_V1_MODELS_SERVE_PAID_ACCESS",
		"FEED_GO_V1_MODELS_SERVE_SUPPORTS_GENERATION", "FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS",
		"FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS"}
	get := func(c V1Models) []bool {
		return []bool{c.ServeAllowCommercialUse, c.ServePaidAccess, c.ServeSupportsGeneration, c.ServeGallerySettingsMiss, c.ServeMembershipMiss}
	}
	needsCompute := map[string]bool{"FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS": true, "FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS": true}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			for j, got := range get(c) {
				if w := want && i == j; got != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got, w)
				}
			}
			refused := want && needsCompute[name]
			if err := c.ValidateMisses(false); (err == nil) != !refused {
				t.Errorf("%s=%q without FEED_GO_COMPUTE_MISSES: %v, want refused %v", name, in, err, refused)
			}
			if err := c.ValidateMisses(true); err != nil {
				t.Errorf("%s=%q with FEED_GO_COMPUTE_MISSES: %v", name, in, err)
			}
		}
	}
}

// The list's input answers and ports (_ANSWER_INPUT_ENUM, _ANSWER_SORT, _ANSWER_SORT_RECENTLY_ADDED,
// _ANSWER_INPUT_BOOL, _ANSWER_IDS, _ANSWER_QUERY, _SERVE_QUERY_CURSOR, _SERVE_USERNAME_MISS) are each
// off unless set to a true value, each its own; the username miss alone is refused without the
// primary open. Red before the change: none of them was read.
func TestLoadV1ModelsInputSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM", "FEED_GO_V1_MODELS_ANSWER_SORT",
		"FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED", "FEED_GO_V1_MODELS_ANSWER_INPUT_BOOL",
		"FEED_GO_V1_MODELS_ANSWER_IDS", "FEED_GO_V1_MODELS_ANSWER_QUERY", "FEED_GO_V1_MODELS_SERVE_QUERY_CURSOR",
		"FEED_GO_V1_MODELS_SERVE_USERNAME_MISS"}
	get := func(c V1Models) []bool {
		return []bool{c.AnswerInputEnum, c.AnswerSort, c.AnswerSortRecentlyAdded, c.AnswerInputBool, c.AnswerIDs,
			c.AnswerQuery, c.ServeQueryCursor, c.ServeUsernameMiss}
	}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			for j, got := range get(c) {
				if w := want && i == j; got != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got, w)
				}
			}
			refused := want && name == "FEED_GO_V1_MODELS_SERVE_USERNAME_MISS"
			if err := c.ValidateUsernameMiss(false); (err == nil) != !refused {
				t.Errorf("%s=%q without the primary: %v, want refused %v", name, in, err, refused)
			}
			if err := c.ValidateUsernameMiss(true); err != nil {
				t.Errorf("%s=%q with the primary: %v", name, in, err)
			}
		}
	}
}

// FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK is off unless set to a true value.
func TestLoadV1ModelsPrototypeKeysFallBack(t *testing.T) {
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK", in)
		if got := LoadV1Models().PrototypeKeysFallBack; got != want {
			t.Errorf("FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK=%q -> %v, want %v", in, got, want)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_ORIGIN is off unless set to a true value, and is its own switch; on, it needs
// each of the app's BLOCK_ALLOWED_ORIGINS, APPS_DOMAIN and APP_ASSISTANT_PREVIEW_DOMAIN set (to "" at
// least), and APPS_DOMAIN unset reads as the app's default.
func TestLoadV1ModelsServeOrigin(t *testing.T) {
	t.Setenv("FEED_GO_SERVE_V1_MODELS", "true")
	t.Setenv("FEED_GO_V1_MODELS_ANSWER_NOT_FOUND", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "0": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_SERVE_ORIGIN", in)
		if got := LoadV1Models().ServeOrigin; got != want {
			t.Errorf("FEED_GO_V1_MODELS_SERVE_ORIGIN=%q -> %v, want %v", in, got, want)
		}
	}
	vars := []string{"BLOCK_ALLOWED_ORIGINS", "APPS_DOMAIN", "APP_ASSISTANT_PREVIEW_DOMAIN"}
	set := func(v map[string]string) {
		for _, name := range vars {
			t.Setenv(name, "")
			if val, ok := v[name]; ok {
				t.Setenv(name, val)
			} else {
				os.Unsetenv(name) //nolint:errcheck // t.Setenv above restores it
			}
		}
	}
	// Off: nothing required.
	t.Setenv("FEED_GO_V1_MODELS_SERVE_ORIGIN", "")
	set(nil)
	if c := LoadV1Models(); c.ValidateOrigin() != nil || c.AppsDomain != "civit.ai" {
		t.Fatalf("off, nothing set: %v, AppsDomain=%q", c.ValidateOrigin(), c.AppsDomain)
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_ORIGIN", "true")
	all := map[string]string{"BLOCK_ALLOWED_ORIGINS": "https://a.example.test", "APPS_DOMAIN": "apps.example.test", "APP_ASSISTANT_PREVIEW_DOMAIN": ""}
	for _, missing := range vars {
		v := maps.Clone(all)
		delete(v, missing)
		set(v)
		err := LoadV1Models().ValidateOrigin()
		if err == nil || !strings.Contains(err.Error(), missing) {
			t.Errorf("on without %s: %v, want refused naming it", missing, err)
		}
	}
	set(all)
	c := LoadV1Models()
	if err := c.ValidateOrigin(); err != nil {
		t.Fatalf("on with all three set: %v", err)
	}
	if c.BlockAllowedOrigins != "https://a.example.test" || c.AppsDomain != "apps.example.test" || c.PreviewDomain != "" {
		t.Fatalf("read %q %q %q", c.BlockAllowedOrigins, c.AppsDomain, c.PreviewDomain)
	}
}

// FEED_GO_SERVE_V1_MODEL_VERSIONS is off unless set to a true value.
func TestLoadV1ModelsServeModelVersions(t *testing.T) {
	for in, want := range map[string]bool{"": false, "false": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_V1_MODEL_VERSIONS", in)
		if got := LoadV1Models().ServeModelVersions; got != want {
			t.Errorf("FEED_GO_SERVE_V1_MODEL_VERSIONS=%q -> %v, want %v", in, got, want)
		}
	}
}

// FEED_GO_SERVE_PARITY_ENDPOINT_RATES: `<endpoint>=<rate>` pairs; anything else refuses startup.
func TestParseParityRates(t *testing.T) {
	got, err := ParseParityRates(" v1-models=0.003, ,v1-model-versions=1,infinite=0 ")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{"v1-models": 0.003, "v1-model-versions": 1, "infinite": 0}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
	if got, err := ParseParityRates(""); err != nil || got != nil {
		t.Errorf("empty: %v, %v", got, err)
	}
	for _, bad := range []string{"v1-models", "v1-models=", "=0.1", "v1-models=1.5", "v1-models=-0.1", "v1-models=x", "a=0.1,a=0.2"} {
		if _, err := ParseParityRates(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS defaults off and is refused at startup without a key to sign the
// replays (Config.ParityReplaySecret; blank counts as unset).
func TestV1ModelVersionsParityKeysSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS", "")
	if LoadV1Models().ModelVersionsParityKeys {
		t.Fatal("unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS", "true")
	if !LoadV1Models().ModelVersionsParityKeys {
		t.Fatal("true reads as off")
	}
	for _, c := range []struct {
		on      bool
		token   string
		refused bool
	}{
		{false, "", false}, {true, "t", false}, {true, "", true}, {true, "   ", true},
	} {
		err := V1Models{ModelVersionsParityKeys: c.on}.ValidateModelVersionsParityKeys(c.token)
		if (err != nil) != c.refused || (err != nil && !strings.Contains(err.Error(), "FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS is on without AUTH_INTERNAL_TOKEN")) {
			t.Errorf("on=%v token=%q: %v, want refused=%v", c.on, c.token, err, c.refused)
		}
	}
}

// The signed key replays' key is read whatever FEED_GO_APIKEY_SESSION_HUB_FETCH says, so turning the hub
// fetch off never stops a pod with FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS on from starting.
// FEED_GO_PARITY_REPLAY_SECRET wins over AUTH_INTERNAL_TOKEN; blank is unset.
func TestParityReplaySecretIndependentOfHubFetch(t *testing.T) {
	for _, c := range []struct {
		name, dedicated, internal, want, source string
	}{
		{"the shared service credential", "", "internal-tok", "internal-tok", "AUTH_INTERNAL_TOKEN"},
		{"the dedicated secret wins", "dedicated-tok", "internal-tok", "dedicated-tok", "FEED_GO_PARITY_REPLAY_SECRET"},
		{"a blank dedicated secret is unset", "  ", "internal-tok", "internal-tok", "AUTH_INTERNAL_TOKEN"},
		{"neither", "", "", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
				t.Setenv(k, "x://"+k)
			}
			t.Setenv("FEED_GO_APIKEY_SESSION_HUB_FETCH", "false")
			t.Setenv("FEED_GO_PARITY_REPLAY_SECRET", c.dedicated)
			t.Setenv("AUTH_INTERNAL_TOKEN", c.internal)
			cfg, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if cfg.ParityReplaySecret != c.want || cfg.ParityReplaySecretSource != c.source {
				t.Fatalf("secret %q from %q, want %q from %q", cfg.ParityReplaySecret, cfg.ParityReplaySecretSource, c.want, c.source)
			}
			// The hub-fetch token stays as it was: unread with its switch off.
			if cfg.AuthInternalToken != "" {
				t.Fatalf("AuthInternalToken %q read with the hub fetch off", cfg.AuthInternalToken)
			}
			// And the switch starts with the key read here.
			err = V1Models{ModelVersionsParityKeys: true}.ValidateModelVersionsParityKeys(cfg.ParityReplaySecret)
			if (err == nil) != (c.want != "") {
				t.Fatalf("validate: %v, want refused=%v", err, c.want == "")
			}
		})
	}
}

// The list's hand-back answers past the Node deletion (civitai#11218): FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY,
// _ANSWER_SEARCH_BUSY and _SERVE_FAVORITES_MISSING are each off unless set to a true value, each its own.
func TestLoadV1ModelsHandBackAnswers(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY", "FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY",
		"FEED_GO_V1_MODELS_SERVE_FAVORITES_MISSING"}
	get := func(c V1Models) []bool {
		return []bool{c.AnswerMalformedKey, c.AnswerSearchBusy, c.ServeFavoritesMissing}
	}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			for j, got := range get(LoadV1Models()) {
				if w := want && i == j; got != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got, w)
				}
			}
		}
	}
}
