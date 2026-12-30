package config

import (
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

func TestParseRegionRulesEndOfDay(t *testing.T) {
	rules, err := ParseRegionRules("gb:2026-03-15, US:TX:2026-04-02")
	if err != nil {
		t.Fatal(err)
	}
	want := []browsing.RegionRule{
		{Region: "GB", Effective: time.Date(2026, 3, 15, 23, 59, 59, int(999*time.Millisecond), time.UTC)},
		{Region: "US:TX", Effective: time.Date(2026, 4, 2, 23, 59, 59, int(999*time.Millisecond), time.UTC)},
	}
	if !reflect.DeepEqual(rules, want) {
		t.Fatalf("rules = %+v, want %+v", rules, want)
	}
	// Mid-day on the effective date is NOT yet restricted (Node: `${date}T23:59:59.999Z`).
	midday := time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC)
	if browsing.IsRegionRestricted(rules, "GB", "", midday) {
		t.Fatal("restricted before the end of the effective day")
	}
	if !browsing.IsRegionRestricted(rules, "GB", "", time.Date(2026, 3, 16, 0, 0, 0, 0, time.UTC)) {
		t.Fatal("not restricted after the effective day")
	}
	if _, err := ParseRegionRules("GB"); err == nil {
		t.Fatal("an entry without a date must fail")
	}
}

// REGION_BLOCK_CONFIG: the variable wins when set (the app's `process.env.REGION_BLOCK_CONFIG ? … :
// DEFAULT_REGION_BLOCK_CONFIG`); unset or empty is the app's default list from apipolicy.json.
func TestRegionBlockRules(t *testing.T) {
	set, err := RegionBlockRules("FR:2026-08-01")
	if err != nil {
		t.Fatal(err)
	}
	want := []browsing.RegionRule{{Region: "FR", Effective: time.Date(2026, 8, 1, 23, 59, 59, int(999*time.Millisecond), time.UTC)}}
	if !reflect.DeepEqual(set, want) {
		t.Fatalf("set: rules = %+v, want %+v", set, want)
	}
	def, err := RegionBlockRules("")
	if err != nil {
		t.Fatal(err)
	}
	gb := browsing.RegionRule{Region: "GB", Effective: time.Date(2025, 7, 24, 23, 59, 59, int(999*time.Millisecond), time.UTC)}
	found := false
	for _, r := range def {
		found = found || r == gb
	}
	if !found {
		t.Fatalf("default: rules = %+v, want GB:2025-07-24 in them", def)
	}
	if _, err := RegionBlockRules("GB"); err == nil {
		t.Fatal("an entry without a date must fail, as the app throws")
	}
	// Load reads it.
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("REGION_BLOCK_CONFIG", "FR:2026-08-01")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c.RegionBlockRules, want) {
		t.Fatalf("Load: RegionBlockRules = %+v, want %+v", c.RegionBlockRules, want)
	}
}

func TestHostFromURL(t *testing.T) {
	cases := map[string]string{
		"https://Civitai.Example":         "civitai.example",
		"https://a.example:8443/path?q=1": "a.example:8443",
		"https://a.example:443":           "a.example",
		"http://b.example:80":             "b.example",
		"http://b.example:8080":           "b.example:8080",
		"":                                "",
		"not a url":                       "",
		"a.example":                       "",
		"//no-scheme.example":             "",
	}
	for in, want := range cases {
		if got := HostFromURL(in); got != want {
			t.Errorf("HostFromURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAllowedOriginHosts(t *testing.T) {
	hosts := browsing.HostColors{"green": {"Green.Example", "alias.green.example"}, "blue": {"blue.example"}, "red": nil}
	got := AllowedOriginHosts(hosts, []string{"https://studio.example", "junk"}, "https://auth-callback.example")
	want := map[string]bool{
		"green.example": true, "alias.green.example": true, "blue.example": true,
		"studio.example": true, "auth-callback.example": true,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// FEED_GO_PREVIEW_ORIGIN_SUFFIXES: a dot and two or more labels, lowercased; anything else, a public
// suffix included, is refused.
func TestParsePreviewOriginSuffixes(t *testing.T) {
	for in, want := range map[string][]string{
		"":                                    nil,
		" , ":                                 nil,
		".civitaic.com":                       {".civitaic.com"},
		" .CivitaiC.com , .preview.site.test": {".civitaic.com", ".preview.site.test"},
	} {
		got, err := ParsePreviewOriginSuffixes(in)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("ParsePreviewOriginSuffixes(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{
		"civitaic.com",          // no leading dot
		".com",                  // one label
		".co.uk",                // a public suffix (ICANN)
		".github.io",            // a public suffix (private section)
		".civitaic.com:443",     // a port
		"https://.civitaic.com", // a scheme
		"*.civitaic.com",        // a wildcard
		".*.civitaic.com",       // a wildcard label
		"..civitaic.com",        // an empty label
		".civitaic.com.",        // a trailing dot
		".civitaic.com/x",       // a path
		".",                     // nothing after the dot
		".civitaic.com,evil",    // one bad entry fails the whole value
	} {
		if got, err := ParsePreviewOriginSuffixes(in); err == nil {
			t.Errorf("ParsePreviewOriginSuffixes(%q) = %q, want an error", in, got)
		}
	}
}

// The one allow-list check: an exact host, or a proper subdomain of a preview suffix, portless.
func TestOriginHostAllowed(t *testing.T) {
	hosts := map[string]bool{"site.example": true, "dev.example:8443": true}
	sfx := []string{".civitaic.com"}
	for _, c := range []struct {
		host     string
		suffixes []string
		want     bool
	}{
		{"site.example", nil, true},
		{"dev.example:8443", nil, true},
		{"pr-123.civitaic.com", nil, false}, // no suffixes: the exact hosts alone
		{"pr-123.civitaic.com", []string{}, false},
		{"pr-123.civitaic.com", sfx, true},
		{"a.pr-123.civitaic.com", sfx, true},
		{"site.example", sfx, true},
		{"civitaic.com", sfx, false},               // the apex itself
		{"evilcivitaic.com", sfx, false},           // same letters, no dot boundary
		{"pr-1.civitaic.com.evil.com", sfx, false}, // the suffix in the middle
		{"pr-1.civitaic.com:8443", sfx, false},     // a port
		{"PR-1.CIVITAIC.COM", sfx, false},          // hosts arrive lowercased (HostFromURL)
		{".civitaic.com", sfx, false},              // nothing before the suffix
		{"", sfx, false},
		{"pr-1.other.example", []string{".civitaic.com", ".other.example"}, true},
	} {
		if got := OriginHostAllowed(c.host, hosts, c.suffixes); got != c.want {
			t.Errorf("OriginHostAllowed(%q, %q) = %v, want %v", c.host, c.suffixes, got, c.want)
		}
	}
}

// Load reads FEED_GO_PREVIEW_ORIGIN_SUFFIXES: unset is none, a valid value is kept lowercased, and an
// invalid one fails startup.
func TestLoadPreviewOriginSuffixes(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_PREVIEW_ORIGIN_SUFFIXES", "")
	c, err := Load()
	if err != nil || c.PreviewOriginSuffixes != nil {
		t.Fatalf("unset: %q, %v; want none", c.PreviewOriginSuffixes, err)
	}
	t.Setenv("FEED_GO_PREVIEW_ORIGIN_SUFFIXES", ".CivitaiC.com")
	if c, err = Load(); err != nil {
		t.Fatalf("set: %v", err)
	}
	if !reflect.DeepEqual(c.PreviewOriginSuffixes, []string{".civitaic.com"}) {
		t.Fatalf("set: %q, want [.civitaic.com]", c.PreviewOriginSuffixes)
	}
	t.Setenv("FEED_GO_PREVIEW_ORIGIN_SUFFIXES", ".com")
	if _, err = Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_PREVIEW_ORIGIN_SUFFIXES") {
		t.Fatalf("invalid: err = %v, want a FEED_GO_PREVIEW_ORIGIN_SUFFIXES error", err)
	}
}

func TestLoadFeedServiceMirrors(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	// Unset: both mirrors default ON (the production value of both flags); no feed service.
	t.Setenv("FEED_GO_IMAGE_INDEX_FEED", "")
	t.Setenv("FEED_GO_LAZY_POST_IMAGES", "")
	t.Setenv("FEED_SERVICE_URL", "")
	// Unset: `use-model-version-cache-for-images` mirrored OFF (its production value).
	t.Setenv("FEED_GO_PRIORITIZED_VERSION_CACHE", "")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !c.ImageIndexFeed || !c.LazyPostImages || c.FeedServiceURL != "" || c.PrioritizedVersionCache {
		t.Fatalf("defaults: index=%v lazy=%v url=%q versionCache=%v", c.ImageIndexFeed, c.LazyPostImages, c.FeedServiceURL, c.PrioritizedVersionCache)
	}
	t.Setenv("FEED_GO_IMAGE_INDEX_FEED", "false")
	t.Setenv("FEED_GO_LAZY_POST_IMAGES", "false")
	t.Setenv("FEED_SERVICE_URL", "http://feed.internal")
	t.Setenv("FEED_GO_PRIORITIZED_VERSION_CACHE", "true")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if c.ImageIndexFeed || c.LazyPostImages || c.FeedServiceURL != "http://feed.internal" || !c.PrioritizedVersionCache {
		t.Fatalf("set: index=%v lazy=%v url=%q versionCache=%v", c.ImageIndexFeed, c.LazyPostImages, c.FeedServiceURL, c.PrioritizedVersionCache)
	}
}

// model.getAll's flag mirrors: unset, each is its flag's production value (on); each one is read from
// its own variable, so turning one off moves that one alone.
func TestLoadModelGetAllMirrors(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	vars := []string{"FEED_GO_BASE_MODEL_FEED_METRICS", "FEED_GO_MODEL_IMAGES_SLIM", "FEED_GO_GENERATION_COVERAGE_NEXT", "FEED_GO_GENERATION_LOADING_OPEN_TO_ALL"}
	read := func(c *Config) [4]bool {
		return [4]bool{c.BaseModelFeedMetrics, c.ModelImagesSlim, c.CoverageNext, c.LoadingOpenToAll}
	}
	for _, v := range vars {
		t.Setenv(v, "")
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if got := read(c); got != [4]bool{true, true, true, true} {
		t.Fatalf("defaults %v, want all on", got)
	}
	for i, v := range vars {
		t.Setenv(v, "false")
		if c, err = Load(); err != nil {
			t.Fatal(err)
		}
		want := [4]bool{true, true, true, true}
		want[i] = false
		if got := read(c); got != want {
			t.Fatalf("%s=false: %v, want %v", v, got, want)
		}
		t.Setenv(v, "")
	}
}

func TestLoadPprofDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_PPROF", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.Pprof != want {
			t.Errorf("FEED_GO_PPROF=%q -> %v, want %v", in, c.Pprof, want)
		}
	}
}

// FEED_GO_SESSION_HUB_FETCH defaults off; AUTH_HUB_INTERNAL_URL is the Node app's variable, read as given.
func TestLoadSessionHubFetchDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("AUTH_HUB_INTERNAL_URL", "http://hub-internal.example.test:3000")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SESSION_HUB_FETCH", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.SessionHubFetch != want {
			t.Errorf("FEED_GO_SESSION_HUB_FETCH=%q -> %v, want %v", in, c.SessionHubFetch, want)
		}
		if c.AuthHubInternalURL != "http://hub-internal.example.test:3000" {
			t.Errorf("AuthHubInternalURL = %q", c.AuthHubInternalURL)
		}
	}
}

// FEED_GO_APIKEY_SESSION_HUB_FETCH defaults off; AUTH_INTERNAL_TOKEN (the Node app's variable) is read
// only with it on, so a process with the switch off never holds the secret in its config.
func TestLoadAPIKeySessionHubFetch(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("AUTH_INTERNAL_TOKEN", "svc-secret-golf")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_APIKEY_SESSION_HUB_FETCH", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.APIKeySessionHubFetch != want {
			t.Errorf("FEED_GO_APIKEY_SESSION_HUB_FETCH=%q -> %v, want %v", in, c.APIKeySessionHubFetch, want)
		}
		wantToken := ""
		if want {
			wantToken = "svc-secret-golf"
		}
		if c.AuthInternalToken != wantToken {
			t.Errorf("FEED_GO_APIKEY_SESSION_HUB_FETCH=%q: AuthInternalToken = %q, want %q", in, c.AuthInternalToken, wantToken)
		}
	}
}

func TestLoadServeModelGetAllDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_MODEL_GETALL", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeModelGetAll != want {
			t.Errorf("FEED_GO_SERVE_MODEL_GETALL=%q -> %v, want %v", in, c.ServeModelGetAll, want)
		}
	}
}

// FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS is off unless set to a true value (DESIGN.md §21.5).
func TestLoadHomeBlockUserCollectionsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.HomeBlockServeUserCollections != want {
			t.Errorf("%q -> %v, want %v", in, c.HomeBlockServeUserCollections, want)
		}
	}
}

// FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP is off unless set to a true value (DESIGN.md §21.6).
func TestLoadHomeBlockCosmeticShopDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.HomeBlockServeCosmeticShop != want {
			t.Errorf("%q -> %v, want %v", in, c.HomeBlockServeCosmeticShop, want)
		}
	}
}

// FEED_GO_SERVE_HOME_BLOCK is off unless set to a true value (homeBlock.getHomeBlock, DESIGN.md §21).
func TestLoadServeHomeBlockDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_HOME_BLOCK", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeHomeBlock != want {
			t.Errorf("FEED_GO_SERVE_HOME_BLOCK=%q -> %v, want %v", in, c.ServeHomeBlock, want)
		}
	}
}

// FEED_GO_REMIX_GALLERY_SERVE_CARDS is off unless set to a true value (DESIGN.md §22).
func TestLoadRemixGalleryServeCardsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_REMIX_GALLERY_SERVE_CARDS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.RemixGalleryServeCards != want {
			t.Errorf("FEED_GO_REMIX_GALLERY_SERVE_CARDS=%q -> %v, want %v", in, c.RemixGalleryServeCards, want)
		}
	}
}

// FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER is off unless set to a true value (DESIGN.md §25).
func TestLoadRemixGalleryVisibilityReadTierDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.RemixGalleryVisibilityReadTier != want {
			t.Errorf("FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER=%q -> %v, want %v", in, c.RemixGalleryVisibilityReadTier, want)
		}
	}
}

// FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER is off unless set to a true value (DESIGN.md §25).
func TestLoadRemixGalleryVisibilityServeOwnerDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.RemixGalleryVisibilityServeOwner != want {
			t.Errorf("FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER=%q -> %v, want %v", in, c.RemixGalleryVisibilityServeOwner, want)
		}
	}
}

// FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY is off unless set to a true value; on, it reads DATABASE_URL
// (the primary) and refuses to start without it; off, DATABASE_URL is not read for it (DESIGN.md §25).
func TestLoadRemixGalleryServeVisibility(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "")
	t.Setenv("DATABASE_URL", "x://primary")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.RemixGalleryServeVisibility != want {
			t.Errorf("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY=%q -> %v, want %v", in, c.RemixGalleryServeVisibility, want)
		}
		if primary := c.PrimaryDatabaseURL == "x://primary"; primary != want {
			t.Errorf("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY=%q: primary URL %q read %v, want %v", in, c.PrimaryDatabaseURL, primary, want)
		}
	}
	t.Setenv("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY", "true")
	t.Setenv("DATABASE_URL", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY needs DATABASE_URL") {
		t.Errorf("on without DATABASE_URL: %v, want the refusal", err)
	}
}

// FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG is off unless set to a true value; on, it reads
// DATABASE_URL (the primary the `etag` query's replication status is read on) and refuses to start
// without it; off, DATABASE_URL is not read for it (DESIGN.md §37.2).
func TestLoadV1ModelVersionsServeRegionEtag(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "")
	t.Setenv("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY", "")
	t.Setenv("FEED_GO_SERVE_PLACEMENT_SPACE", "")
	t.Setenv("DATABASE_URL", "x://primary")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.V1ModelVersionsServeRegionEtag != want {
			t.Errorf("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG=%q -> %v, want %v", in, c.V1ModelVersionsServeRegionEtag, want)
		}
		if primary := c.PrimaryDatabaseURL == "x://primary"; primary != want {
			t.Errorf("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG=%q: primary URL %q read %v, want %v", in, c.PrimaryDatabaseURL, primary, want)
		}
	}
	t.Setenv("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG", "true")
	t.Setenv("DATABASE_URL", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG needs DATABASE_URL") {
		t.Errorf("on without DATABASE_URL: %v, want the refusal", err)
	}
}

// FEED_GO_SERVE_PLACEMENT_SPACE is off unless set to a true value; on, it reads DATABASE_URL (the
// primary) and refuses to start without it; off, DATABASE_URL is not read for it (DESIGN.md §32).
func TestLoadServePlacementSpace(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "")
	t.Setenv("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY", "")
	t.Setenv("DATABASE_URL", "x://primary")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_PLACEMENT_SPACE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServePlacementSpace != want {
			t.Errorf("FEED_GO_SERVE_PLACEMENT_SPACE=%q -> %v, want %v", in, c.ServePlacementSpace, want)
		}
		if primary := c.PrimaryDatabaseURL == "x://primary"; primary != want {
			t.Errorf("FEED_GO_SERVE_PLACEMENT_SPACE=%q: primary URL %q read %v, want %v", in, c.PrimaryDatabaseURL, primary, want)
		}
	}
	t.Setenv("FEED_GO_SERVE_PLACEMENT_SPACE", "true")
	t.Setenv("DATABASE_URL", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_SERVE_PLACEMENT_SPACE needs DATABASE_URL") {
		t.Errorf("on without DATABASE_URL: %v, want the refusal", err)
	}
}

// FEED_GO_PRIMARY_MAX_CONNS is the primary pool's ceiling: unset, zero, negative or junk is 4 (the
// ceiling before it was configurable); a positive value is used as given (dbpool caps it at 1000).
func TestLoadPrimaryMaxConns(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, tc := range []struct {
		in   string
		want int
	}{{"", 4}, {"0", 4}, {"-3", 4}, {"junk", 4}, {" 9 ", 9}, {"11", 11}, {"1", 1}} {
		t.Setenv("FEED_GO_PRIMARY_MAX_CONNS", tc.in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.PrimaryMaxConns != tc.want {
			t.Errorf("FEED_GO_PRIMARY_MAX_CONNS=%q -> %d, want %d", tc.in, c.PrimaryMaxConns, tc.want)
		}
	}
}

// FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK is off unless set to a true value (DESIGN.md §22.5).
func TestLoadRemixGalleryHostsWriteBackDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.RemixGalleryHostsWriteBack != want {
			t.Errorf("FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK=%q -> %v, want %v", in, c.RemixGalleryHostsWriteBack, want)
		}
	}
}

// FEED_GO_SERVE_COMMENT_SECTION is off unless set to a true value (DESIGN.md §24).
func TestLoadServeCommentSectionDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_COMMENT_SECTION", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeCommentSection != want {
			t.Errorf("FEED_GO_SERVE_COMMENT_SECTION=%q -> %v, want %v", in, c.ServeCommentSection, want)
		}
	}
}

// FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW is off unless set to a true value (DESIGN.md §24.2), and
// independent of the route's own switch.
func TestLoadCommentSectionServeOwnerViewDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_COMMENT_SECTION", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.CommentSectionServeOwnerView != want {
			t.Errorf("FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW=%q -> %v, want %v", in, c.CommentSectionServeOwnerView, want)
		}
		if !c.ServeCommentSection {
			t.Errorf("FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW=%q turned the route's switch off", in)
		}
	}
}

// FEED_GO_COMMENT_SECTION_SERVE_POST and FEED_GO_COMMENT_SECTION_SERVE_ARTICLE are each off unless set
// to a true value (DESIGN.md §24.3), and independent of each other and of the route's own switch.
func TestLoadCommentSectionServePostArticleDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_COMMENT_SECTION", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_COMMENT_SECTION_SERVE_POST", in)
		t.Setenv("FEED_GO_COMMENT_SECTION_SERVE_ARTICLE", "")
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.CommentSectionServePost != want || c.CommentSectionServeArticle || !c.ServeCommentSection {
			t.Errorf("FEED_GO_COMMENT_SECTION_SERVE_POST=%q -> post %v article %v route %v, want post %v, article off, route on",
				in, c.CommentSectionServePost, c.CommentSectionServeArticle, c.ServeCommentSection, want)
		}
		t.Setenv("FEED_GO_COMMENT_SECTION_SERVE_POST", "")
		t.Setenv("FEED_GO_COMMENT_SECTION_SERVE_ARTICLE", in)
		if c, err = Load(); err != nil {
			t.Fatal(err)
		}
		if c.CommentSectionServeArticle != want || c.CommentSectionServePost || !c.ServeCommentSection {
			t.Errorf("FEED_GO_COMMENT_SECTION_SERVE_ARTICLE=%q -> article %v post %v route %v, want article %v, post off, route on",
				in, c.CommentSectionServeArticle, c.CommentSectionServePost, c.ServeCommentSection, want)
		}
	}
}

// FEED_GO_SERVE_USER_CREATOR is off unless set to a true value (DESIGN.md §26).
func TestLoadServeUserCreatorDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_USER_CREATOR", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeUserCreator != want {
			t.Errorf("FEED_GO_SERVE_USER_CREATOR=%q -> %v, want %v", in, c.ServeUserCreator, want)
		}
	}
}

// FEED_GO_USER_CREATOR_SERVE_SSR is off unless set to a true value, and apart from the public route's
// FEED_GO_SERVE_USER_CREATOR (DESIGN.md §26.5).
func TestLoadUserCreatorServeSSRDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_USER_CREATOR", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_USER_CREATOR_SERVE_SSR", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.UserCreatorServeSSR != want {
			t.Errorf("FEED_GO_USER_CREATOR_SERVE_SSR=%q -> %v, want %v", in, c.UserCreatorServeSSR, want)
		}
	}
}

// FEED_GO_USER_CREATOR_SERVE_CACHE_MISS and FEED_GO_USER_CREATOR_SERVE_USERNAME are each off unless set
// to a true value, and apart from each other and from the route's own switches.
func TestLoadUserCreatorFillSwitchesDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_USER_CREATOR", "true")
	t.Setenv("FEED_GO_USER_CREATOR_SERVE_SSR", "true")
	for _, sw := range []struct {
		env, other string
		get        func(*Config) bool
	}{
		{"FEED_GO_USER_CREATOR_SERVE_CACHE_MISS", "FEED_GO_USER_CREATOR_SERVE_USERNAME", func(c *Config) bool { return c.UserCreatorServeCacheMiss }},
		{"FEED_GO_USER_CREATOR_SERVE_USERNAME", "FEED_GO_USER_CREATOR_SERVE_CACHE_MISS", func(c *Config) bool { return c.UserCreatorServeUsername }},
	} {
		t.Setenv(sw.other, "true")
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			t.Setenv(sw.env, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if got := sw.get(c); got != want {
				t.Errorf("%s=%q -> %v, want %v", sw.env, in, got, want)
			}
		}
		t.Setenv(sw.env, "")
		t.Setenv(sw.other, "")
	}
}

// FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS is off unless set to a true value (DESIGN.md §27.5), and needs
// nothing else to load: without the primary pool a block-list miss still hands back.
func TestLoadHiddenPrefsServeFieldMissDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.HiddenPrefsServeFieldMiss != want {
			t.Errorf("FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS=%q -> %v, want %v", in, c.HiddenPrefsServeFieldMiss, want)
		}
	}
}

// FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK is off by default and refused without the fill it writes
// back (FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS).
func TestLoadHiddenPrefsFieldMissWriteBack(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	c, err := Load()
	if err != nil || c.HiddenPrefsFieldMissWriteBack {
		t.Fatalf("default: %v, err %v; want off", c != nil && c.HiddenPrefsFieldMissWriteBack, err)
	}
	t.Setenv("FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK", "true")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "without FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS") {
		t.Fatalf("write-back without the fill: err %v, want the refusal", err)
	}
	t.Setenv("FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS", "true")
	if c, err := Load(); err != nil || !c.HiddenPrefsFieldMissWriteBack {
		t.Fatalf("both on: err %v", err)
	}
}

// FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS and FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS are
// off by default, and each is refused without the hidden-preferences write-back (the fill never runs
// alone): on its own, with the fill but not the write-back, and loaded with both.
func TestLoadRemixGalleryServePrefsMiss(t *testing.T) {
	for _, sw := range []struct {
		env string
		got func(*Config) bool
	}{
		{"FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS", func(c *Config) bool { return c.RemixCardsServePrefsMiss }},
		{"FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS", func(c *Config) bool { return c.RemixVisibilityServePrefsMiss }},
	} {
		t.Run(sw.env, func(t *testing.T) {
			for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
				t.Setenv(k, "x://"+k)
			}
			c, err := Load()
			if err != nil || sw.got(c) {
				t.Fatalf("default: err %v; want loaded, off", err)
			}
			t.Setenv(sw.env, "true")
			want := sw.env + " is on without FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK"
			if _, err := Load(); err == nil || err.Error() != want {
				t.Fatalf("alone: err %v, want %q", err, want)
			}
			t.Setenv("FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS", "true")
			if _, err := Load(); err == nil || err.Error() != want {
				t.Fatalf("with the fill, no write-back: err %v, want %q", err, want)
			}
			t.Setenv("FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK", "true")
			if c, err := Load(); err != nil || !sw.got(c) {
				t.Fatalf("with the write-back: err %v; want loaded, on", err)
			}
		})
	}
}

// FEED_GO_HIDDEN_PREFS_SERVE_SSR is off unless set to a true value (DESIGN.md §27).
func TestLoadHiddenPrefsServeSSRDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_HIDDEN_PREFS_SERVE_SSR", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.HiddenPrefsServeSSR != want {
			t.Errorf("FEED_GO_HIDDEN_PREFS_SERVE_SSR=%q -> %v, want %v", in, c.HiddenPrefsServeSSR, want)
		}
	}
}

// FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN is off unless set to a true value, and apart from
// FEED_GO_RESOURCE_SELECT_SERVE (DESIGN.md §23.6).
func TestLoadResourceSelectServeOfficialPinDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_RESOURCE_SELECT_SERVE", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ResourceSelectServeOfficialPin != want || !c.ResourceSelectServe {
			t.Errorf("FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN=%q -> %v (route %v), want %v", in, c.ResourceSelectServeOfficialPin, c.ResourceSelectServe, want)
		}
	}
}

// FEED_GO_SERVE_STORYLINE_POSTS is off unless set to a true value (DESIGN.md §29).
func TestLoadServeStorylinePostsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_STORYLINE_POSTS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeStorylinePosts != want {
			t.Errorf("FEED_GO_SERVE_STORYLINE_POSTS=%q -> %v, want %v", in, c.ServeStorylinePosts, want)
		}
	}
}

// FEED_GO_SERVE_ENGAGED_MODELS is off unless set to a true value (DESIGN.md §33).
func TestLoadServeEngagedModelsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_ENGAGED_MODELS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeEngagedModels != want {
			t.Errorf("FEED_GO_SERVE_ENGAGED_MODELS=%q -> %v, want %v", in, c.ServeEngagedModels, want)
		}
	}
}

// FEED_GO_SERVE_DONATION_GOAL is off unless set to a true value (DESIGN.md §34).
func TestLoadServeDonationGoalDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_DONATION_GOAL", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeDonationGoal != want {
			t.Errorf("FEED_GO_SERVE_DONATION_GOAL=%q -> %v, want %v", in, c.ServeDonationGoal, want)
		}
	}
}

// FEED_GO_SERVE_GENERATION_DATA is off unless set to a true value (DESIGN.md §36).
func TestLoadServeGenerationDataDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_GENERATION_DATA", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeGenerationData != want {
			t.Errorf("FEED_GO_SERVE_GENERATION_DATA=%q -> %v, want %v", in, c.ServeGenerationData, want)
		}
	}
}

// FEED_GO_SERVE_ASSOCIATED is off unless set to a true value (DESIGN.md §17).
func TestLoadServeAssociatedDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_ASSOCIATED", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeAssociated != want {
			t.Errorf("FEED_GO_SERVE_ASSOCIATED=%q -> %v, want %v", in, c.ServeAssociated, want)
		}
	}
}

// FEED_GO_SERVE_ASSOCIATED_SIGNED_IN is off unless set to a true value (DESIGN.md §17.5).
func TestLoadServeAssociatedSignedInDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_ASSOCIATED_SIGNED_IN", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeAssociatedSignedIn != want {
			t.Errorf("FEED_GO_SERVE_ASSOCIATED_SIGNED_IN=%q -> %v, want %v", in, c.ServeAssociatedSignedIn, want)
		}
	}
}

// FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP is off unless set to a true value (DESIGN.md §36).
func TestLoadGenerationDataResourcesLookupDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GenerationDataResourcesLookup != want {
			t.Errorf("FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP=%q -> %v, want %v", in, c.GenerationDataResourcesLookup, want)
		}
	}
}

// FEED_GO_GENERATION_DATA_COMFY is off unless set to a true value (DESIGN.md §36).
func TestLoadGenerationDataComfyDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GENERATION_DATA_COMFY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GenerationDataComfy != want {
			t.Errorf("FEED_GO_GENERATION_DATA_COMFY=%q -> %v, want %v", in, c.GenerationDataComfy, want)
		}
	}
}

// FEED_GO_GENERATION_DATA_ON_SITE is off unless set to a true value (DESIGN.md §36.7).
func TestLoadGenerationDataOnSiteDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GENERATION_DATA_ON_SITE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GenerationDataOnSite != want {
			t.Errorf("FEED_GO_GENERATION_DATA_ON_SITE=%q -> %v, want %v", in, c.GenerationDataOnSite, want)
		}
	}
}

// FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED is off unless set to a true value (DESIGN.md §36).
func TestLoadGenerationDataServeMediaCappedDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GenerationDataServeMediaCapped != want {
			t.Errorf("FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED=%q -> %v, want %v", in, c.GenerationDataServeMediaCapped, want)
		}
	}
}

// FEED_GO_GENERATION_DATA_SERVE_API_KEY and FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY are each off unless
// set to a true value, and neither reads the other's variable (DESIGN.md §36.5).
func TestLoadGenerationDataServeAPIKeyDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, name := range []string{"FEED_GO_GENERATION_DATA_SERVE_API_KEY", "FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY"} {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			t.Setenv("FEED_GO_GENERATION_DATA_SERVE_API_KEY", "")
			t.Setenv("FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY", "")
			t.Setenv(name, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			key, oauth := c.GenerationDataServeAPIKey, c.GenerationDataServeOAuthKey
			wantKey, wantOAuth := name == "FEED_GO_GENERATION_DATA_SERVE_API_KEY" && want, name == "FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY" && want
			if key != wantKey || oauth != wantOAuth {
				t.Errorf("%s=%q -> api key %v, oauth key %v; want %v, %v", name, in, key, oauth, wantKey, wantOAuth)
			}
		}
	}
}

// FEED_GO_SERVE_ACTIVE_SALES is off unless set to a true value (DESIGN.md §28).
func TestLoadServeActiveSalesDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_ACTIVE_SALES", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeActiveSales != want {
			t.Errorf("FEED_GO_SERVE_ACTIVE_SALES=%q -> %v, want %v", in, c.ServeActiveSales, want)
		}
	}
}

// FEED_GO_SERVE_CHECK_NOTIFICATIONS is off unless set to a true value (DESIGN.md §35).
func TestLoadServeCheckNotificationsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_CHECK_NOTIFICATIONS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeCheckNotifications != want {
			t.Errorf("FEED_GO_SERVE_CHECK_NOTIFICATIONS=%q -> %v, want %v", in, c.ServeCheckNotifications, want)
		}
	}
}

// FEED_GO_SERVE_LIVE_NOW and FEED_GO_SERVE_SITE_STATUS are each off unless set to a true value, and
// neither reads the other (DESIGN.md §39).
func TestLoadServeSiteChromeDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_LIVE_NOW", in)
		t.Setenv("FEED_GO_SERVE_SITE_STATUS", "")
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeLiveNow != want || c.ServeSiteStatus {
			t.Errorf("FEED_GO_SERVE_LIVE_NOW=%q -> live %v status %v, want %v false", in, c.ServeLiveNow, c.ServeSiteStatus, want)
		}
		t.Setenv("FEED_GO_SERVE_LIVE_NOW", "")
		t.Setenv("FEED_GO_SERVE_SITE_STATUS", in)
		if c, err = Load(); err != nil {
			t.Fatal(err)
		}
		if c.ServeSiteStatus != want || c.ServeLiveNow {
			t.Errorf("FEED_GO_SERVE_SITE_STATUS=%q -> status %v live %v, want %v false", in, c.ServeSiteStatus, c.ServeLiveNow, want)
		}
	}
}

// FEED_GO_SERVE_BUG_LATEST is off unless set to a true value (DESIGN.md §39).
func TestLoadServeBugLatestDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_BUG_LATEST", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeBugLatest != want {
			t.Errorf("FEED_GO_SERVE_BUG_LATEST=%q -> %v, want %v", in, c.ServeBugLatest, want)
		}
	}
}

// FEED_GO_SERVE_CHAT_UNREAD_COUNT and FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS are each off unless set to a
// true value, and one does not turn the other on (DESIGN.md §41).
func TestLoadServeViewerChromeDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := map[string]func(*Config) bool{
		"FEED_GO_SERVE_CHAT_UNREAD_COUNT":       func(c *Config) bool { return c.ServeChatUnreadCount },
		"FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS": func(c *Config) bool { return c.ServeDismissedAnnouncements },
	}
	for env := range read {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for other := range read {
				t.Setenv(other, "")
			}
			t.Setenv(env, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			for other, get := range read {
				w := want && other == env
				if got := get(c); got != w {
					t.Errorf("%s=%q -> %s %v, want %v", env, in, other, got, w)
				}
			}
		}
	}
}

// FEED_GO_SERVE_STICKER_COSMETICS is off unless set to a true value (DESIGN.md §40).
func TestLoadServeStickerCosmeticsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_STICKER_COSMETICS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeStickerCosmetics != want {
			t.Errorf("FEED_GO_SERVE_STICKER_COSMETICS=%q -> %v, want %v", in, c.ServeStickerCosmetics, want)
		}
	}
}

// FEED_GO_SERVE_FREE_STANDING and FEED_GO_SERVE_SEARCH_HYDRATION are each off unless set to a true
// value, and one does not turn the other on (DESIGN.md §42).
func TestLoadServeFreeStandingAndSearchHydrationDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := map[string]func(*Config) bool{
		"FEED_GO_SERVE_FREE_STANDING":    func(c *Config) bool { return c.ServeFreeStanding },
		"FEED_GO_SERVE_SEARCH_HYDRATION": func(c *Config) bool { return c.ServeSearchHydration },
	}
	for env := range read {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for other := range read {
				t.Setenv(other, "")
			}
			t.Setenv(env, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			for other, get := range read {
				w := want && other == env
				if got := get(c); got != w {
					t.Errorf("%s=%q -> %s %v, want %v", env, in, other, got, w)
				}
			}
		}
	}
}

// FEED_GO_SERVE_ENTITY_COLLABORATORS and FEED_GO_SERVE_AUCTIONS are each off unless set to a true value,
// and one does not turn the other on (DESIGN.md §43).
func TestLoadServeEntityCollaboratorsAndAuctionsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := map[string]func(*Config) bool{
		"FEED_GO_SERVE_ENTITY_COLLABORATORS": func(c *Config) bool { return c.ServeEntityCollaborators },
		"FEED_GO_SERVE_AUCTIONS":             func(c *Config) bool { return c.ServeAuctions },
	}
	for env := range read {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for other := range read {
				t.Setenv(other, "")
			}
			t.Setenv(env, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			for other, get := range read {
				w := want && other == env
				if got := get(c); got != w {
					t.Errorf("%s=%q -> %s %v, want %v", env, in, other, got, w)
				}
			}
		}
	}
}

// FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS and FEED_GO_SERVE_CONTEST_DETAILS are each off unless set to a true
// value, and one does not turn the other on (DESIGN.md §44).
func TestLoadServeFollowedAnnouncementsAndContestDetailsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := map[string]func(*Config) bool{
		"FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS": func(c *Config) bool { return c.ServeFollowedAnnouncements },
		"FEED_GO_SERVE_CONTEST_DETAILS":        func(c *Config) bool { return c.ServeContestDetails },
	}
	for env := range read {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for other := range read {
				t.Setenv(other, "")
			}
			t.Setenv(env, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			for other, get := range read {
				w := want && other == env
				if got := get(c); got != w {
					t.Errorf("%s=%q -> %s %v, want %v", env, in, other, got, w)
				}
			}
		}
	}
}

// NOTIFICATIONS_ENDPOINT and NOTIFICATIONS_TOKEN are read under the Node app's names, as they are; unset
// they are empty (the route is then unconfigured, never a default endpoint).
func TestLoadNotificationsEndpointAndToken(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("NOTIFICATIONS_ENDPOINT", "")
	t.Setenv("NOTIFICATIONS_TOKEN", "")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.NotificationsEndpoint != "" || c.NotificationsToken != "" {
		t.Errorf("unset: endpoint %q, token set %v; want both empty", c.NotificationsEndpoint, c.NotificationsToken != "")
	}
	t.Setenv("NOTIFICATIONS_ENDPOINT", "http://notifications.test/")
	t.Setenv("NOTIFICATIONS_TOKEN", "tok-1")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if c.NotificationsEndpoint != "http://notifications.test/" || c.NotificationsToken != "tok-1" {
		t.Errorf("set: endpoint %q, token %q; want them as they are", c.NotificationsEndpoint, c.NotificationsToken)
	}
}

// NOTIFICATIONS_TOKEN (the notification service's shared producer token, which can write) has one
// reader: main.go hands it to checknotifications.NewCountClient, whose client only ever sends the
// count. A new reader of Config.NotificationsToken anywhere in the module, or the wiring moved, fails
// here: decide it may hold the token first, then list it.
func TestNotificationsTokenReadersLedger(t *testing.T) {
	root := filepath.Join("..", "..") // the feed-go module
	reader := regexp.MustCompile(`\.NotificationsToken\b`)
	got := map[string]int{}
	files := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && (d.Name() == "testdata" || d.Name() == "vendor") {
			return filepath.SkipDir
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(path) //nolint:gosec // G304: a Go source file of this module, from WalkDir
		if err != nil {
			return err
		}
		files++
		if n := len(reader.FindAll(b, -1)); n > 0 {
			rel, _ := filepath.Rel(root, path)
			got[filepath.ToSlash(rel)] = n
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// Positive control: the walk saw the module.
	if files < 50 {
		t.Fatalf("walked %d Go files under %s, want the module", files, root)
	}
	if want := map[string]int{"cmd/feed-go/main.go": 1}; !reflect.DeepEqual(got, want) {
		t.Errorf("Config.NotificationsToken readers %v, want %v (the count client's wiring only)", got, want)
	}
}

// FEED_GO_SERVE_VOTABLE_TAGS is off unless set to a true value (DESIGN.md §31).
func TestLoadServeVotableTagsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_VOTABLE_TAGS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeVotableTags != want {
			t.Errorf("FEED_GO_SERVE_VOTABLE_TAGS=%q -> %v, want %v", in, c.ServeVotableTags, want)
		}
	}
}

// FEED_GO_SERVE_STICKER_PLACEMENTS is off unless set to a true value (DESIGN.md §30).
func TestLoadServeStickerPlacementsDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_STICKER_PLACEMENTS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeStickerPlacements != want {
			t.Errorf("FEED_GO_SERVE_STICKER_PLACEMENTS=%q -> %v, want %v", in, c.ServeStickerPlacements, want)
		}
	}
}

// FEED_GO_RESOURCE_SELECT_SERVE is off unless set to a true value (DESIGN.md §23).
func TestLoadResourceSelectServeDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_RESOURCE_SELECT_SERVE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ResourceSelectServe != want {
			t.Errorf("FEED_GO_RESOURCE_SELECT_SERVE=%q -> %v, want %v", in, c.ResourceSelectServe, want)
		}
	}
}

func TestLoadGetAllServeHidePaidDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GETALL_SERVE_HIDE_PAID", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GetAllServeHidePaid != want {
			t.Errorf("FEED_GO_GETALL_SERVE_HIDE_PAID=%q -> %v, want %v", in, c.GetAllServeHidePaid, want)
		}
	}
	// Its own switch: the route's and the other ports' switches do not turn it on.
	t.Setenv("FEED_GO_GETALL_SERVE_HIDE_PAID", "")
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "true")
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_IDS", "true")
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_FOLLOWED", "true")
	if c, err := Load(); err != nil || c.GetAllServeHidePaid {
		t.Fatalf("the other switches on: GetAllServeHidePaid=%v err=%v, want false", c.GetAllServeHidePaid, err)
	}
}

// The `newCreators` and published-range ports of model.getAll are each their own switch, off by
// default: no other switch (the route's, another port's) turns one on.
func TestLoadGetAllServeNewCreatorsPublishedRangeDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	switches := []struct {
		env  string
		read func(*Config) bool
	}{
		{"FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS", func(c *Config) bool { return c.GetAllServeInputNewCreators }},
		{"FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE", func(c *Config) bool { return c.GetAllServeInputPublishedRange }},
		{"FEED_GO_GETALL_SERVE_INPUT_QUERY", func(c *Config) bool { return c.GetAllServeInputQuery }},
		{"FEED_GO_GETALL_SERVE_INPUT_HIDDEN", func(c *Config) bool { return c.GetAllServeInputHidden }},
		{"FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED", func(c *Config) bool { return c.GetAllServeSortRecentlyAdded }},
		{"FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS", func(c *Config) bool { return c.GetAllServeGallerySettingsMiss }},
		{"FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION", func(c *Config) bool { return c.GetAllServeInputSupportsGeneration }},
		{"FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED", func(c *Config) bool { return c.GetAllServeInputIsFeatured }},
		{"FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY", func(c *Config) bool { return c.GetAllServeInputAvailability }},
		{"FEED_GO_GETALL_SERVE_INPUT_PAGE", func(c *Config) bool { return c.GetAllServeInputPage }},
		{"FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY", func(c *Config) bool { return c.GetAllServeInputUnknownKey }},
		{"FEED_GO_GETALL_SERVE_INPUT_PENDING", func(c *Config) bool { return c.GetAllServeInputPending }},
		{"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS", func(c *Config) bool { return c.GetAllServePersonalLeadCandidatesMiss }},
		// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS needs the primary pool to load on:
		// TestPersonalLeadHiddenMissNeedsThePrimaryPool.
		{"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED", func(c *Config) bool { return c.GetAllServePersonalLeadFailed }},
		{"FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY", func(c *Config) bool { return c.GetAllServeInputPoiMinorOnly }},
		{"FEED_GO_GETALL_SERVE_PRICE", func(c *Config) bool { return c.GetAllServePrice }},
		{"FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE", func(c *Config) bool { return c.GetAllServeInputDownloadable }},
		{"FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY", func(c *Config) bool { return c.GetAllServeInputCreatorQuery }},
		{"FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY", func(c *Config) bool { return c.GetAllServeInputCollectionQuery }},
		{"FEED_GO_GETALL_SERVE_USERNAME_MISS", func(c *Config) bool { return c.GetAllServeUsernameMiss }},
		{"FEED_GO_GETALL_ANSWER_UNKNOWN_KEY", func(c *Config) bool { return c.GetAllAnswerUnknownKey }},
		{"FEED_GO_GETALL_SERVE_PENDING_HELD", func(c *Config) bool { return c.GetAllServePendingHeld }},
		{"FEED_GO_GETALL_HANDBACK_PENDING_HELD", func(c *Config) bool { return c.GetAllHandBackPendingHeld }},
		{"FEED_GO_GETALL_SERVE_LEVEL_ABSENT", func(c *Config) bool { return c.GetAllServeLevelAbsent }},
		{"FEED_GO_GETALL_NULL_PARITY", func(c *Config) bool { return c.GetAllNullParity }},
	}
	for _, sw := range switches {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			t.Setenv(sw.env, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if got := sw.read(c); got != want {
				t.Errorf("%s=%q -> %v, want %v", sw.env, in, got, want)
			}
		}
		t.Setenv(sw.env, "")
	}
	// Each its own switch: the route's, the older ports' and the other's do not turn it on.
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "true")
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_IDS", "true")
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_FOLLOWED", "true")
	t.Setenv("FEED_GO_GETALL_SERVE_HIDE_PAID", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	for i, sw := range switches {
		for j, other := range switches {
			if j != i {
				t.Setenv(other.env, "true")
			} else {
				t.Setenv(other.env, "")
			}
		}
		if c, err := Load(); err != nil || sw.read(c) {
			t.Errorf("every other switch on: %s read %v (err %v), want false", sw.env, c != nil && sw.read(c), err)
		}
	}
}

func TestLoadServeInfiniteDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_INFINITE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeInfinite != want {
			t.Errorf("FEED_GO_SERVE_INFINITE=%q -> %v, want %v", in, c.ServeInfinite, want)
		}
	}
	// Its own switch: the model.getAll one does not turn it on, nor it the model.getAll one.
	t.Setenv("FEED_GO_SERVE_INFINITE", "")
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "true")
	if c, err := Load(); err != nil || c.ServeInfinite || !c.ServeModelGetAll {
		t.Fatalf("FEED_GO_SERVE_MODEL_GETALL=true alone: ServeInfinite=%v ServeModelGetAll=%v err=%v, want false, true", c.ServeInfinite, c.ServeModelGetAll, err)
	}
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "")
	if c, err := Load(); err != nil || !c.ServeInfinite || c.ServeModelGetAll {
		t.Fatalf("FEED_GO_SERVE_INFINITE=true alone: ServeInfinite=%v ServeModelGetAll=%v err=%v, want true, false", c.ServeInfinite, c.ServeModelGetAll, err)
	}
}

// FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS defaults off.
func TestLoadGetAllUserCosmeticsMissDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true} {
		t.Setenv("FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GetAllServeUserCosmeticsMiss != want {
			t.Errorf("FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS=%q -> %v, want %v", in, c.GetAllServeUserCosmeticsMiss, want)
		}
	}
}

// FEED_GO_INFINITE_SERVE_SORT_RANDOM is off unless set, and is its own switch: FEED_GO_SERVE_INFINITE
// does not turn it on, and it does not turn on FEED_GO_SERVE_INFINITE.
func TestLoadInfiniteServeSortRandomDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_SORT_RANDOM", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeSortRandom != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_SORT_RANDOM=%q -> %v, want %v", in, c.InfiniteServeSortRandom, want)
		}
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_SORT_RANDOM", "")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if c, err := Load(); err != nil || c.InfiniteServeSortRandom || !c.ServeInfinite {
		t.Fatalf("FEED_GO_SERVE_INFINITE=true alone: InfiniteServeSortRandom=%v ServeInfinite=%v err=%v, want false, true", c.InfiniteServeSortRandom, c.ServeInfinite, err)
	}
	t.Setenv("FEED_GO_SERVE_INFINITE", "")
	t.Setenv("FEED_GO_INFINITE_SERVE_SORT_RANDOM", "true")
	if c, err := Load(); err != nil || !c.InfiniteServeSortRandom || c.ServeInfinite {
		t.Fatalf("FEED_GO_INFINITE_SERVE_SORT_RANDOM=true alone: InfiniteServeSortRandom=%v ServeInfinite=%v err=%v, want true, false", c.InfiniteServeSortRandom, c.ServeInfinite, err)
	}
}

// FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS is off unless set, and FEED_GO_SERVE_INFINITE does not
// turn it on.
func TestLoadInfiniteGallerySettingsMissDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeGallerySettingsMiss != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS=%q -> %v, want %v", in, c.InfiniteServeGallerySettingsMiss, want)
		}
	}
}

// FEED_GO_INFINITE_SERVE_SHOWCASE_MISS is off unless set, and neither FEED_GO_SERVE_INFINITE nor
// FEED_GO_COMPUTE_MISSES turns it on.
func TestLoadInfiniteShowcaseMissDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	t.Setenv("FEED_GO_COMPUTE_MISSES", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_SHOWCASE_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeShowcaseMiss != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_SHOWCASE_MISS=%q -> %v, want %v", in, c.InfiniteServeShowcaseMiss, want)
		}
	}
}

// FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS is off unless set, and neither FEED_GO_SERVE_V1_IMAGES
// nor the image.getInfinite switch turns it on.
func TestLoadV1ImagesGallerySettingsMissDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_V1_IMAGES", "true")
	t.Setenv("FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS", "true")
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "gallery-settings")
	t.Setenv("DATABASE_URL", "x://primary")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.V1ImagesServeGallerySettingsMiss != want {
			t.Errorf("FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS=%q -> %v, want %v", in, c.V1ImagesServeGallerySettingsMiss, want)
		}
	}
	// On without the gallery-settings write-back (none, or another cache only) fails startup.
	t.Setenv("FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS", "true")
	for _, wb := range []string{"", "tag-ids,metrics"} {
		t.Setenv("FEED_GO_CACHE_WRITEBACK", wb)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "needs gallery-settings in FEED_GO_CACHE_WRITEBACK") {
			t.Errorf("write-back %q: %v, want the needs-write-back error", wb, err)
		}
	}
}

// The model.getAll input ports' switches default off, and each turns on only its own port.
func TestLoadGetAllInputPortsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.GetAllServeInputIDs || c.GetAllServeInputFollowed {
		t.Fatalf("unset: ids %v followed %v, want both off", c.GetAllServeInputIDs, c.GetAllServeInputFollowed)
	}
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_IDS", "true")
	if c, err = Load(); err != nil || !c.GetAllServeInputIDs || c.GetAllServeInputFollowed {
		t.Fatalf("ids on: ids %v followed %v err %v", c.GetAllServeInputIDs, c.GetAllServeInputFollowed, err)
	}
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_IDS", "")
	t.Setenv("FEED_GO_GETALL_SERVE_INPUT_FOLLOWED", "true")
	if c, err = Load(); err != nil || c.GetAllServeInputIDs || !c.GetAllServeInputFollowed {
		t.Fatalf("followed on: ids %v followed %v err %v", c.GetAllServeInputIDs, c.GetAllServeInputFollowed, err)
	}
}

// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR is off unless set (a flagged viewer's later Hot page then
// falls back, as before the port).
func TestLoadGetAllPersonalLeadCursor(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GetAllServePersonalLeadCursor != want {
			t.Errorf("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR=%q -> %v, want %v", in, c.GetAllServePersonalLeadCursor, want)
		}
	}
}

// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 defaults off (page 1 of a flagged viewer's Hot feed falls
// back, as before the port), turns on only for a true value, and is independent of the later-page
// switch.
func TestLoadGetAllPersonalLeadPage1DefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GetAllServePersonalLeadPage1 != want {
			t.Errorf("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1=%q -> %v, want %v", in, c.GetAllServePersonalLeadPage1, want)
		}
		if c.GetAllServePersonalLeadCursor {
			t.Errorf("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1=%q turned on the later-page switch", in)
		}
	}
}

// FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS defaults off; TIER_METADATA_KEY is the app's own variable,
// `tier` only when unset (`z.string().default('tier')`): set empty, it is the empty key.
func TestLoadGetAllMembershipMiss(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true} {
		t.Setenv("FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GetAllServeMembershipMiss != want {
			t.Errorf("FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS=%q -> %v, want %v", in, c.GetAllServeMembershipMiss, want)
		}
	}
	for in, want := range map[string]string{"": "", "plan": "plan", "tier": "tier"} {
		t.Setenv("TIER_METADATA_KEY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.TierMetadataKey != want {
			t.Errorf("TIER_METADATA_KEY=%q -> %q, want %q", in, c.TierMetadataKey, want)
		}
	}
	t.Setenv("TIER_METADATA_KEY", "restored after the test")
	if err := os.Unsetenv("TIER_METADATA_KEY"); err != nil {
		t.Fatal(err)
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.TierMetadataKey != "tier" {
		t.Errorf("TIER_METADATA_KEY unset -> %q, want tier", c.TierMetadataKey)
	}
}

// FEED_GO_ANSWER_REGION_BLOCKED is off unless set: a blocked region is then handed back to the app.
func TestLoadAnswerRegionBlockedDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_ANSWER_REGION_BLOCKED", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.AnswerRegionBlocked != want {
			t.Errorf("FEED_GO_ANSWER_REGION_BLOCKED=%q -> %v, want %v", in, c.AnswerRegionBlocked, want)
		}
	}
}

// FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE is off unless set (a failed feed call is then handed back
// to the app), and is its own: FEED_GO_SERVE_INFINITE and FEED_GO_ANSWER_REGION_BLOCKED do not turn
// it on, nor it them.
func TestLoadInfiniteAnswerFeedUnavailableDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteAnswerFeedUnavailable != want {
			t.Errorf("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE=%q -> %v, want %v", in, c.InfiniteAnswerFeedUnavailable, want)
		}
	}
	t.Setenv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", "")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	t.Setenv("FEED_GO_ANSWER_REGION_BLOCKED", "true")
	if c, err := Load(); err != nil || c.InfiniteAnswerFeedUnavailable || !c.ServeInfinite || !c.AnswerRegionBlocked {
		t.Fatalf("the other switches alone: answer=%v ServeInfinite=%v AnswerRegionBlocked=%v err=%v, want false, true, true",
			c.InfiniteAnswerFeedUnavailable, c.ServeInfinite, c.AnswerRegionBlocked, err)
	}
	t.Setenv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "")
	t.Setenv("FEED_GO_ANSWER_REGION_BLOCKED", "")
	if c, err := Load(); err != nil || !c.InfiniteAnswerFeedUnavailable || c.ServeInfinite || c.AnswerRegionBlocked {
		t.Fatalf("the switch alone: answer=%v ServeInfinite=%v AnswerRegionBlocked=%v err=%v, want true, false, false",
			c.InfiniteAnswerFeedUnavailable, c.ServeInfinite, c.AnswerRegionBlocked, err)
	}
}

// The three hand-back switches of this batch are each off unless set, and each its own: setting one
// turns on neither of the others, nor FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE (the no-time switch
// needs it on to change anything, but does not imply it).
func TestLoadHandBackSwitchesDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	names := []string{
		"FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME",
		"FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR",
		"FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS",
		"FEED_GO_INFINITE_ANSWER_FEED_REFUSED",
		"FEED_GO_INFINITE_SERVE_USERNAME_MISS",
		"FEED_GO_INFINITE_ANSWER_INPUT_SORT",
		"FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT",
		"FEED_GO_INFINITE_SERVE_CREDENTIAL",
		"FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS",
		"FEED_GO_GETALL_SERVE_CREDENTIAL",
		"FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY",
		"FEED_GO_INFINITE_SERVE_OAUTH_KEY",
	}
	read := func(c *Config) []bool {
		return []bool{c.InfiniteAnswerFeedUnavailableNoTime, c.InfiniteServeCollectionContributor, c.V1ImagesIgnoreUnknownKeys,
			c.InfiniteAnswerFeedRefused, c.InfiniteServeUsernameMiss, c.InfiniteAnswerInputSort,
			c.InfiniteServeIncludeMetaSelect, c.InfiniteServeCredential, c.InfiniteServeCredentialPaths,
			c.GetAllServeCredential, c.InfiniteAnswerUnknownKey, c.InfiniteServeOAuthKey}
	}
	for _, n := range names {
		t.Setenv(n, "")
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		for i, n := range names {
			t.Setenv(n, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			for j, got := range read(c) {
				if w := want && i == j; got != w {
					t.Errorf("%s=%q: %s -> %v, want %v", n, in, names[j], got, w)
				}
			}
			if c.InfiniteAnswerFeedUnavailable {
				t.Errorf("%s=%q turned on FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", n, in)
			}
			t.Setenv(n, "")
		}
	}
}

// FEED_GO_SERVE_CRAWLERS is off unless set true, and turns on nothing else.
func TestLoadServeCrawlersDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_CRAWLERS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeCrawlers != want {
			t.Errorf("FEED_GO_SERVE_CRAWLERS=%q -> %v, want %v", in, c.ServeCrawlers, want)
		}
		if c.ServeInfinite || c.ServeModelGetAll || c.AnswerRegionBlocked {
			t.Errorf("FEED_GO_SERVE_CRAWLERS=%q turned on infinite=%v getAll=%v regionBlocked=%v", in, c.ServeInfinite, c.ServeModelGetAll, c.AnswerRegionBlocked)
		}
	}
}

// FEED_GO_NODE_TIMEOUT_PARITY is off unless set, and is its own: it turns on neither
// FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE nor the no-time switch, and they do not turn it on. It does
// not change the request budget it overrides on its two routes.
func TestLoadNodeTimeoutParityDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_NODE_TIMEOUT_PARITY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.NodeTimeoutParity != want {
			t.Errorf("FEED_GO_NODE_TIMEOUT_PARITY=%q -> %v, want %v", in, c.NodeTimeoutParity, want)
		}
		if c.InfiniteAnswerFeedUnavailable || c.InfiniteAnswerFeedUnavailableNoTime {
			t.Errorf("FEED_GO_NODE_TIMEOUT_PARITY=%q turned on answer=%v noTime=%v", in, c.InfiniteAnswerFeedUnavailable, c.InfiniteAnswerFeedUnavailableNoTime)
		}
		if c.RequestBudget != 6*time.Second {
			t.Errorf("FEED_GO_NODE_TIMEOUT_PARITY=%q: RequestBudget %v, want 6s", in, c.RequestBudget)
		}
	}
	t.Setenv("FEED_GO_NODE_TIMEOUT_PARITY", "")
	// FEED_GO_NODE_PARITY_LONG_IN_FLIGHT: 4 unless set to a positive number.
	for in, want := range map[string]int{"": 4, "0": 4, "-2": 4, "junk": 4, "1": 1, "9": 9} {
		t.Setenv("FEED_GO_NODE_PARITY_LONG_IN_FLIGHT", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.NodeParityLongInFlight != want {
			t.Errorf("FEED_GO_NODE_PARITY_LONG_IN_FLIGHT=%q -> %d, want %d", in, c.NodeParityLongInFlight, want)
		}
	}
	t.Setenv("FEED_GO_NODE_PARITY_LONG_IN_FLIGHT", "")
	t.Setenv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", "true")
	t.Setenv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME", "true")
	if c, err := Load(); err != nil || c.NodeTimeoutParity {
		t.Fatalf("the answer switches alone: parity=%v err=%v, want false", c.NodeTimeoutParity, err)
	}
}

// FEED_GO_V1_NODE_TIMEOUT_PARITY is off unless set, and is its own: FEED_GO_NODE_TIMEOUT_PARITY does
// not turn it on, nor it that, and it does not change the request budget it overrides on its routes.
func TestLoadV1NodeTimeoutParityDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_NODE_TIMEOUT_PARITY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.V1NodeTimeoutParity != want {
			t.Errorf("FEED_GO_V1_NODE_TIMEOUT_PARITY=%q -> %v, want %v", in, c.V1NodeTimeoutParity, want)
		}
		if c.NodeTimeoutParity {
			t.Errorf("FEED_GO_V1_NODE_TIMEOUT_PARITY=%q turned on FEED_GO_NODE_TIMEOUT_PARITY", in)
		}
		if c.RequestBudget != 6*time.Second {
			t.Errorf("FEED_GO_V1_NODE_TIMEOUT_PARITY=%q: RequestBudget %v, want 6s", in, c.RequestBudget)
		}
	}
	t.Setenv("FEED_GO_V1_NODE_TIMEOUT_PARITY", "")
	t.Setenv("FEED_GO_NODE_TIMEOUT_PARITY", "true")
	if c, err := Load(); err != nil || c.V1NodeTimeoutParity {
		t.Fatalf("FEED_GO_NODE_TIMEOUT_PARITY alone: v1 parity=%v err=%v, want false", c.V1NodeTimeoutParity, err)
	}
}

// The publishedOnly port's switch is off unless set, and is its own: FEED_GO_SERVE_INFINITE does not
// turn it on, and it does not turn on FEED_GO_SERVE_INFINITE.
func TestLoadInfinitePublishedOnlyPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeInputPublishedOnly != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY=%q -> %v, want %v", in, c.InfiniteServeInputPublishedOnly, want)
		}
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY", "")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if c, err := Load(); err != nil || c.InfiniteServeInputPublishedOnly || !c.ServeInfinite {
		t.Fatalf("FEED_GO_SERVE_INFINITE=true alone: port=%v ServeInfinite=%v err=%v, want false, true", c.InfiniteServeInputPublishedOnly, c.ServeInfinite, err)
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "")
	if c, err := Load(); err != nil || !c.InfiniteServeInputPublishedOnly || c.ServeInfinite {
		t.Fatalf("the port's switch alone: port=%v ServeInfinite=%v err=%v, want true, false", c.InfiniteServeInputPublishedOnly, c.ServeInfinite, err)
	}
}

// Each image.getInfinite input port below is off unless set, and is its own: FEED_GO_SERVE_INFINITE
// does not turn it on, it does not turn on FEED_GO_SERVE_INFINITE, and it turns on no other port.
func TestLoadInfiniteInputPortsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	ports := map[string]func(*Config) bool{
		"FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED":      func(c *Config) bool { return c.InfiniteServeInputNotPublished },
		"FEED_GO_INFINITE_SERVE_INPUT_SCHEDULED":          func(c *Config) bool { return c.InfiniteServeInputScheduled },
		"FEED_GO_INFINITE_SERVE_INPUT_JUMP_TO":            func(c *Config) bool { return c.InfiniteServeInputJumpTo },
		"FEED_GO_INFINITE_SERVE_INPUT_INCLUDE_BASE_MODEL": func(c *Config) bool { return c.InfiniteServeInputIncludeBaseModel },
		"FEED_GO_INFINITE_SERVE_INPUT_HIDDEN":             func(c *Config) bool { return c.InfiniteServeInputHidden },
		"FEED_GO_INFINITE_SERVE_INPUT_IMAGE_ID":           func(c *Config) bool { return c.InfiniteServeInputImageID },
		"FEED_GO_INFINITE_SERVE_INPUT_UNKNOWN_KEY":        func(c *Config) bool { return c.InfiniteServeInputUnknownKey },
		"FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR":        func(c *Config) bool { return c.InfiniteServeInputNextCursor },
		"FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS":          func(c *Config) bool { return c.InfiniteServeInputWithTags },
		"FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS":        func(c *Config) bool { return c.InfiniteServeInputClientKeys },
		"FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB":            func(c *Config) bool { return c.InfiniteServeOwnMediaTab },
		"FEED_GO_INFINITE_NULL_PARITY":                    func(c *Config) bool { return c.InfiniteNullParity },
	}
	if len(ports) != 12 {
		t.Fatalf("%d ports, want 12", len(ports))
	}
	for name, get := range ports {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			t.Setenv(name, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if get(c) != want {
				t.Errorf("%s=%q -> %v, want %v", name, in, get(c), want)
			}
			if c.ServeInfinite {
				t.Errorf("%s=%q turned on FEED_GO_SERVE_INFINITE", name, in)
			}
			for other, otherGet := range ports {
				if other != name && otherGet(c) {
					t.Errorf("%s=%q turned on %s", name, in, other)
				}
			}
		}
		t.Setenv(name, "")
	}
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	c, err := Load()
	if err != nil || !c.ServeInfinite {
		t.Fatalf("FEED_GO_SERVE_INFINITE=true: ServeInfinite=%v err=%v", c.ServeInfinite, err)
	}
	for name, get := range ports {
		if get(c) {
			t.Errorf("FEED_GO_SERVE_INFINITE=true alone turned on %s", name)
		}
	}
}

// The postIds port's switch is off unless set, and is its own: FEED_GO_SERVE_INFINITE does not turn
// it on, and it does not turn on FEED_GO_SERVE_INFINITE.
func TestLoadInfinitePostIDsPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_POST_IDS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeInputPostIDs != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_INPUT_POST_IDS=%q -> %v, want %v", in, c.InfiniteServeInputPostIDs, want)
		}
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_POST_IDS", "")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if c, err := Load(); err != nil || c.InfiniteServeInputPostIDs || !c.ServeInfinite {
		t.Fatalf("FEED_GO_SERVE_INFINITE=true alone: port=%v ServeInfinite=%v err=%v, want false, true", c.InfiniteServeInputPostIDs, c.ServeInfinite, err)
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_POST_IDS", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "")
	if c, err := Load(); err != nil || !c.InfiniteServeInputPostIDs || c.ServeInfinite {
		t.Fatalf("the port's switch alone: port=%v ServeInfinite=%v err=%v, want true, false", c.InfiniteServeInputPostIDs, c.ServeInfinite, err)
	}
}

// The hubId port's switch is off unless set, and is its own: FEED_GO_SERVE_INFINITE does not turn it
// on, and it does not turn on FEED_GO_SERVE_INFINITE.
func TestLoadInfiniteHubIDPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_HUB_ID", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeInputHubID != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_INPUT_HUB_ID=%q -> %v, want %v", in, c.InfiniteServeInputHubID, want)
		}
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_HUB_ID", "")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if c, err := Load(); err != nil || c.InfiniteServeInputHubID || !c.ServeInfinite {
		t.Fatalf("FEED_GO_SERVE_INFINITE=true alone: port=%v ServeInfinite=%v err=%v, want false, true", c.InfiniteServeInputHubID, c.ServeInfinite, err)
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_INPUT_HUB_ID", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "")
	if c, err := Load(); err != nil || !c.InfiniteServeInputHubID || c.ServeInfinite {
		t.Fatalf("the port's switch alone: port=%v ServeInfinite=%v err=%v, want true, false", c.InfiniteServeInputHubID, c.ServeInfinite, err)
	}
}

// FEED_GO_INFINITE_SERVE_JUDGE_SCORE and FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED are off unless set,
// each its own switch: neither turns the other (or FEED_GO_SERVE_INFINITE) on.
func TestLoadInfiniteJudgeScoreAndHatTurfPortsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := func(c *Config) [3]bool {
		return [3]bool{c.InfiniteServeJudgeScore, c.InfiniteServeHatTurfIgnored, c.ServeInfinite}
	}
	for _, c := range []struct {
		judge, hat string
		want       [3]bool
	}{
		{"", "", [3]bool{false, false, false}},
		{"false", "junk", [3]bool{false, false, false}},
		{"true", "", [3]bool{true, false, false}},
		{"", "1", [3]bool{false, true, false}},
		{"1", "true", [3]bool{true, true, false}},
	} {
		t.Setenv("FEED_GO_INFINITE_SERVE_JUDGE_SCORE", c.judge)
		t.Setenv("FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED", c.hat)
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if got := read(cfg); got != c.want {
			t.Errorf("JUDGE_SCORE=%q HAT_TURF_IGNORED=%q -> %v, want %v", c.judge, c.hat, got, c.want)
		}
	}
}

// FEED_GO_INFINITE_SERVE_HAT_TURF is off unless set, and is its own switch: it does not turn on
// FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED (its companion) or FEED_GO_SERVE_INFINITE, nor they it.
func TestLoadInfiniteHatTurfPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_INFINITE_SERVE_HAT_TURF", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.InfiniteServeHatTurf != want {
			t.Errorf("FEED_GO_INFINITE_SERVE_HAT_TURF=%q -> %v, want %v", in, c.InfiniteServeHatTurf, want)
		}
		if c.InfiniteServeHatTurfIgnored || c.ServeInfinite {
			t.Errorf("FEED_GO_INFINITE_SERVE_HAT_TURF=%q turned on ignored=%v serveInfinite=%v", in, c.InfiniteServeHatTurfIgnored, c.ServeInfinite)
		}
	}
	t.Setenv("FEED_GO_INFINITE_SERVE_HAT_TURF", "")
	t.Setenv("FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED", "true")
	t.Setenv("FEED_GO_SERVE_INFINITE", "true")
	if c, err := Load(); err != nil || c.InfiniteServeHatTurf {
		t.Fatalf("the companion switches alone: hatTurf=%v err=%v, want false", c.InfiniteServeHatTurf, err)
	}
}

// FEED_GO_V1_IMAGES_SERVE_IMAGE_ID and FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY are off unless set, each its
// own switch: neither turns the other on.
func TestLoadV1ImagesLegacyShapesDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_IMAGES_SERVE_IMAGE_ID", in)
		t.Setenv("FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY", "")
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.V1ImagesServeImageID != want || c.V1ImagesServeModelOnly {
			t.Errorf("FEED_GO_V1_IMAGES_SERVE_IMAGE_ID=%q -> image id %v, model only %v; want %v, false", in, c.V1ImagesServeImageID, c.V1ImagesServeModelOnly, want)
		}
		t.Setenv("FEED_GO_V1_IMAGES_SERVE_IMAGE_ID", "")
		t.Setenv("FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY", in)
		if c, err = Load(); err != nil {
			t.Fatal(err)
		}
		if c.V1ImagesServeModelOnly != want || c.V1ImagesServeImageID {
			t.Errorf("FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY=%q -> model only %v, image id %v; want %v, false", in, c.V1ImagesServeModelOnly, c.V1ImagesServeImageID, want)
		}
	}
}

// FEED_GO_V1_IMAGES_SERVE_TAGS, _BASE_MODELS and _WITH_TAGS are off unless set, each its own switch:
// setting one turns on exactly that one.
func TestLoadV1ImagesFilterShapesDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	keys := []string{"FEED_GO_V1_IMAGES_SERVE_TAGS", "FEED_GO_V1_IMAGES_SERVE_BASE_MODELS", "FEED_GO_V1_IMAGES_SERVE_WITH_TAGS"}
	read := func(c *Config) [3]bool {
		return [3]bool{c.V1ImagesServeTags, c.V1ImagesServeBaseModels, c.V1ImagesServeWithTags}
	}
	for i, key := range keys {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, k := range keys {
				t.Setenv(k, "")
			}
			t.Setenv(key, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			var wantAll [3]bool
			wantAll[i] = want
			if got := read(c); got != wantAll {
				t.Errorf("%s=%q -> [tags baseModels withTags] = %v, want %v", key, in, got, wantAll)
			}
		}
	}
}

// The /api/v1/images input ports (FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS, _SERVE_UNMAPPED_SORTS,
// _SERVE_HOT_AS_REACTIONS, _ANSWER_REPEATED_KEY, _ANSWER_INPUT_BOOL, _ANSWER_SORT, _ANSWER_BASE_MODELS)
// are off unless set,
// each its own switch: setting one turns on exactly that one.
func TestLoadV1ImagesInputPortsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	keys := []string{
		"FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS", "FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS",
		"FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS",
		"FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY", "FEED_GO_V1_IMAGES_ANSWER_INPUT_BOOL",
		"FEED_GO_V1_IMAGES_ANSWER_SORT", "FEED_GO_V1_IMAGES_ANSWER_BASE_MODELS",
	}
	read := func(c *Config) [7]bool {
		return [7]bool{
			c.V1ImagesServeRepeatedFilters, c.V1ImagesServeUnmappedSorts, c.V1ImagesServeHotAsReactions,
			c.V1ImagesAnswerRepeatedKey, c.V1ImagesAnswerInputBool, c.V1ImagesAnswerSort, c.V1ImagesAnswerBaseModels,
		}
	}
	for i, key := range keys {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, k := range keys {
				t.Setenv(k, "")
			}
			t.Setenv(key, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			var wantAll [7]bool
			wantAll[i] = want
			if got := read(c); got != wantAll {
				t.Errorf("%s=%q -> %v, want %v", key, in, got, wantAll)
			}
		}
	}
}

// TRPC_WRITE_DEVALUE is read as the main app reads it (`=== 'true'`): only the exact string turns it
// on, and unset is off.
func TestLoadWriteDevalue(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, c := range []struct {
		in   string
		want bool
	}{{"", false}, {"false", false}, {"1", false}, {"TRUE", false}, {"true ", false}, {"on", false}, {"true", true}} {
		in, want := c.in, c.want
		t.Setenv("TRPC_WRITE_DEVALUE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.WriteDevalue != want {
			t.Errorf("TRPC_WRITE_DEVALUE=%q -> %v, want %v", in, c.WriteDevalue, want)
		}
	}
}

// FEED_GO_BEARER_AUTH is off by default; its two secrets are read only when it is on.
func TestLoadBearerAuth(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("NEXTAUTH_SECRET", "salt-value")
	t.Setenv("ORCHESTRATOR_SERVICE_TOKEN", "service-value")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_BEARER_AUTH", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		wantSecret, wantToken := "", ""
		if want {
			wantSecret, wantToken = "salt-value", "service-value"
		}
		if c.BearerAuth != want || c.APIKeySecret != wantSecret || c.OrchestratorServiceToken != wantToken {
			t.Errorf("FEED_GO_BEARER_AUTH=%q -> %v, secret set %v, token set %v; want %v, %v, %v", in, c.BearerAuth,
				c.APIKeySecret != "", c.OrchestratorServiceToken != "", want, wantSecret != "", wantToken != "")
		}
	}
}

// FEED_GO_BEARER_KEY_HASH_REQUIRED is off by default.
func TestLoadBearerKeyHashRequired(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_BEARER_KEY_HASH_REQUIRED", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.BearerKeyHashRequired != want {
			t.Errorf("FEED_GO_BEARER_KEY_HASH_REQUIRED=%q -> %v, want %v", in, c.BearerKeyHashRequired, want)
		}
	}
}

// FEED_GO_BEARER_KEY_MISS_FILL is off by default, and Load refuses it on without the key resolver or
// without the primary open (the miss computation plus a primary-reading write-back cache).
func TestLoadBearerKeyMissFill(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("DATABASE_URL", "x://primary")
	t.Setenv("FEED_GO_BEARER_KEY_MISS_FILL", "")
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
	t.Setenv("FEED_GO_COMPUTE_MISSES", "true")
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "model-data")
	if c, err := Load(); err != nil || c.BearerKeyMissFill {
		t.Fatalf("default: %v, %v; want off", c.BearerKeyMissFill, err)
	}
	t.Setenv("FEED_GO_BEARER_KEY_MISS_FILL", "true")
	if c, err := Load(); err != nil || !c.BearerKeyMissFill || c.BearerKeyMissFillConcurrency != 0 {
		t.Fatalf("on with the resolver and the primary: %v, %v; want on, the default cap (0)", c, err)
	}
	// FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY: read as set; junk or negative is the default (0).
	for v, want := range map[string]int{"3": 3, "-1": 0, "x": 0} {
		t.Setenv("FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY", v)
		if c, err := Load(); err != nil || c.BearerKeyMissFillConcurrency != want {
			t.Fatalf("FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY=%s: %v, %v; want %d", v, c, err, want)
		}
	}
	t.Setenv("FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY", "")
	for _, c := range []struct{ k, v, want string }{
		{"FEED_GO_BEARER_AUTH", "false", "without FEED_GO_BEARER_AUTH"},
		{"FEED_GO_COMPUTE_MISSES", "false", "without the primary database open"},
		{"FEED_GO_CACHE_WRITEBACK", "metrics,tag-ids", "without the primary database open"},
	} {
		t.Run(c.k, func(t *testing.T) {
			t.Setenv(c.k, c.v)
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_BEARER_KEY_MISS_FILL is on "+c.want) {
				t.Fatalf("%s=%s: %v, want the %q error", c.k, c.v, err, c.want)
			}
		})
	}
}

// SESSION_REVOCATION_CACHE is a default-on switch (isEnvSwitchOn): only off/0/false, any case and
// surrounding whitespace, turn it off; unset, empty and unknown values keep it on. The cases are the
// package's own env-switch.test.ts.
func TestLoadRevocationMarkerCacheSwitch(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	off := []string{"off", "OFF", "Off", "0", "false", "FALSE", "False", " off ", "\tfalse\n"}
	on := []string{"", " ", "on", "true", "1", "no", "offf", "disabled", "00", "false!"}
	for _, in := range append(off, on...) {
		t.Setenv("SESSION_REVOCATION_CACHE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		want := true
		for _, o := range off {
			if in == o {
				want = false
			}
		}
		if c.RevocationMarkerCache != want {
			t.Errorf("SESSION_REVOCATION_CACHE=%q -> %v, want %v", in, c.RevocationMarkerCache, want)
		}
	}
}

func TestLoadModerationAccountID(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]int{"9131": 9131, "": 0, "-4": 0, "abc": 0} {
		t.Setenv("CIVITAI_MODERATION_USER_ID", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ModerationAccountID != want {
			t.Errorf("CIVITAI_MODERATION_USER_ID=%q -> %d, want %d", in, c.ModerationAccountID, want)
		}
	}
}

func TestLoadServingLimits(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	cases := []struct {
		budget, concurrency, jwks, stale string
		wantBudget                       time.Duration
		wantConcurrency                  int
		wantJWKS, wantStale              time.Duration
	}{
		{"", "", "", "", 6 * time.Second, 4, 10 * time.Minute, 30 * time.Minute},
		// The staleness default follows the refresh interval (3 ×); an explicit value wins.
		{"2500", "12", "30000", "", 2500 * time.Millisecond, 12, 30 * time.Second, 90 * time.Second},
		{"", "", "", "120000", 6 * time.Second, 4, 10 * time.Minute, 2 * time.Minute},
		// Zero, negative or junk is the default, never an unbounded or zero budget.
		{"0", "0", "0", "0", 6 * time.Second, 4, 10 * time.Minute, 30 * time.Minute},
		{"-1", "-3", "junk", "-5", 6 * time.Second, 4, 10 * time.Minute, 30 * time.Minute},
	}
	for _, c := range cases {
		t.Setenv("FEED_GO_REQUEST_BUDGET_MS", c.budget)
		t.Setenv("FEED_GO_COMPLETION_CONCURRENCY", c.concurrency)
		t.Setenv("FEED_GO_JWKS_REFRESH_MS", c.jwks)
		t.Setenv("FEED_GO_JWKS_MAX_STALENESS_MS", c.stale)
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.JWKSMaxStaleness != c.wantStale {
			t.Errorf("jwks=%q stale=%q -> staleness %v, want %v", c.jwks, c.stale, cfg.JWKSMaxStaleness, c.wantStale)
		}
		if cfg.RequestBudget != c.wantBudget || cfg.CompletionConcurrency != c.wantConcurrency || cfg.JWKSRefresh != c.wantJWKS {
			t.Errorf("budget=%q concurrency=%q jwks=%q -> %v %d %v, want %v %d %v", c.budget, c.concurrency, c.jwks,
				cfg.RequestBudget, cfg.CompletionConcurrency, cfg.JWKSRefresh, c.wantBudget, c.wantConcurrency, c.wantJWKS)
		}
	}
}

// FEED_GO_SHUTDOWN_DELAY_MS: unset, negative or junk is the 10 s default; 0 is an explicit "no wait".
func TestLoadShutdownDelay(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]time.Duration{
		"": 10 * time.Second, "junk": 10 * time.Second, "-1": 10 * time.Second,
		"0": 0, "2500": 2500 * time.Millisecond, "30000": 30 * time.Second,
	} {
		t.Setenv("FEED_GO_SHUTDOWN_DELAY_MS", in)
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.ShutdownDelay != want {
			t.Errorf("FEED_GO_SHUTDOWN_DELAY_MS=%q -> %v, want %v", in, cfg.ShutdownDelay, want)
		}
	}
}

// FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS is off unless set to a true value, and is its own switch:
// FEED_GO_COMPUTE_MISSES on does not turn it on.
func TestLoadComputeImageResourcesMiss(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_COMPUTE_MISSES", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "0": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ComputeImageResourcesMiss != want || !c.ComputeMisses {
			t.Errorf("FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS=%q -> %v (compute misses %v), want %v", in, c.ComputeImageResourcesMiss, c.ComputeMisses, want)
		}
	}
}

// The miss computation is on by default, write-back (no cache) and the frame negative-cache mirror
// off; a write-back of a cache whose lookup reads the primary needs DATABASE_URL, which is read only
// then.
func TestLoadCacheMissSettings(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, k := range []string{"FEED_GO_COMPUTE_MISSES", "FEED_GO_CACHE_WRITEBACK", "FEED_GO_FRAME_CACHE_NEGATIVE", "DATABASE_URL",
		"FEED_GO_CACHE_WRITE_LOG_PER_MIN"} {
		t.Setenv(k, "")
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !c.ComputeMisses || c.CacheWriteBack.Any() || c.FrameCacheNegative || c.PrimaryDatabaseURL != "" ||
		c.CacheWriteLogPerMinute != 0 {
		t.Fatalf("defaults: compute %v, writeback %v, frame negative %v, primary %q, write log %d; want true, none, false, unset, 0",
			c.ComputeMisses, c.CacheWriteBack, c.FrameCacheNegative, c.PrimaryDatabaseURL, c.CacheWriteLogPerMinute)
	}
	t.Setenv("DATABASE_URL", "x://primary")
	if c, _ = Load(); c.PrimaryDatabaseURL != "" {
		t.Fatalf("primary %q read with write-back off", c.PrimaryDatabaseURL)
	}

	t.Setenv("FEED_GO_CACHE_WRITEBACK", strings.Join(hydrate.WriteCaches, ","))
	t.Setenv("DATABASE_URL", "")
	if _, err := Load(); err == nil {
		t.Fatal("write-back without DATABASE_URL loaded")
	}
	t.Setenv("DATABASE_URL", "x://primary")
	t.Setenv("FEED_GO_COMPUTE_MISSES", "false")
	t.Setenv("FEED_GO_FRAME_CACHE_NEGATIVE", "true")
	t.Setenv("FEED_GO_CACHE_WRITE_LOG_PER_MIN", "5")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if c.ComputeMisses || len(c.CacheWriteBack.Names()) != len(hydrate.WriteCaches) || !c.FrameCacheNegative ||
		c.PrimaryDatabaseURL != "x://primary" || c.CacheWriteLogPerMinute != 5 {
		t.Fatalf("set: compute %v, writeback %v, frame negative %v, primary %q, write log %d", c.ComputeMisses, c.CacheWriteBack,
			c.FrameCacheNegative, c.PrimaryDatabaseURL, c.CacheWriteLogPerMinute)
	}
}

// FEED_GO_CACHE_WRITEBACK's forms (hydrate.ParseWriteBack through Load): empty is none; a list
// writes exactly the caches it names, case and spacing ignored; a name that is not a written cache
// fails Load — a typo, the never-written image meta, and every value of the old bool form (true,
// false, 1, 0, yes, no, on, off), which is no longer accepted. Only a listed cache whose lookup reads
// the primary (the frame, event-decoration, version-images and model-data lookups) reads
// DATABASE_URL, and only it fails without one.
//
// Fails on: re-accepting the bool form (e.g. true as every cache or false as none), ignoring unknown
// names instead of failing, ignoring case/space, reading DATABASE_URL for every list, or requiring it
// for a replica-only list.
func TestLoadCacheWriteBackForms(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("DATABASE_URL", "x://primary")
	all := strings.Join(hydrate.WriteCaches, ",")
	for _, c := range []struct {
		raw     string
		want    string // the sorted names, comma-joined
		primary bool
	}{
		{"", "", false},
		{" , ", "", false},
		{"metrics", "metrics", false},
		{" Tag-IDs , metrics,,", "metrics,tag-ids", false},
		{"user-cosmetics,model-tags,official-models", "model-tags,official-models,user-cosmetics", false},
		{"image-frames", "image-frames", true},
		{"event-decorations", "event-decorations", true},
		{"model-frames", "model-frames", true},
		{"model-decorations", "model-decorations", true},
		{"version-images", "version-images", true},
		{"metrics,model-data", "metrics,model-data", true},
		{"gallery-settings", "gallery-settings", true},
		{all, sortedJoin(hydrate.WriteCaches), true},
	} {
		t.Setenv("FEED_GO_CACHE_WRITEBACK", c.raw)
		cfg, err := Load()
		if err != nil {
			t.Fatalf("%q: %v", c.raw, err)
		}
		if got := strings.Join(cfg.CacheWriteBack.Names(), ","); got != c.want {
			t.Errorf("%q = %q, want %q", c.raw, got, c.want)
		}
		if got := cfg.PrimaryDatabaseURL != ""; got != c.primary {
			t.Errorf("%q: primary read %v, want %v", c.raw, got, c.primary)
		}
	}
	for _, bad := range []string{"true", "TRUE", "false", "1", "0", "yes", " no ", "on", "off", "metric", "metrics,frames",
		"metrics,true", "image-meta", "all", "metrics;tag-ids"} {
		t.Setenv("FEED_GO_CACHE_WRITEBACK", bad)
		if cfg, err := Load(); err == nil {
			t.Errorf("%q loaded (%v), want an unknown-cache error", bad, cfg.CacheWriteBack)
		} else if !strings.Contains(err.Error(), "FEED_GO_CACHE_WRITEBACK: unknown cache") {
			t.Errorf("%q: error %q, want the unknown-cache error", bad, err)
		}
	}
	// No DATABASE_URL: a list that reads only the replica loads; one with a primary reader does not.
	t.Setenv("DATABASE_URL", "")
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "metrics,tag-ids,user-cosmetics,model-tags,official-models")
	if _, err := Load(); err != nil {
		t.Fatalf("replica-only list without DATABASE_URL: %v", err)
	}
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "metrics,version-images")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "version-images") {
		t.Fatalf("version-images without DATABASE_URL: %v, want an error naming it", err)
	}
	// The gallery settings' creator hidden users are a primary read (getCreatorGalleryHiddenUserIds fresh).
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "gallery-settings")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "gallery-settings") {
		t.Fatalf("gallery-settings without DATABASE_URL: %v, want an error naming it", err)
	}
}

func sortedJoin(names []string) string {
	s := slices.Clone(names)
	slices.Sort(s)
	return strings.Join(s, ",")
}

// The ClickHouse reader is configured only from feed-go's own variables: the miss computation on and
// both FEED_GO_CLICKHOUSE_HOST and FEED_GO_CLICKHOUSE_USERNAME set (Node's shouldConnect over those).
// The app's own CLICKHOUSE_HOST / CLICKHOUSE_USERNAME / CLICKHOUSE_PASSWORD, which the shared app
// config carries into this service's environment with the app's read-write login, never configure
// it, alone or alongside. Its timeout defaults to 2 s and is held to half the request budget; its
// read cap defaults to 4.
func TestLoadClickHouse(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, k := range []string{"FEED_GO_COMPUTE_MISSES", "FEED_GO_CLICKHOUSE_TIMEOUT_MS", "FEED_GO_CLICKHOUSE_MAX_IN_FLIGHT",
		"FEED_GO_REQUEST_BUDGET_MS", "CLICKHOUSE_HOST", "CLICKHOUSE_USERNAME", "CLICKHOUSE_PASSWORD",
		"FEED_GO_CLICKHOUSE_HOST", "FEED_GO_CLICKHOUSE_USERNAME", "FEED_GO_CLICKHOUSE_PASSWORD"} {
		t.Setenv(k, "")
	}
	load := func() *Config {
		t.Helper()
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	if c := load(); c.ClickHouseURL != "" || c.ClickHouseTimeout != 2*time.Second || c.ClickHouseMaxInFlight != 4 {
		t.Fatalf("defaults: url %q timeout %v cap %d; want unset, 2s, 4", c.ClickHouseURL, c.ClickHouseTimeout, c.ClickHouseMaxInFlight)
	}
	// The app's variables alone: no reader.
	t.Setenv("CLICKHOUSE_HOST", "https://app-ch.example.test:8443")
	t.Setenv("CLICKHOUSE_USERNAME", "app-writer")
	t.Setenv("CLICKHOUSE_PASSWORD", "app-pw")
	if c := load(); c.ClickHouseURL != "" || c.ClickHouseUsername != "" || c.ClickHousePassword != "" {
		t.Fatalf("app variables only: %q %q %q, want no reader (the app's login is never used)", c.ClickHouseURL, c.ClickHouseUsername, c.ClickHousePassword)
	}
	t.Setenv("FEED_GO_CLICKHOUSE_HOST", "https://ch.example.test:8443")
	if c := load(); c.ClickHouseURL != "" {
		t.Fatalf("host without username (the app's username set): url %q, want unset", c.ClickHouseURL)
	}
	t.Setenv("FEED_GO_CLICKHOUSE_USERNAME", "feed-go-reader")
	if c := load(); c.ClickHouseURL != "https://ch.example.test:8443" || c.ClickHouseUsername != "feed-go-reader" || c.ClickHousePassword != "" {
		t.Fatalf("own host and username, no own password: %q %q %q; want the app's password not taken", c.ClickHouseURL, c.ClickHouseUsername, c.ClickHousePassword)
	}
	t.Setenv("FEED_GO_CLICKHOUSE_PASSWORD", "feed-go-pw")
	if c := load(); c.ClickHouseURL != "https://ch.example.test:8443" || c.ClickHouseUsername != "feed-go-reader" || c.ClickHousePassword != "feed-go-pw" {
		t.Fatalf("set: %q %q %q", c.ClickHouseURL, c.ClickHouseUsername, c.ClickHousePassword)
	}
	t.Setenv("FEED_GO_COMPUTE_MISSES", "false")
	if c := load(); c.ClickHouseURL != "" {
		t.Fatalf("compute off: url %q, want unset", c.ClickHouseURL)
	}
	t.Setenv("FEED_GO_CLICKHOUSE_TIMEOUT_MS", "900")
	t.Setenv("FEED_GO_CLICKHOUSE_MAX_IN_FLIGHT", "7")
	if c := load(); c.ClickHouseTimeout != 900*time.Millisecond || c.ClickHouseMaxInFlight != 7 {
		t.Fatalf("explicit: %v %d, want 900ms 7", c.ClickHouseTimeout, c.ClickHouseMaxInFlight)
	}
	t.Setenv("FEED_GO_CLICKHOUSE_TIMEOUT_MS", "5000")
	t.Setenv("FEED_GO_REQUEST_BUDGET_MS", "3000")
	if c := load(); c.ClickHouseTimeout != 1500*time.Millisecond {
		t.Fatalf("past half the budget: %v, want 1.5s", c.ClickHouseTimeout)
	}
}

// The dedicated entity-metrics reader is configured from CLICKHOUSE_METRICS_* only (the Node app's
// names): the miss computation on and both its host and username set. Its password is its own: unset
// stays empty, never feed-go's or the app's. Its request timeout defaults to 10 s. FLIPT_* are read
// with or without it (FLIPT_ENVIRONMENT defaulting to civitai-app): model.getAll reads a flag too.
func TestLoadMetricsClickHouse(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, k := range []string{"FEED_GO_COMPUTE_MISSES", "CLICKHOUSE_METRICS_HOST", "CLICKHOUSE_METRICS_USERNAME", "CLICKHOUSE_METRICS_PASSWORD",
		"CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS", "FLIPT_URL", "FLIPT_FETCHER_SECRET", "FLIPT_ENVIRONMENT", "FLIPT_DEPLOYMENT_ID"} {
		t.Setenv(k, "")
	}
	// Every other login set, so a fall-through to any of them shows.
	t.Setenv("CLICKHOUSE_HOST", "https://app-ch.example.test:8443")
	t.Setenv("CLICKHOUSE_USERNAME", "app-writer")
	t.Setenv("CLICKHOUSE_PASSWORD", "app-pw")
	t.Setenv("FEED_GO_CLICKHOUSE_HOST", "https://ch.example.test:8443")
	t.Setenv("FEED_GO_CLICKHOUSE_USERNAME", "feed-go-reader")
	t.Setenv("FEED_GO_CLICKHOUSE_PASSWORD", "feed-go-pw")
	t.Setenv("FLIPT_URL", "http://flipt.example.test")
	t.Setenv("FLIPT_FETCHER_SECRET", "flipt-tok")
	load := func() *Config {
		t.Helper()
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	if c := load(); c.MetricsClickHouseURL != "" || c.MetricsClickHouseUsername != "" || c.FliptURL != "http://flipt.example.test" ||
		c.FliptClientToken != "flipt-tok" || c.FliptEnvironment != "civitai-app" || c.FliptDeploymentID != "" ||
		c.MetricsClickHouseRequestTimeout != 10*time.Second {
		t.Fatalf("unset: %q %q flipt %q %q %q %q timeout %v; want no reader, Flipt still read, 10s", c.MetricsClickHouseURL,
			c.MetricsClickHouseUsername, c.FliptURL, c.FliptClientToken, c.FliptEnvironment, c.FliptDeploymentID, c.MetricsClickHouseRequestTimeout)
	}
	t.Setenv("FLIPT_DEPLOYMENT_ID", "deploy-7")
	if c := load(); c.FliptDeploymentID != "deploy-7" {
		t.Fatalf("FLIPT_DEPLOYMENT_ID = %q, want deploy-7", c.FliptDeploymentID)
	}
	t.Setenv("CLICKHOUSE_METRICS_HOST", "https://metrics-ch.example.test:8443")
	if c := load(); c.MetricsClickHouseURL != "" {
		t.Fatalf("host without username: %q, want unset", c.MetricsClickHouseURL)
	}
	t.Setenv("CLICKHOUSE_METRICS_USERNAME", "metrics-reader")
	c := load()
	if c.MetricsClickHouseURL != "https://metrics-ch.example.test:8443" || c.MetricsClickHouseUsername != "metrics-reader" || c.MetricsClickHousePassword != "" {
		t.Fatalf("host and username, no password: %q %q %q; want no other login's password", c.MetricsClickHouseURL,
			c.MetricsClickHouseUsername, c.MetricsClickHousePassword)
	}
	if c.FliptURL != "http://flipt.example.test" || c.FliptClientToken != "flipt-tok" || c.FliptEnvironment != "civitai-app" {
		t.Fatalf("flipt %q %q %q; want FLIPT_URL, FLIPT_FETCHER_SECRET, civitai-app", c.FliptURL, c.FliptClientToken, c.FliptEnvironment)
	}
	if c.ClickHouseURL != "https://ch.example.test:8443" || c.ClickHouseUsername != "feed-go-reader" || c.ClickHousePassword != "feed-go-pw" {
		t.Fatalf("shared reader changed: %q %q %q", c.ClickHouseURL, c.ClickHouseUsername, c.ClickHousePassword)
	}
	t.Setenv("CLICKHOUSE_METRICS_PASSWORD", "metrics-pw")
	t.Setenv("CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS", "7500")
	t.Setenv("FLIPT_ENVIRONMENT", "other-env")
	if c := load(); c.MetricsClickHousePassword != "metrics-pw" || c.MetricsClickHouseRequestTimeout != 7500*time.Millisecond || c.FliptEnvironment != "other-env" {
		t.Fatalf("set: %q %v %q", c.MetricsClickHousePassword, c.MetricsClickHouseRequestTimeout, c.FliptEnvironment)
	}
	t.Setenv("CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS", "0")
	if c := load(); c.MetricsClickHouseRequestTimeout != 10*time.Second {
		t.Fatalf("zero timeout: %v, want the 10s default", c.MetricsClickHouseRequestTimeout)
	}
	t.Setenv("FEED_GO_COMPUTE_MISSES", "false")
	if c := load(); c.MetricsClickHouseURL != "" || c.FliptURL != "http://flipt.example.test" {
		t.Fatalf("compute off: %q flipt %q, want no reader and Flipt still read", c.MetricsClickHouseURL, c.FliptURL)
	}
}

// FEED_GO_METRICS_LOCK_WAIT_MS bounds the wait on another process's populate lock: 500 ms by default;
// a positive integer is that many ms; zero, negative or junk is the default (as every FEED_GO_*_MS),
// never a zero bound that would fall back on every held lock without a read. It is independent of
// FEED_GO_CLICKHOUSE_TIMEOUT_MS.
//
// Fails on: the default changed (500); the variable not read (250, 3000); a non-positive or junk value
// taken as is (0 / -5) or failing startup; the value read in seconds or derived from the ClickHouse
// timeout.
func TestLoadMetricsLockWait(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_REQUEST_BUDGET_MS", "")
	t.Setenv("FEED_GO_CLICKHOUSE_TIMEOUT_MS", "1700")
	for v, want := range map[string]time.Duration{
		"":     500 * time.Millisecond,
		"250":  250 * time.Millisecond,
		"3000": 3000 * time.Millisecond,
		"0":    500 * time.Millisecond,
		"-5":   500 * time.Millisecond,
		"abc":  500 * time.Millisecond,
		"1.5":  500 * time.Millisecond,
	} {
		t.Setenv("FEED_GO_METRICS_LOCK_WAIT_MS", v)
		c, err := Load()
		if err != nil {
			t.Fatalf("%q: %v", v, err)
		}
		if c.MetricsLockWait != want {
			t.Errorf("FEED_GO_METRICS_LOCK_WAIT_MS=%q: %v, want %v", v, c.MetricsLockWait, want)
		}
		if c.ClickHouseTimeout != 1700*time.Millisecond {
			t.Errorf("FEED_GO_METRICS_LOCK_WAIT_MS=%q moved the ClickHouse timeout to %v", v, c.ClickHouseTimeout)
		}
	}
}

// FEED_GO_MAX_IN_FLIGHT: a positive integer is an explicit cap; anything else (unset, zero, negative,
// junk) is 0, "not set", which the server resolves to the pool's ceiling — never an unlimited pod.
func TestLoadMaxInFlight(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]int{"": 0, "0": 0, "-3": 0, "junk": 0, "1": 1, "7": 7, "64": 64} {
		t.Setenv("FEED_GO_MAX_IN_FLIGHT", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.MaxInFlight != want {
			t.Errorf("FEED_GO_MAX_IN_FLIGHT=%q -> %d, want %d", in, c.MaxInFlight, want)
		}
	}
}

// AUTH_SESSION_COOKIE_MODE_BY_SITE: a site listed host reads only the host-only slot; every other site keeps the
// global mode (shared here), and an entry with a mistyped mode leaves its site unlisted.
func TestCookieNamesPerSite(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("AUTH_JWT_ISSUER", "https://auth.civitai.com")
	t.Setenv("AUTH_SESSION_COOKIE_MODE_BY_SITE", "civitai.red:host, civitai.example:Host")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]string{
		"civitai.red":         "__Host-civ-token",
		"www.civitai.red:443": "__Host-civ-token",
		"civitai.com":         "__Secure-civ-token,__Host-civ-token",
		"civitai.example":     "__Secure-civ-token,__Host-civ-token",
		"":                    "__Secure-civ-token,__Host-civ-token",
	}
	for host, want := range cases {
		if got := strings.Join(c.CookieNames(host), ","); got != want {
			t.Errorf("CookieNames(%q) = %s, want %s", host, got, want)
		}
	}
}

// AUTH_LEGACY_READ as legacyCookieReadEnabled reads it: only false/0/off/no (any case, trimmed) turn the
// shared-slot read off; unset and any other value leave it on.
func TestLegacyRead(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"", true}, {"true", true}, {"1", true}, {"yes", true}, {"garbage", true},
		{"false", false}, {"0", false}, {"off", false}, {"no", false}, {" OFF ", false}, {"No", false}, {"FALSE", false},
	}
	for _, c := range cases {
		if got := LegacyRead(c.in); got != c.want {
			t.Errorf("LegacyRead(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

// The session cookie names a request to civitai.com reads, in order, for each mode the main app's
// readSessionToken knows (packages/civitai-auth/src/cookies.ts): the mode's own slot first, the shared
// slot only while the legacy read is on, a site listed in AUTH_SESSION_COOKIE_MODE_BY_SITE in its own
// mode whatever the global env says, and the bare name on http.
func TestCookieNamesPerMode(t *testing.T) {
	cases := []struct {
		name, issuer, mode, legacy, bySite, want string
	}{
		{"defaults", "https://auth.civitai.com", "", "", "", "__Secure-civ-token,__Host-civ-token"},
		{"shared", "https://auth.civitai.com", "shared", "", "", "__Secure-civ-token,__Host-civ-token"},
		{"host", "https://auth.civitai.com", "host", "", "", "__Host-civ-token,__Secure-civ-token"},
		{"host, legacy read garbage", "https://auth.civitai.com", "host", "garbage", "", "__Host-civ-token,__Secure-civ-token"},
		{"host, legacy read false", "https://auth.civitai.com", "host", "false", "", "__Host-civ-token"},
		{"host, legacy read off", "https://auth.civitai.com", "host", "off", "", "__Host-civ-token"},
		{"shared, legacy read no", "https://auth.civitai.com", "shared", "no", "", "__Host-civ-token"},
		{"mistyped mode is shared", "https://auth.civitai.com", "Host", "", "", "__Secure-civ-token,__Host-civ-token"},
		{"site listed shared beats host and legacy off", "https://auth.civitai.com", "host", "false", "civitai.com:shared", "__Secure-civ-token,__Host-civ-token"},
		{"site listed host beats shared", "https://auth.civitai.com", "shared", "", "civitai.com:host", "__Host-civ-token"},
		{"another site listed", "https://auth.civitai.com", "host", "", "civitai.red:shared", "__Host-civ-token,__Secure-civ-token"},
		{"http issuer", "http://localhost:3000", "host", "", "", "civ-token"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI"} {
				t.Setenv(k, "x://"+k)
			}
			t.Setenv("AUTH_JWT_ISSUER", c.issuer)
			t.Setenv("AUTH_SESSION_COOKIE_MODE", c.mode)
			t.Setenv("AUTH_LEGACY_READ", c.legacy)
			t.Setenv("AUTH_SESSION_COOKIE_MODE_BY_SITE", c.bySite)
			cfg, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Join(cfg.CookieNames("civitai.com"), ","); got != c.want {
				t.Errorf("CookieNames(civitai.com) = %s, want %s", got, c.want)
			}
		})
	}
}

// FEED_GO_SERVE_PARITY_SAMPLE_RATE: unset is 0 (the serve-side parity sampler off); a rate in [0, 1]
// is read as is; junk, NaN or out of range is 0, never a rate that replays more than asked.
func TestServeParityEnv(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for v, want := range map[string]float64{"": 0, "0.005": 0.005, "1": 1, "0": 0, "junk": 0, "-0.1": 0, "1.5": 0, "NaN": 0, "0.25": 0.25} {
		t.Setenv("FEED_GO_SERVE_PARITY_SAMPLE_RATE", v)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeParityRate != want {
			t.Errorf("FEED_GO_SERVE_PARITY_SAMPLE_RATE=%q reads %v, want %v", v, c.ServeParityRate, want)
		}
	}
}

// FEED_GO_EVAL_CAPTURE defaults off and then reads none of the store's variables; on, it refuses to
// start without all three (each one missing in turn), and reads them and the two rates.
func TestLoadEvalCapture(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	store := map[string]string{
		"FEED_GO_EVAL_CLICKHOUSE_URL":      "https://store.example.test:8443/evaldb",
		"FEED_GO_EVAL_CLICKHOUSE_USER":     "writer",
		"FEED_GO_EVAL_CLICKHOUSE_PASSWORD": "pw",
	}
	for k, v := range store {
		t.Setenv(k, v)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_EVAL_CAPTURE", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.EvalCapture != want {
			t.Errorf("FEED_GO_EVAL_CAPTURE=%q -> %v, want %v", in, c.EvalCapture, want)
		}
		if !want && (c.EvalClickHouseURL != "" || c.EvalClickHouseUser != "" || c.EvalClickHousePassword != "") {
			t.Errorf("FEED_GO_EVAL_CAPTURE=%q read the store's variables", in)
		}
	}
	t.Setenv("FEED_GO_EVAL_CAPTURE", "true")
	t.Setenv("FEED_GO_EVAL_CAPTURE_SERVE_RATE", "0.01")
	t.Setenv("FEED_GO_EVAL_CAPTURE_SHADOW_RATE", "0.25")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.EvalClickHouseURL != store["FEED_GO_EVAL_CLICKHOUSE_URL"] || c.EvalClickHouseUser != "writer" || c.EvalClickHousePassword != "pw" {
		t.Errorf("store = %q %q %q", c.EvalClickHouseURL, c.EvalClickHouseUser, c.EvalClickHousePassword)
	}
	if c.EvalCaptureServeRate != 0.01 || c.EvalCaptureShadowRate != 0.25 {
		t.Errorf("rates = %v %v, want 0.01 0.25", c.EvalCaptureServeRate, c.EvalCaptureShadowRate)
	}
	for missing := range store {
		t.Run(missing, func(t *testing.T) {
			t.Setenv(missing, "")
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_EVAL_CAPTURE needs") {
				t.Errorf("capture on without %s: err %v, want the refusal", missing, err)
			}
		})
	}
}

// FEED_GO_BEARER_LAST_USED_WRITE is off by default; on, its writer's database URL is read, and Load
// refuses it without FEED_GO_BEARER_AUTH or without that URL. Off, the URL is never read.
func TestLoadBearerLastUsedWrite(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
	t.Setenv("FEED_GO_API_KEY_WRITE_DATABASE_URL", "x://writer")
	t.Setenv("FEED_GO_BEARER_LAST_USED_WRITE", "")
	if c, err := Load(); err != nil || c.BearerLastUsedWrite || c.APIKeyWriteDatabaseURL != "" {
		t.Fatalf("default: %v, %v; want off, the URL unread", c, err)
	}
	t.Setenv("FEED_GO_BEARER_LAST_USED_WRITE", "true")
	if c, err := Load(); err != nil || !c.BearerLastUsedWrite || c.APIKeyWriteDatabaseURL != "x://writer" {
		t.Fatalf("on: %v, %v; want on with the writer's URL", c, err)
	}
	t.Setenv("FEED_GO_BEARER_AUTH", "false")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_BEARER_LAST_USED_WRITE is on without FEED_GO_BEARER_AUTH") {
		t.Fatalf("without bearer auth: %v, want the refusal", err)
	}
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
	t.Setenv("FEED_GO_API_KEY_WRITE_DATABASE_URL", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "without FEED_GO_API_KEY_WRITE_DATABASE_URL") {
		t.Fatalf("without the writer's URL: %v, want the refusal", err)
	}
}

// FEED_GO_INFINITE_OAUTH_AUDIT_WRITE is off by default; on, Load refuses it without
// FEED_GO_BEARER_LAST_USED_WRITE (the write database it inserts into), and accepts it with that on.
func TestLoadInfiniteOAuthAuditWrite(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
	t.Setenv("FEED_GO_API_KEY_WRITE_DATABASE_URL", "x://writer")
	t.Setenv("FEED_GO_BEARER_LAST_USED_WRITE", "")
	t.Setenv("FEED_GO_INFINITE_OAUTH_AUDIT_WRITE", "")
	if c, err := Load(); err != nil || c.InfiniteOAuthAuditWrite {
		t.Fatalf("default: %v, %v; want off", c, err)
	}
	t.Setenv("FEED_GO_INFINITE_OAUTH_AUDIT_WRITE", "true")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_INFINITE_OAUTH_AUDIT_WRITE is on without FEED_GO_BEARER_LAST_USED_WRITE") {
		t.Fatalf("without the write pool: %v, want the refusal", err)
	}
	t.Setenv("FEED_GO_BEARER_LAST_USED_WRITE", "true")
	if c, err := Load(); err != nil || !c.InfiniteOAuthAuditWrite {
		t.Fatalf("with the write pool: %v, %v; want on", c, err)
	}
}

// FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL is off by default, and the app's two thresholds are then never
// read; on, each is read as the app's server schema reads it (blank: unset, 0; an integer of at least 2;
// anything else refuses startup), and Load refuses it without FEED_GO_BEARER_AUTH.
func TestLoadRecordAPIKeyClientSignal(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_BEARER_AUTH", "true")
	t.Setenv("API_KEY_CLIENT_ACCOUNTS_THRESHOLD", "4")
	t.Setenv("API_KEY_REJECTED_CLIENT_THRESHOLD", " 7 ")
	t.Setenv("FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL", "")
	if c, err := Load(); err != nil || c.RecordAPIKeyClientSignal || c.APIKeyClientAccountsThreshold != 0 || c.APIKeyRejectedClientThreshold != 0 {
		t.Fatalf("default: %+v, %v; want off, the thresholds unread", c, err)
	}
	t.Setenv("FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL", "true")
	if c, err := Load(); err != nil || !c.RecordAPIKeyClientSignal || c.APIKeyClientAccountsThreshold != 4 || c.APIKeyRejectedClientThreshold != 7 {
		t.Fatalf("on: %+v, %v; want on with thresholds 4 and 7", c, err)
	}
	t.Setenv("API_KEY_REJECTED_CLIENT_THRESHOLD", "")
	if c, err := Load(); err != nil || c.APIKeyClientAccountsThreshold != 4 || c.APIKeyRejectedClientThreshold != 0 {
		t.Fatalf("one blank: %+v, %v; want 4 and unset", c, err)
	}
	for _, bad := range []string{"1", "0", "-3", "two", "2.5"} {
		t.Setenv("API_KEY_CLIENT_ACCOUNTS_THRESHOLD", bad)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "API_KEY_CLIENT_ACCOUNTS_THRESHOLD must be an integer of at least 2") {
			t.Fatalf("threshold %q: %v, want the refusal", bad, err)
		}
	}
	t.Setenv("API_KEY_CLIENT_ACCOUNTS_THRESHOLD", "2")
	// API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS, as the app's schema reads it: unset or empty is the hour
	// (0 here); otherwise whole minutes from 60 to 3600.
	if c, err := Load(); err != nil || c.APIKeyClientAccountsWindow != 0 {
		t.Fatalf("window unset: %v, %v; want 0", c.APIKeyClientAccountsWindow, err)
	}
	for _, w := range []struct {
		v    string
		want time.Duration
	}{{"60", time.Minute}, {"600", 10 * time.Minute}, {" 3600 ", time.Hour}} {
		t.Setenv("API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS", w.v)
		if c, err := Load(); err != nil || c.APIKeyClientAccountsWindow != w.want {
			t.Fatalf("window %q: %v, %v; want %v", w.v, c.APIKeyClientAccountsWindow, err, w.want)
		}
	}
	for _, bad := range []string{"0", "59", "90", "3660", "-60", "ten", " "} {
		t.Setenv("API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS", bad)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS must be a whole number of minutes from 60 to 3600") {
			t.Fatalf("window %q: %v, want the refusal", bad, err)
		}
	}
	t.Setenv("API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS", "")
	t.Setenv("FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL", "")
	t.Setenv("API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS", "59")
	if c, err := Load(); err != nil || c.APIKeyClientAccountsWindow != 0 {
		t.Fatalf("switch off: %v, %v; want the window unread", c, err)
	}
	t.Setenv("API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS", "")
	t.Setenv("FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL", "true")
	t.Setenv("FEED_GO_BEARER_AUTH", "false")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL is on without FEED_GO_BEARER_AUTH") {
		t.Fatalf("without bearer auth: %v, want the refusal", err)
	}
}

// The gallery's `scheduled` port is off unless set.
func TestLoadGalleryScheduledPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryServeInputScheduled != want {
			t.Errorf("FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED=%q -> %v, want %v", in, c.GalleryServeInputScheduled, want)
		}
	}
}

// The gallery's empty-hydrate retry is off unless set.
func TestLoadAsPostsFeedHydrateRetryDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.AsPostsFeedHydrateRetry != want {
			t.Errorf("FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY=%q -> %v, want %v", in, c.AsPostsFeedHydrateRetry, want)
		}
	}
}

// The gallery's postId and stripped-keys ports are off unless set.
func TestLoadGalleryPostIDAndStrippedKeysPortsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_SERVE_INPUT_POST_ID", in)
		t.Setenv("FEED_GO_GALLERY_SERVE_STRIPPED_KEYS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryServeInputPostID != want || c.GalleryServeStrippedKeys != want {
			t.Errorf("%q -> postId %v, stripped keys %v, want %v", in, c.GalleryServeInputPostID, c.GalleryServeStrippedKeys, want)
		}
	}
}

// The gallery's hidden-view port is off unless set.
func TestLoadGalleryHiddenPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_SERVE_INPUT_HIDDEN", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryServeInputHidden != want {
			t.Errorf("FEED_GO_GALLERY_SERVE_INPUT_HIDDEN=%q -> %v, want %v", in, c.GalleryServeInputHidden, want)
		}
	}
}

// The gallery's creator-scope port is off unless set.
func TestLoadGalleryUserPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_SERVE_INPUT_USER", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryServeInputUser != want {
			t.Errorf("FEED_GO_GALLERY_SERVE_INPUT_USER=%q -> %v, want %v", in, c.GalleryServeInputUser, want)
		}
	}
}

// The gallery's gallery-settings-miss port is off unless set.
func TestLoadGallerySettingsMissPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryServeGallerySettingsMiss != want {
			t.Errorf("FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS=%q -> %v, want %v", in, c.GalleryServeGallerySettingsMiss, want)
		}
	}
}

// The gallery's filter-store keys port is off unless set.
func TestLoadGalleryFilterKeysPortDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_SERVE_FILTER_KEYS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryServeFilterKeys != want {
			t.Errorf("FEED_GO_GALLERY_SERVE_FILTER_KEYS=%q -> %v, want %v", in, c.GalleryServeFilterKeys, want)
		}
	}
}

// The gallery's unmapped-sort answer is off unless set.
func TestLoadGalleryUnmappedSortsDefaultOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GalleryAnswerUnmappedSorts != want {
			t.Errorf("FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS=%q -> %v, want %v", in, c.GalleryAnswerUnmappedSorts, want)
		}
	}
}

// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS reads the block lists from the primary pool, the one
// feed-go opens from DATABASE_URL (its read-only primary login) only for the primary-reading
// write-back lookups (OpensPrimary). With that pool not opened, Load refuses the switch; with it, the
// switch loads and the pool's URL is DATABASE_URL, not the API-key write login's.
func TestPersonalLeadHiddenMissNeedsThePrimaryPool(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS", "true")
	t.Setenv("FEED_GO_API_KEY_WRITE_DATABASE_URL", "x://apikey-write")
	for name, env := range map[string]map[string]string{
		"no write-back":                 {"FEED_GO_COMPUTE_MISSES": "true", "FEED_GO_CACHE_WRITEBACK": "", "DATABASE_URL": "x://primary"},
		"write-back reading no primary": {"FEED_GO_COMPUTE_MISSES": "true", "FEED_GO_CACHE_WRITEBACK": "metrics", "DATABASE_URL": "x://primary"},
		"misses not computed":           {"FEED_GO_COMPUTE_MISSES": "false", "FEED_GO_CACHE_WRITEBACK": "image-frames", "DATABASE_URL": "x://primary"},
	} {
		for k, v := range env {
			t.Setenv(k, v)
		}
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS needs the primary pool") {
			t.Errorf("%s: %v, want the primary-pool refusal", name, err)
		}
	}
	t.Setenv("FEED_GO_COMPUTE_MISSES", "true")
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "image-frames")
	t.Setenv("DATABASE_URL", "x://primary")
	c, err := Load()
	if err != nil || !c.OpensPrimary() || c.PrimaryDatabaseURL != "x://primary" || !c.GetAllServePersonalLeadHiddenMiss {
		t.Fatalf("with the primary pool: %v, opens %v, primary %q", err, c != nil && c.OpensPrimary(), c.PrimaryDatabaseURL)
	}
	// Control: the switch off loads without the pool.
	t.Setenv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS", "")
	t.Setenv("FEED_GO_CACHE_WRITEBACK", "")
	if _, err := Load(); err != nil {
		t.Fatalf("off: %v", err)
	}
}

// FEED_GO_INFINITE_SERVE_USERNAME_MISS needs the primary open; off, nothing is refused.
func TestValidateInfiniteUsernameMiss(t *testing.T) {
	on := &Config{InfiniteServeUsernameMiss: true}
	if on.ValidateInfiniteUsernameMiss(false) == nil || on.ValidateInfiniteUsernameMiss(true) != nil {
		t.Fatal("on: want refused without the primary, accepted with it")
	}
	if (&Config{}).ValidateInfiniteUsernameMiss(false) != nil {
		t.Fatal("off: want accepted")
	}
}

// The empty-hydrate answers' switches: each off unless set, each its own.
func TestLoadFeedHydrateEmptySwitches(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := func(c *Config) [2]bool {
		return [2]bool{c.V1ImagesServeFeedHydrateEmpty, c.InfiniteServeFeedHydrateEmpty}
	}
	for env, want := range map[string][2]bool{
		"": {false, false}, "FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY": {true, false},
		"FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY": {false, true},
	} {
		t.Setenv("FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY", "")
		t.Setenv("FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY", "")
		if env != "" {
			t.Setenv(env, "true")
		}
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if got := read(c); got != want {
			t.Errorf("%q on: %v, want %v", env, got, want)
		}
	}
}

// FEED_GO_GENERATION_DATA_SERVE_SSR is off unless set to a true value, and apart from the public route's
// FEED_GO_SERVE_GENERATION_DATA (DESIGN.md §36.6).
func TestLoadGenerationDataServeSSRDefaultsOff(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_GENERATION_DATA", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_GENERATION_DATA_SERVE_SSR", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.GenerationDataServeSSR != want {
			t.Errorf("FEED_GO_GENERATION_DATA_SERVE_SSR=%q -> %v, want %v", in, c.GenerationDataServeSSR, want)
		}
		if !c.ServeGenerationData {
			t.Errorf("FEED_GO_GENERATION_DATA_SERVE_SSR=%q turned the public route's switch off", in)
		}
	}
}
