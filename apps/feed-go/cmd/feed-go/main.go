// Command feed-go serves `image.getImagesAsPostsInfinite` for the request shapes it has ported and
// proxies everything else to the Node app, and shadow-compares that procedure and the REST
// `GET /api/v1/images`, `GET /api/v1/models` and `GET /api/v1/models/[id]`. See apps/feed-go/DESIGN.md.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/propagation"

	"github.com/civitai/civitai/apps/feed-go/internal/activesales"
	"github.com/civitai/civitai/apps/feed-go/internal/auctions"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/authhub"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/callerlimit"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
	"github.com/civitai/civitai/apps/feed-go/internal/chread"
	"github.com/civitai/civitai/apps/feed-go/internal/chwrite"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/dbpool"
	"github.com/civitai/civitai/apps/feed-go/internal/donationgoal"
	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/heapdump"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/resourceselect"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
	"github.com/civitai/civitai/apps/feed-go/internal/sitechrome"
	"github.com/civitai/civitai/apps/feed-go/internal/stickercosmetics"
	"github.com/civitai/civitai/apps/feed-go/internal/stickerplacements"
	"github.com/civitai/civitai/apps/feed-go/internal/storylineposts"
	"github.com/civitai/civitai/apps/feed-go/internal/sysredis"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

func main() {
	if printVersion(os.Args[1:], os.Stdout) {
		return
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	log.Info("feed-go", "version", version)
	if err := run(log); err != nil {
		log.Error("exit", "err", err)
		os.Exit(1)
	}
}

// redisClient builds the cache client. The system client is built by sysredis.New.
func redisClient(rawURL string, cluster bool) (redis.UniversalClient, error) {
	if cluster {
		opts, err := redis.ParseClusterURL(rawURL)
		if err != nil {
			return nil, err
		}
		return redis.NewClusterClient(opts), nil
	}
	opts, err := redis.ParseURL(rawURL)
	if err != nil {
		return nil, err
	}
	return redis.NewClient(opts), nil
}

// boundedCacheClient builds a client of the cache (from its URL) whose every round trip returns within
// timeout: the shared client (redisClient) is built without ContextTimeoutEnabled, so go-redis sets its
// socket deadlines from its read and write timeouts, never the context, and a round trip against a
// stalled cache took the client's read timeout instead of the caller's bound. This one applies the
// context deadline to socket I/O (ContextTimeoutEnabled), caps every timeout (dial, read, write, pool
// wait) at timeout, and never retries. Each path that needs a hard bound gets its own; every other cache
// read keeps the shared client's behaviour.
func boundedCacheClient(rawURL string, cluster bool, timeout time.Duration) (redis.UniversalClient, error) {
	if cluster {
		opts, err := redis.ParseClusterURL(rawURL)
		if err != nil {
			return nil, err
		}
		opts.ContextTimeoutEnabled = true
		opts.DialTimeout, opts.ReadTimeout, opts.WriteTimeout, opts.PoolTimeout = timeout, timeout, timeout, timeout
		opts.MaxRetries = -1
		return redis.NewClusterClient(opts), nil
	}
	opts, err := redis.ParseURL(rawURL)
	if err != nil {
		return nil, err
	}
	opts.ContextTimeoutEnabled = true
	opts.DialTimeout, opts.ReadTimeout, opts.WriteTimeout, opts.PoolTimeout = timeout, timeout, timeout, timeout
	opts.MaxRetries = -1
	return redis.NewClient(opts), nil
}

// writeBackClient is the hidden-preferences write-back's own client to the cache (hiddenprefs.Writer):
// boundedCacheClient at the write-back's bound (hiddenprefs.DefaultWriteTimeout), so each lease, write
// or release returns within it.
func writeBackClient(rawURL string, cluster bool) (redis.UniversalClient, error) {
	return boundedCacheClient(rawURL, cluster, hiddenprefs.DefaultWriteTimeout)
}

// callerLimitClient is the tRPC caller rate limit's own client to the cache (callerlimit.Limiter):
// boundedCacheClient at TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS, so an enforcing count against a stalled
// node returns (and admits the call uncounted) within the app's deadline, not the shared client's read
// timeout.
func callerLimitClient(cfg *config.Config) (redis.UniversalClient, error) {
	return boundedCacheClient(cfg.RedisURL, cfg.RedisCluster, cfg.TRPCCallerLimitEnforceDeadline)
}

// missCompute is how hydration answers the misses of the caches Node fills on read
// (hydrate.MissCompute): nil with FEED_GO_COMPUTE_MISSES off (those misses fall back). primary is the
// primary database, used (and opened) only when FEED_GO_CACHE_WRITEBACK lists a cache whose lookup
// reads it (hydrate.PrimaryCaches). The tag-ids lookup's browsing gate reads blocked and addons, the
// blocked-tag list and addons the procedures read.
func missCompute(cfg *config.Config, primary hydrate.Querier, observe func(cache, result string, n int),
	blocked *feed.BlockedTags, addons func(context.Context) []browsing.Addon) *hydrate.MissCompute {
	if !cfg.ComputeMisses {
		return nil
	}
	c := &hydrate.MissCompute{WriteBack: cfg.CacheWriteBack, FrameNegative: cfg.FrameCacheNegative, Observe: observe,
		TagGate: feed.ImageTagGate(blocked, addons), TierMetadataKey: cfg.TierMetadataKey}
	if cfg.CacheWriteBack.NeedsPrimary() {
		c.Primary = primary
	}
	return c
}

// attachWriteObservers hands c (the miss computation, nil when off) the cache-write counter and log
// (FEED_GO_CACHE_WRITE_LOG_PER_MIN), and seeds the counter for the written-back caches, so a cache
// that has written nothing reads 0 rather than an absent series.
func attachWriteObservers(cfg *config.Config, c *hydrate.MissCompute, metrics *server.Metrics, log *slog.Logger) {
	if c == nil {
		return
	}
	c.ObserveWrite = metrics.ObserveCacheWrite
	c.WriteLog = &hydrate.WriteLog{Log: log, PerMinute: cfg.CacheWriteLogPerMinute}
	metrics.SeedCacheWrites(cfg.CacheWriteBack.Names())
}

// metricsReader is the ClickHouse reader the metric-hash misses are computed with: nil when it is not
// configured (cfg.ClickHouseURL empty) or its URL is invalid, so feed-go starts and those misses fall
// back (`metrics-miss`). The error is for the startup log; it never names the URL or credentials.
// tracer spans its reads (nil when tracing is off).
func metricsReader(cfg *config.Config, tracer chread.Tracer) (hydrate.ClickHouse, error) {
	if cfg.ClickHouseURL == "" {
		return nil, nil
	}
	c, err := chread.New(chread.Config{URL: cfg.ClickHouseURL, Username: cfg.ClickHouseUsername, Password: cfg.ClickHousePassword,
		MaxInFlight: cfg.ClickHouseMaxInFlight, Tracer: tracer})
	if err != nil {
		return nil, err
	}
	return c, nil
}

// attachMetricsReader hands c (the miss computation, nil when off) the metrics reader and its bounds
// (the lookup's, FEED_GO_CLICKHOUSE_TIMEOUT_MS; the populate-lock wait's, FEED_GO_METRICS_LOCK_WAIT_MS),
// when one is configured (FEED_GO_CLICKHOUSE_*; metricsReader). With tracing on (tp set) the reader's
// reads are spanned (tracing.ClickHouseTracer) and so are c's waits (MissCompute.Tracer); tp nil
// leaves both untraced. The error is metricsReader's.
func attachMetricsReader(cfg *config.Config, c *hydrate.MissCompute, tp *tracing.Provider) error {
	var chTracer chread.Tracer
	if tp != nil {
		chTracer = tracing.ClickHouseTracer{Tracer: tp.Tracer}
		if c != nil {
			c.Tracer = tp.Tracer
		}
	}
	reader, err := metricsReader(cfg, chTracer)
	if c != nil && reader != nil {
		c.ClickHouse = reader
		c.MetricsTimeout = cfg.ClickHouseTimeout
		c.MetricsLockWait = cfg.MetricsLockWait
	}
	if err != nil {
		return err
	}
	dedicated, err := dedicatedMetricsReader(cfg, chTracer)
	if c != nil && c.ClickHouse != nil && dedicated != nil {
		c.MetricsClickHouse = dedicated
	}
	return err
}

// attachMetricsFullWait hands c (the miss computation, nil when off) the full wait's gate
// (FEED_GO_METRICS_FULL_WAIT_MAX slots, each outcome counted by observe) when
// FEED_GO_AS_POSTS_METRICS_FULL_WAIT is on and c computes the metric-hash misses (a ClickHouse reader
// is attached); otherwise it leaves c without one, and the switch changes nothing.
func attachMetricsFullWait(cfg *config.Config, c *hydrate.MissCompute, observe func(outcome string)) {
	if !cfg.AsPostsMetricsFullWait || c == nil || c.ClickHouse == nil {
		return
	}
	g := hydrate.NewMetricsFullWait(cfg.MetricsFullWaitMax)
	g.Observe = observe
	c.MetricsFullWait = g
}

// errDedicatedReader is an attachMetricsReader error about the dedicated reader only: the shared
// reader, when configured, is attached and still serves every populate.
type errDedicatedReader struct{ err error }

func (e errDedicatedReader) Error() string { return "dedicated metrics " + e.err.Error() }
func (e errDedicatedReader) Unwrap() error { return e.err }

// dedicatedMetricsReader is the dedicated ClickHouse for entity metrics (CLICKHOUSE_METRICS_*): nil
// when it is not configured. Built from its own variables only (URL, login and password alike, so
// none of the shared reader's credentials can reach it), with the shared reader's read cap and every
// request bounded by CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS. The error never names the URL or
// credentials.
func dedicatedMetricsReader(cfg *config.Config, tracer chread.Tracer) (hydrate.ClickHouse, error) {
	if cfg.MetricsClickHouseURL == "" {
		return nil, nil
	}
	c, err := chread.New(chread.Config{URL: cfg.MetricsClickHouseURL, Username: cfg.MetricsClickHouseUsername,
		Password: cfg.MetricsClickHousePassword, MaxInFlight: cfg.ClickHouseMaxInFlight, Tracer: tracer,
		CredentialEnv: "CLICKHOUSE_METRICS_USERNAME / CLICKHOUSE_METRICS_PASSWORD",
		HTTP:          &http.Client{Transport: http.DefaultTransport.(*http.Transport).Clone(), Timeout: cfg.MetricsClickHouseRequestTimeout}})
	if err != nil {
		return nil, errDedicatedReader{err}
	}
	return c, nil
}

// searchProfanityChecker is the site-search profanity check (internal/profanity): the lists Node
// reads, from the same cache-cluster keys.
func searchProfanityChecker(cfg *config.Config, sc config.SiteSearch, cache redis.UniversalClient, reg prometheus.Registerer) (*profanity.Checker, error) {
	data, err := profanity.Shipped()
	if err != nil {
		return nil, err
	}
	// FEED_GO_SEARCH_PROFANITY_UNICODE: decide text past ASCII too, rather than hand it back.
	return &profanity.Checker{Data: data, Redis: cache, Prefix: cfg.CacheKeyPrefix, Verdicts: profanity.NewMetrics(reg),
		Unicode: sc.ProfanityUnicode}, nil
}

// searchPassthroughFlag is the Flipt flag the Node app's `/api/search/*` passed a response through
// unparsed under (FLIPT_FEATURE_FLAGS.SITE_SEARCH_PASSTHROUGH). Node's implementation of the route is
// deleted (DESIGN.md §20.3); this service is the flag's only reader now.
const searchPassthroughFlag = "site-search-passthrough"

// searchPassthroughSwitch reads searchPassthroughFlag in the background with
// FEED_GO_SEARCH_LEAN_PASSTHROUGH on (nil otherwise, or without FLIPT_URL: every answer is checked in
// full). A failed read keeps the last good value for flipt.DefaultMaxStale, then reads off: the full
// checks, which hand a body Node would pass through back to Node rather than send it.
func searchPassthroughSwitch(ctx context.Context, cfg *config.Config, sc config.SiteSearch, log *slog.Logger) (*flipt.Switch, error) {
	if !sc.LeanPassthrough {
		return nil, nil
	}
	if cfg.FliptURL == "" {
		log.Info("site-search lean passthrough: no FLIPT_URL, every answer is checked in full")
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, searchPassthroughFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", searchPassthroughFlag, "err", err)
		}
	}
	sw.Start(ctx)
	return sw, nil
}

// placementSpaceReadCacheSwitch reads placementspace.ReadCacheFlag in the background (every
// flipt.RefreshInterval, until ctx ends) for placement.getSpace, which serves only while the flag is
// known to be off (flipt.Switch.Off: read off, or absent, within flipt.DefaultMaxStale): on, Node serves
// the space rows from its display cache, which this service does not read. Without
// FEED_GO_SERVE_PLACEMENT_SPACE or FLIPT_URL nothing is read (nil: every request is handed back).
// Failures are logged at most once a minute, the staleness once per outage.
func placementSpaceReadCacheSwitch(ctx context.Context, cfg *config.Config, log *slog.Logger) (*flipt.Switch, error) {
	if !cfg.ServePlacementSpace || cfg.FliptURL == "" {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, placementspace.ReadCacheFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", placementspace.ReadCacheFlag, "err", err)
		}
	}
	sw.OnStale = func(age time.Duration) {
		log.Error("flag unread past its staleness bound; placement.getSpace is handed back", "flag", placementspace.ReadCacheFlag,
			"since_last_good", age.Round(time.Second).String())
	}
	sw.Start(ctx)
	return sw, nil
}

// multiBaseMergeSwitch reads modelfeed.MultiBaseMergeFlag in the background (every
// flipt.RefreshInterval, until ctx ends); nil without FLIPT_URL. A failed read keeps the last good
// value for flipt.DefaultMaxStale, then reads off: today's statement. Failures are logged at most once
// a minute.
func multiBaseMergeSwitch(ctx context.Context, cfg *config.Config, log *slog.Logger) (*flipt.Switch, error) {
	if cfg.FliptURL == "" {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, modelfeed.MultiBaseMergeFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", modelfeed.MultiBaseMergeFlag, "err", err)
		}
	}
	sw.Start(ctx)
	return sw, nil
}

// readCacheSwitch is sw as placementspace reads it: nil (not a typed nil) when no flag is read.
func readCacheSwitch(sw *flipt.Switch) placementspace.Switch {
	if sw == nil {
		return nil
	}
	return sw
}

// metricsClickHouseFlag is the Flipt flag that moves the image metric-hash populate onto the dedicated
// ClickHouse: the Node app's FLIPT_FEATURE_FLAGS.IMAGE_METRICS_DEDICATED_CLICKHOUSE, so one switch
// moves both runtimes.
const metricsClickHouseFlag = "image-metrics-dedicated-clickhouse"

// attachMetricsSwitch reads metricsClickHouseFlag in the background (every flipt.RefreshInterval,
// until ctx ends) and hands its answer to c, when c has a dedicated reader (attachMetricsReader).
// Without one, or without FLIPT_URL, nothing is read and the populate keeps the shared reader. A
// failed read keeps the last good value (off when none) for up to flipt.DefaultMaxStale, then reads
// off (flipt.Switch.Refresh); failures are logged at most once a minute, the staleness once per outage.
func attachMetricsSwitch(ctx context.Context, cfg *config.Config, c *hydrate.MissCompute, log *slog.Logger) (*flipt.Switch, error) {
	if c == nil || c.MetricsClickHouse == nil || cfg.FliptURL == "" {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, metricsClickHouseFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", metricsClickHouseFlag, "err", err)
		}
	}
	sw.OnStale = func(age time.Duration) {
		log.Error("flag unread past its staleness bound; reads as off", "flag", metricsClickHouseFlag,
			"since_last_good", age.Round(time.Second).String())
	}
	c.MetricsClickHouseOn = sw.On
	sw.Start(ctx)
	return sw, nil
}

// descriptionMediaRawSwitch reads v1models.DescriptionMediaRawFlag in the background (every
// flipt.RefreshInterval, until ctx ends) and returns its On. Unread, unknown, stale past
// flipt.DefaultMaxStale, or without FLIPT_URL it reads off: the description filter applies.
func descriptionMediaRawSwitch(ctx context.Context, cfg *config.Config, log *slog.Logger) (func() bool, error) {
	if cfg.FliptURL == "" {
		log.Info("description media flag: no FLIPT_URL, read as off", "flag", v1models.DescriptionMediaRawFlag)
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, v1models.DescriptionMediaRawFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", v1models.DescriptionMediaRawFlag, "err", err)
		}
	}
	sw.OnStale = func(age time.Duration) {
		log.Error("flag unread past its staleness bound; reads as off", "flag", v1models.DescriptionMediaRawFlag,
			"since_last_good", age.Round(time.Second).String())
	}
	// Read once before serving: a never-read flag reads off, which would filter every description
	// on a restart while the flag is on.
	sw.Refresh(ctx)
	sw.Start(ctx)
	return sw.On, nil
}

// generationDataGate reads server.GenerationDataLoginFlag in the background for each host color, as
// the Node app evaluates it for a signed-out request (entity `anonymous`, its context with `domain`:
// server.GenerationDataContext), every flipt.RefreshInterval. A request never waits on it: until a
// color's first read, and once its last good read is older than flipt.DefaultMaxStale, a request the
// flag could change is handed back. Without FLIPT_URL nothing is read and the flag reads off (nil).
func generationDataGate(ctx context.Context, cfg *config.Config, log *slog.Logger) (*server.GenerationDataGate, error) {
	if cfg.FliptURL == "" {
		log.Info("generation data flag: no FLIPT_URL, read as off", "flag", server.GenerationDataLoginFlag)
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	g := server.NewGenerationDataGate(func(ctx context.Context, color string) (bool, error) {
		return fc.BooleanFor(ctx, server.GenerationDataLoginFlag, fliptuser.AnonymousEntityID,
			server.GenerationDataContext(color, cfg.FliptDeploymentID))
	})
	for color, sw := range g.Switches() {
		var lastLog time.Time
		sw.OnError = func(err error) {
			if now := time.Now(); now.Sub(lastLog) >= time.Minute {
				lastLog = now
				log.Warn("flag read failed; the last good value holds", "flag", server.GenerationDataLoginFlag,
					"domain", color, "err", err)
			}
		}
		sw.OnStale = func(age time.Duration) {
			log.Error("flag unread past its staleness bound; its requests are handed back",
				"flag", server.GenerationDataLoginFlag, "domain", color, "since_last_good", age.Round(time.Second).String())
		}
	}
	g.Start(ctx)
	return g, nil
}

// imageResourcesFlagMaxStale bounds how old the last good read of hydrate.ImageResourceUseWriteFlag
// may be for its "off" to count (flipt.Switch.MaxStale; the shared default is 10 minutes).
const imageResourcesFlagMaxStale = time.Minute

// imageResourcesSwitch is the switch attachImageResourcesSwitch starts over read: an "off" older than
// imageResourcesFlagMaxStale is not off (Node's lookup may have moved to the primary since), so the
// misses fall back rather than read the replica (12 refreshes at flipt.RefreshInterval). A flag Flipt
// says does not exist reads ON here, not off as flipt.Switch reads a missing flag: absent, Node's read
// may be anything, so the misses fall back (fail closed).
func imageResourcesSwitch(read func(ctx context.Context) (bool, error)) *flipt.Switch {
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) {
		on, err := read(ctx)
		if errors.Is(err, flipt.ErrFlagNotFound) {
			return true, nil
		}
		return on, err
	})
	sw.MaxStale = imageResourcesFlagMaxStale
	return sw
}

// attachImageResourcesSwitch reads hydrate.ImageResourceUseWriteFlag in the background (every
// flipt.RefreshInterval, until ctx ends) and hands c the question the image-resources miss
// computation asks: is the flag known to be off (flipt.Switch.Off), so the Node lookup reads the
// replica? Without c, FLIPT_URL or FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS nothing is read and every
// image-resources miss falls back, as before. Failures are logged at most once a minute, the
// staleness once per outage; a flag unread past imageResourcesFlagMaxStale (1 minute) is not off, so
// the misses fall back again.
//
// FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP reads the same flag for image.getGenerationData's misses
// (generationDataResources): with it on the switch is started even without c or
// FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS, and c's question is still answered only with that switch on.
func attachImageResourcesSwitch(ctx context.Context, cfg *config.Config, c *hydrate.MissCompute, log *slog.Logger) (*flipt.Switch, error) {
	compute := c != nil && cfg.ComputeImageResourcesMiss
	if cfg.FliptURL == "" || (!compute && !cfg.GenerationDataResourcesLookup) {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := imageResourcesSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, hydrate.ImageResourceUseWriteFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", hydrate.ImageResourceUseWriteFlag, "err", err)
		}
	}
	sw.OnStale = func(age time.Duration) {
		log.Error("flag unread past its staleness bound; image-resources misses fall back", "flag", hydrate.ImageResourceUseWriteFlag,
			"since_last_good", age.Round(time.Second).String())
	}
	if compute {
		c.ImageResourcesFromReplica = sw.Off
	}
	sw.Start(ctx)
	return sw, nil
}

// generationDataResources is image.getGenerationData's image-resources miss lookup: nil (every miss
// handed back) unless FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP is on and the use-write flag is read
// (sw, from attachImageResourcesSwitch).
func generationDataResources(cfg *config.Config, sources *hydrate.Sources, sw *flipt.Switch) generationdata.ResourcesLookup {
	if !cfg.GenerationDataResourcesLookup || sw == nil || sources == nil {
		return nil
	}
	return &hydrate.ImageResourceLookup{Sources: sources, FromReplica: sw.Off}
}

// personalHotLeadTimeout bounds one personal-hot-lead read on the request path: past it the page
// falls back (model-getall-personal-hot-lead-unknown), which Node answers correctly anyway.
const personalHotLeadTimeout = 250 * time.Millisecond

// personalHotLeadReader reads server.PersonalHotLeadFlag per viewer from FLIPT_URL (nil without it:
// every page that flag could lead falls back). Answers are cached per viewer (fliptuser.UserFlag).
func personalHotLeadReader(cfg *config.Config) (server.UserFlagReader, error) {
	if cfg.FliptURL == "" {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment,
		Timeout: personalHotLeadTimeout})
	if err != nil {
		return nil, err
	}
	return flipt.NewUserFlag(fc, server.PersonalHotLeadFlag), nil
}

// userHubsReader reads server.UserHubsFlag per viewer from FLIPT_URL for image.getInfinite's `hubId`
// (nil without it, or with FEED_GO_INFINITE_SERVE_INPUT_HUB_ID off: every `hubId` request falls back).
// Answers are cached per viewer (fliptuser.UserFlag); a read is bounded as the personal hot lead's is.
func userHubsReader(cfg *config.Config) (server.UserFlagReader, error) {
	if cfg.FliptURL == "" || !cfg.InfiniteServeInputHubID {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment,
		Timeout: personalHotLeadTimeout})
	if err != nil {
		return nil, err
	}
	return flipt.NewUserFlag(fc, server.UserHubsFlag), nil
}

// remixHostsWriter is the hosts cache's write-back client: the cache cluster with
// FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK on, else nil (nothing written).
func remixHostsWriter(cfg *config.Config, cache redis.UniversalClient) redis.UniversalClient {
	if !cfg.RemixGalleryHostsWriteBack {
		return nil
	}
	return cache
}

// remixPrefsFill is a remix-gallery route's hidden-preferences fill (remixgallery.Deps.HiddenFill,
// BlockedByFill) with its switch on, else nil: the hidden-preferences route's own dependencies (the same
// cache, replica, primary and bounded write-back client: one fill, one write-back), the fill on, each
// outcome counted under endpoint. config.Load refuses either switch without
// FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK, so the write-back is wired wherever it can be (never in eval
// mode or with a frozen clock: hiddenPrefsWritesBack). A block-list miss with the primary pool not opened
// still hands back.
func remixPrefsFill(on bool, base *hiddenprefs.Deps, metrics *server.Metrics, endpoint string) *hiddenprefs.Deps {
	if !on {
		return nil
	}
	d := *base
	d.FillMisses = true
	d.Observe, d.ObserveFillLatency = metrics.HiddenPrefsFillObservers(endpoint)
	return &d
}

// remixVisibilityTierKey is the key the remix-gallery visibility reads the owner's cap tier under:
// TIER_METADATA_KEY as config reads it with FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER on, else ""
// (no tier read: an answer the tier would change is handed back).
func remixVisibilityTierKey(cfg *config.Config) string {
	if !cfg.RemixGalleryVisibilityReadTier {
		return ""
	}
	return cfg.TierMetadataKey
}

// flagReader reads one per-viewer Flipt flag from FLIPT_URL (nil without it). Answers are cached per
// viewer (fliptuser.UserFlag); a read is bounded as the personal hot lead's is.
func flagReader(cfg *config.Config, key string) (server.UserFlagReader, error) {
	if cfg.FliptURL == "" {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment,
		Timeout: personalHotLeadTimeout})
	if err != nil {
		return nil, err
	}
	return flipt.NewUserFlag(fc, key), nil
}

// lastUsedMaxConns bounds the pool the lastUsedAt writes use (auth.MaxLastUsedInFlight bounds the
// writes themselves; a write waits for a connection inside its own timeout).
const lastUsedMaxConns = 2

// oauthAuditMaxConns bounds the pool the external-OAuth scope-usage audit rows use
// (server.MaxOAuthAuditInFlight bounds the inserts themselves; an insert waits for a connection inside
// its own timeout). Its own pool, never the lastUsedAt write's: a burst of OAuth calls holding the
// lastUsedAt pool's connections would stall those writes until auth.MaxLastUsedInFlight is reached, and
// then every API-key request on every route due a write would fall back (`bearer-last-used-busy`).
const oauthAuditMaxConns = 2

// openWritePool opens a pool of at most maxConns connections on the API-key write database url,
// traced with tp when set. Connections open lazily, on the first write.
func openWritePool(ctx context.Context, url string, maxConns int, tp *tracing.Provider) (*pgxpool.Pool, error) {
	pc, err := dbpool.Config(url, dbpool.Settings{MaxConns: maxConns})
	if err != nil {
		return nil, err
	}
	if tp != nil {
		pc.ConnConfig.Tracer = tracing.PgxTracer{Tracer: tp.Tracer}
	}
	return pgxpool.NewWithConfig(ctx, pc)
}

// wireOAuthAudit gives srv the external-OAuth scope-usage audit row's writer (FEED_GO_INFINITE_OAUTH_AUDIT_WRITE)
// when the switch is on and the lastUsedAt write is wired (lastUsed non-nil: never in eval mode nor with a
// frozen clock): a pool of its own on FEED_GO_API_KEY_WRITE_DATABASE_URL (oauthAuditMaxConns), opened only
// then. It returns that pool for the caller to close (nil: none opened).
func wireOAuthAudit(ctx context.Context, cfg *config.Config, srv *server.Server, lastUsed auth.Execer, tp *tracing.Provider) (*pgxpool.Pool, error) {
	if !cfg.InfiniteOAuthAuditWrite || lastUsed == nil {
		return nil, nil
	}
	p, err := openWritePool(ctx, cfg.APIKeyWriteDatabaseURL, oauthAuditMaxConns, tp)
	if err != nil {
		return nil, err
	}
	srv.OAuthAudit = p
	return p, nil
}

// lastUsedOn is whether run() opens the lastUsedAt write pool: FEED_GO_BEARER_LAST_USED_WRITE on, and
// never in eval mode nor with a frozen clock (FEED_GO_EVAL_NOW): its requests are replays, and a
// frozen now must never be written as a key's lastUsedAt.
func lastUsedOn(cfg *config.Config) bool {
	return cfg.BearerLastUsedWrite && !cfg.Eval.Mode && cfg.Eval.Now.IsZero()
}

// wireLastUsed hands k the lastUsedAt writer w and its counter (seeded at 0 for every result) when
// lastUsedOn holds and both exist, and reports whether it did. Otherwise a due write falls back
// (`bearer-last-used`).
func wireLastUsed(cfg *config.Config, k *auth.APIKeys, w auth.Execer, metrics *server.Metrics) bool {
	if !lastUsedOn(cfg) || k == nil || w == nil {
		return false
	}
	k.LastUsed = w
	k.OnLastUsed = metrics.ObserveBearerLastUsed
	metrics.SeedBearerLastUsed()
	return true
}

// clientSignalsOn is whether run() records the API-key client signals: FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL
// on, at least one of the app's thresholds set, and never in eval mode nor with a frozen clock
// (FEED_GO_EVAL_NOW): its requests are replays, and the window must be the wall clock's.
func clientSignalsOn(cfg *config.Config) bool {
	return cfg.RecordAPIKeyClientSignal && (cfg.APIKeyClientAccountsThreshold > 0 || cfg.APIKeyRejectedClientThreshold > 0) &&
		!cfg.Eval.Mode && cfg.Eval.Now.IsZero()
}

// wireClientSignals hands r the client signals on the cache cluster (cache, under prefix), counted in
// metrics (seeded at 0), when clientSignalsOn holds and r resolves API keys, and reports whether it did.
func wireClientSignals(cfg *config.Config, r *auth.Resolver, cache redis.UniversalClient, prefix string, metrics *server.Metrics, log *slog.Logger) bool {
	if !clientSignalsOn(cfg) || r == nil || r.APIKeys == nil || cache == nil {
		return false
	}
	r.ClientSignals = &auth.ClientSignals{
		Redis: cache, Prefix: prefix,
		AccountsThreshold: cfg.APIKeyClientAccountsThreshold, RejectedThreshold: cfg.APIKeyRejectedClientThreshold,
		AccountsWindow: cfg.APIKeyClientAccountsWindow,
		Observe:        metrics.ObserveAPIKeyClientSignal, Report: metrics.ReportAPIKeyClientSignal, Log: log,
	}
	metrics.SeedAPIKeyClientSignal()
	return true
}

// wirePersonalKeyAuth hands r the personal-key auth metrics (auth.PersonalKeyAuth) on the cache
// cluster (cache, under prefix), counted in metrics, read behind auth.PersonalKeyAuthFlag in the
// background, and reports whether it did: only when r resolves API keys and FLIPT_URL is set, and
// never in eval mode nor with a frozen clock (its requests are replays). Flag read failures are
// logged at most once a minute; a failed read keeps the last good value for flipt.DefaultMaxStale,
// then reads off.
func wirePersonalKeyAuth(ctx context.Context, cfg *config.Config, r *auth.Resolver, cache redis.UniversalClient, prefix string, metrics *server.Metrics, log *slog.Logger) (bool, error) {
	if r == nil || r.APIKeys == nil || cfg.FliptURL == "" || cfg.Eval.Mode || !cfg.Eval.Now.IsZero() {
		return false, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return false, err
	}
	sw := flipt.NewSwitch(func(ctx context.Context) (bool, error) { return fc.Boolean(ctx, auth.PersonalKeyAuthFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", auth.PersonalKeyAuthFlag, "err", err)
		}
	}
	sw.Start(ctx)
	r.PersonalKeyAuth = &auth.PersonalKeyAuth{
		On: sw.On, Count: metrics.CountPersonalKeyAuth, Observe: metrics.ObservePersonalKeyQueryHLL,
		Redis: cache, Prefix: prefix,
	}
	metrics.SeedPersonalKeyQueryHLL()
	return true, nil
}

// wireKeyThrottle is the failed-API-key-authentication throttle (auth.KeyThrottle) on the cache cluster
// (cache, under prefix), with the app's limits (cfg.APIKeyAuth*), counted in metrics (seeded at 0) and
// read behind auth.APIKeyAuthThrottleFlag in the background: nil unless r resolves API keys and
// FLIPT_URL is set, and never in eval mode nor with a frozen clock (its requests are replays, and the
// window must be the wall clock's). The flag is the only switch, as in the app: off (its default), the
// throttle makes no Redis call. Flag read failures are logged at most once a minute; a failed read
// keeps the last good value for flipt.DefaultMaxStale, then reads off.
func wireKeyThrottle(ctx context.Context, cfg *config.Config, r *auth.Resolver, cache redis.UniversalClient, prefix string, metrics *server.Metrics, log *slog.Logger) (*auth.KeyThrottle, error) {
	if r == nil || r.APIKeys == nil || cache == nil || cfg.FliptURL == "" || cfg.Eval.Mode || !cfg.Eval.Now.IsZero() {
		return nil, nil
	}
	fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
	if err != nil {
		return nil, err
	}
	sw := flipt.NewVariantSwitch(func(ctx context.Context) (string, error) { return fc.Variant(ctx, auth.APIKeyAuthThrottleFlag) })
	var lastLog time.Time
	sw.OnError = func(err error) {
		if now := time.Now(); now.Sub(lastLog) >= time.Minute {
			lastLog = now
			log.Warn("flag read failed; the last good value holds", "flag", auth.APIKeyAuthThrottleFlag, "err", err)
		}
	}
	sw.Start(ctx)
	metrics.SeedAPIKeyAuthThrottle()
	return &auth.KeyThrottle{
		Redis: cache, Prefix: prefix, Mode: sw.Value,
		IPThreshold: cfg.APIKeyAuthIPThreshold, NetThreshold: cfg.APIKeyAuthNetThreshold,
		Window: cfg.APIKeyAuthWindow, Cooldown: cfg.APIKeyAuthCooldown,
		Failure: metrics.CountAPIKeyAuthFailure, Throttled: metrics.CountAPIKeyAuthThrottled,
		Error: metrics.CountAPIKeyAuthThrottleError, Log: log,
	}, nil
}

// callerLimitFlagSwitch is the caller limit's flag switch over read, with KeepLastGood.
func callerLimitFlagSwitch(read func(context.Context) (flipt.VariantDetail, error)) *flipt.VariantSwitch {
	sw := flipt.NewVariantDetailSwitch(read)
	sw.KeepLastGood = true
	return sw
}

// wireCallerLimit is the signed-in tRPC caller rate limit (server.CallerLimit) on the cache cluster
// (cache: its own bounded client, callerLimitClient; under prefix), counted in metrics (seeded at 0), in
// FEED_GO_TRPC_CALLER_LIMIT's mode: off (nil), log (log-only, the flag never read), flag (callerlimit.Flag
// read in the background; FLIPT_URL required, else an error). Never in eval mode nor with a frozen clock
// (its requests are replays, and the windows must be the wall clock's). Flag read failures are logged at
// most once a minute.
func wireCallerLimit(ctx context.Context, cfg *config.Config, cache redis.UniversalClient, prefix string, metrics *server.Metrics, log *slog.Logger) (*server.CallerLimit, error) {
	if cfg.TRPCCallerLimit == config.CallerLimitOff || cfg.TRPCCallerLimit == "" || cache == nil || cfg.Eval.Mode || !cfg.Eval.Now.IsZero() {
		return nil, nil
	}
	cl := &server.CallerLimit{
		Limiter: &callerlimit.Limiter{Redis: cache, Prefix: prefix, EnforceDeadline: cfg.TRPCCallerLimitEnforceDeadline, Log: log},
		Count:   metrics.CountTRPCCallerLimit,
	}
	switch cfg.TRPCCallerLimit {
	case config.CallerLimitLog:
		cl.LogOnly = true
	case config.CallerLimitFlag:
		if cfg.FliptURL == "" {
			return nil, errors.New("FEED_GO_TRPC_CALLER_LIMIT=flag needs FLIPT_URL")
		}
		fc, err := flipt.New(flipt.Config{URL: cfg.FliptURL, ClientToken: cfg.FliptClientToken, Environment: cfg.FliptEnvironment})
		if err != nil {
			return nil, err
		}
		sw := callerLimitFlagSwitch(func(ctx context.Context) (flipt.VariantDetail, error) {
			return fc.VariantDetail(ctx, callerlimit.Flag)
		})
		var lastLog time.Time
		sw.OnError = func(err error) {
			if now := time.Now(); now.Sub(lastLog) >= time.Minute {
				lastLog = now
				log.Warn("flag read failed; the last good value holds", "flag", callerlimit.Flag, "err", err)
			}
		}
		sw.Start(ctx)
		cl.Flag = sw.Detail
	default:
		return nil, fmt.Errorf("FEED_GO_TRPC_CALLER_LIMIT %q: want off, log or flag", cfg.TRPCCallerLimit)
	}
	metrics.SeedTRPCCallerLimit()
	return cl, nil
}

// keyMissFillOn is whether apiKeys wires the principal-cache miss fill: FEED_GO_BEARER_KEY_MISS_FILL
// on, and never in eval mode nor with a frozen clock (FEED_GO_EVAL_NOW): its requests are replays, and
// a fill would read the primary and write the app's live cache at a frozen now.
func keyMissFillOn(cfg *config.Config) bool {
	return cfg.BearerKeyMissFill && !cfg.Eval.Mode && cfg.Eval.Now.IsZero()
}

// apiKeys is the resolver's API-key reader: nil with FEED_GO_BEARER_AUTH off (every API credential
// falls back). Its key-hash check (FEED_GO_BEARER_KEY_HASH_REQUIRED) is counted, seeded at 0 whatever
// the switches. With keyMissFillOn it answers a principal-cache miss from primary (Load refuses the
// switch unless the primary is open), at most cfg.BearerKeyMissFillConcurrency at once, counted under
// auth.APIKeyPrincipalCache on the cache miss and write families, whose series are seeded only then,
// so a fill that has read or written nothing reads 0 and a process with the switch off shows none.
func apiKeys(cfg *config.Config, packed *hydrate.PackedReader, primary hydrate.Querier, metrics *server.Metrics) *auth.APIKeys {
	metrics.SeedBearerKeyHash()
	if !cfg.BearerAuth {
		return nil
	}
	k := &auth.APIKeys{Cache: packed, Secret: cfg.APIKeySecret, OrchestratorToken: cfg.OrchestratorServiceToken,
		RequireKeyHash: cfg.BearerKeyHashRequired, OnKeyHash: metrics.ObserveBearerKeyHash}
	if keyMissFillOn(cfg) && primary != nil {
		k.Primary = primary
		k.MaxFills = cfg.BearerKeyMissFillConcurrency
		k.Observe = metrics.ObserveCacheMiss
		k.ObserveWrite = metrics.ObserveCacheWrite
		metrics.SeedCacheWrites([]string{auth.APIKeyPrincipalCache})
		for _, r := range []string{"computed", "error"} {
			metrics.CacheMisses.WithLabelValues(auth.APIKeyPrincipalCache, r)
		}
	}
	return k
}

// apiKeyHubByID is the by-id hub read of an API key's uncached session user
// (FEED_GO_APIKEY_SESSION_HUB_FETCH), or nil: the switch off, eval mode or a frozen clock, no
// AUTH_INTERNAL_TOKEN, or no hub base. Its base is hubFetchBase's (packages/civitai-auth/src/hub.ts):
// AUTH_HUB_INTERNAL_URL, else AUTH_JWT_ISSUER.
func apiKeyHubByID(cfg *config.Config) *authhub.ByID {
	if !cfg.APIKeySessionHubFetch || cfg.Eval.Mode || !cfg.Eval.Now.IsZero() {
		return nil
	}
	base := cfg.AuthHubInternalURL
	if base == "" {
		base = cfg.AuthIssuer
	}
	if strings.TrimSpace(cfg.AuthInternalToken) == "" || strings.TrimRight(base, "/") == "" {
		return nil
	}
	return &authhub.ByID{Base: base, Token: cfg.AuthInternalToken}
}

// opensPrimary is whether run() opens the primary pool (DATABASE_URL): only with the miss computation
// on and a written-back cache whose lookup reads the primary (hydrate.PrimaryCaches). A replica-only
// allowlist (e.g. metrics,tag-ids) never opens it.
func opensPrimary(cfg *config.Config) bool {
	return cfg.OpensPrimary()
}

// hiddenPrefsWritesBack is whether the hidden-preferences fill writes back: the switch, never in eval
// mode or with a frozen clock (as the other cache writers).
func hiddenPrefsWritesBack(cfg *config.Config) bool {
	return cfg.HiddenPrefsFieldMissWriteBack && !cfg.Eval.Mode && cfg.Eval.Now.IsZero()
}

// userCreatorWritesBack is whether user.getCreator's filled misses are written back
// (FEED_GO_USER_CREATOR_SERVE_CACHE_MISS): never in eval mode or with a frozen clock, where the fill
// still answers but the shared cache is not written.
func userCreatorWritesBack(cfg *config.Config) bool {
	return cfg.UserCreatorServeCacheMiss && !cfg.Eval.Mode && cfg.Eval.Now.IsZero()
}

// userCreatorDeps is user.getCreator's dependencies: the cache it reads, and with
// FEED_GO_USER_CREATOR_SERVE_CACHE_MISS / FEED_GO_USER_CREATOR_SERVE_USERNAME the replica, and the
// write-back's writer (nil: not written back).
func userCreatorDeps(cfg *config.Config, cache usercreator.Getter, replica usercreator.Conns, writer usercreator.Writer, m *server.Metrics) *usercreator.Deps {
	return &usercreator.Deps{Cache: cache, Prefix: cfg.CacheKeyPrefix,
		FillMisses: cfg.UserCreatorServeCacheMiss, ServeUsername: cfg.UserCreatorServeUsername,
		Replica: replica, WriteBack: writer != nil, Writer: writer,
		Observe: m.ObserveUserCreatorFill, ObserveFillLatency: m.ObserveUserCreatorFillLatency}
}

// userCreatorWriteBackClient is user.getCreator's write-back's own client to the cache
// (usercreator.Writer): boundedCacheClient at usercreator.DefaultWriteTimeout.
func userCreatorWriteBackClient(rawURL string, cluster bool) (redis.UniversalClient, error) {
	return boundedCacheClient(rawURL, cluster, usercreator.DefaultWriteTimeout)
}

// primaryPoolConfig bounds the primary pool at FEED_GO_PRIMARY_MAX_CONNS (default 4): the
// written-back miss lookups that read it (hydrate.PrimaryCaches; DESIGN.md §3.1) and, with
// FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY on, placement.getRemixGalleryVisibility's three sequential
// primary reads per request (DESIGN.md §25.4). Size it, from feed_go_db_pool_*{pool="primary"}, before
// that switch serves real traffic.
func primaryPoolConfig(cfg *config.Config) (*pgxpool.Config, error) {
	return dbpool.Config(cfg.PrimaryDatabaseURL, dbpool.Settings{MaxConns: cfg.PrimaryMaxConns})
}

// poolStatsCollector exports the replica pool's stats (pool="replica") and, when it is open, the
// primary's (pool="primary"), read at scrape time.
func poolStatsCollector(replica, primary *pgxpool.Pool) *dbpool.StatsCollector {
	c := dbpool.NewStatsCollector()
	c.Add("replica", replica)
	if primary != nil {
		c.Add("primary", primary)
	}
	return c
}

func run(log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	// Eval mode (DESIGN.md §19.7): the clock is frozen before anything reads it.
	if !cfg.Eval.Now.IsZero() {
		clock.Freeze(cfg.Eval.Now)
	}
	if cfg.Eval.Mode {
		log.Warn("EVAL MODE: hand-backs answer the stub, shadow and probe routes are off; never serve users from this pod",
			"FEED_GO_EVAL_MODE", true, "FEED_GO_EVAL_NOW", cfg.Eval.Now)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Tracing (DESIGN.md §10.3): nil = off, and then nothing below starts a span or touches a header.
	// Every span's resource carries this binary's release (service.version) beside K8S_POD_NAME.
	cfg.Tracing.ServiceVersion = version
	tp, err := tracing.Setup(ctx, cfg.Tracing)
	if err != nil {
		return err
	}
	log.Info("tracing", "FEED_GO_OTEL_ENABLED", cfg.Tracing.Enabled, "OTEL_SERVICE_NAME", cfg.Tracing.ServiceName,
		"service_version", cfg.Tracing.ServiceVersion, "K8S_POD_NAME", cfg.Tracing.PodName,
		"OTEL_TRACES_SAMPLE_RATIO", cfg.Tracing.Ratio, "FEED_GO_FALLBACK_LOG_PER_MIN", cfg.FallbackLogPerMinute,
		"FEED_GO_ERROR_LOG_PER_MIN", cfg.ErrorLogPerMinute)

	poolCfg, err := dbpool.Config(cfg.DatabaseURL, dbpool.Settings{MaxConns: cfg.DBMaxConns})
	if err != nil {
		return err
	}
	if tp != nil {
		poolCfg.ConnConfig.Tracer = tracing.PgxTracer{Tracer: tp.Tracer}
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return err
	}
	// Deferred closes run after the shutdown sequence below (servers drained, shadow samples ended).
	defer pool.Close()
	cache, err := redisClient(cfg.RedisURL, cfg.RedisCluster)
	if err != nil {
		return err
	}
	defer func() { _ = cache.Close() }()
	if tp != nil {
		cache.AddHook(tracing.RedisHook{Tracer: tp.Tracer, Client: "cache"})
	}
	// The hidden-preferences write-back's own bounded client (writeBackClient), only when it is on.
	var hiddenPrefsWriter hiddenprefs.Writer
	if hiddenPrefsWritesBack(cfg) {
		wb, err := writeBackClient(cfg.RedisURL, cfg.RedisCluster)
		if err != nil {
			return err
		}
		defer func() { _ = wb.Close() }()
		if tp != nil {
			wb.AddHook(tracing.RedisHook{Tracer: tp.Tracer, Client: "cache"})
		}
		hiddenPrefsWriter = wb
	}
	// user.getCreator's write-back's own bounded client, only when it is on.
	var userCreatorWriter usercreator.Writer
	if userCreatorWritesBack(cfg) {
		wb, err := userCreatorWriteBackClient(cfg.RedisURL, cfg.RedisCluster)
		if err != nil {
			return err
		}
		defer func() { _ = wb.Close() }()
		if tp != nil {
			wb.AddHook(tracing.RedisHook{Tracer: tp.Tracer, Client: "cache"})
		}
		userCreatorWriter = wb
	}
	// The system redis is a primary/replica set, never a cluster: through its Sentinels when
	// REDIS_SYS_SENTINELS is set, else the single REDIS_SYS_URL connection (internal/sysredis).
	sys, err := sysredis.New(sysredis.Settings{
		URL:              cfg.RedisSysURL,
		Sentinels:        cfg.RedisSysSentinels,
		SentinelName:     cfg.RedisSysSentinelName,
		SentinelPassword: cfg.RedisSysSentinelPassword,
	})
	if err != nil {
		return err
	}
	defer func() { _ = sys.Close() }()
	if tp != nil {
		sys.AddHook(tracing.RedisHook{Tracer: tp.Tracer, Client: "sys"})
	}

	reg := prometheus.NewRegistry()
	reg.MustRegister(server.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	metrics := server.NewMetrics(reg)

	packed := &hydrate.PackedReader{Redis: cache, Prefix: cfg.CacheKeyPrefix}
	sources := &hydrate.Sources{Packed: packed, Cache: cache, Replica: pool}
	var primary hydrate.Querier
	// The remix-gallery visibility's primary reads (FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY) and
	// placement.getSpace's (FEED_GO_SERVE_PLACEMENT_SPACE) share the pool.
	var remixPrimary, spacePrimary placement.Querier
	// GET /api/v1/model-versions/{id}'s `etag` check (FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG) too.
	var versionsPrimary v1models.Querier
	var primaryPool *pgxpool.Pool
	if opensPrimary(cfg) || cfg.RemixGalleryServeVisibility || cfg.ServePlacementSpace || cfg.V1ModelVersionsServeRegionEtag {
		primaryCfg, err := primaryPoolConfig(cfg)
		if err != nil {
			return err
		}
		if tp != nil {
			primaryCfg.ConnConfig.Tracer = tracing.PgxTracer{Tracer: tp.Tracer}
		}
		primaryPool, err = pgxpool.NewWithConfig(ctx, primaryCfg)
		if err != nil {
			return err
		}
		defer primaryPool.Close()
		log.Info("primary pool", "FEED_GO_PRIMARY_MAX_CONNS", cfg.PrimaryMaxConns, "max_conns", primaryCfg.MaxConns)
		if opensPrimary(cfg) {
			primary = primaryPool
		}
		if cfg.RemixGalleryServeVisibility {
			remixPrimary = primaryPool
		}
		if cfg.ServePlacementSpace {
			spacePrimary = primaryPool
		}
		if cfg.V1ModelVersionsServeRegionEtag {
			versionsPrimary = primaryPool
		}
	}
	// feed_go_db_pool_*: the replica pool's and (when open) the primary pool's acquire and conn stats.
	reg.MustRegister(poolStatsCollector(pool, primaryPool))
	// One blocked-tag list (one memo, as in Node) and one addon source for every reader.
	blocked := &feed.BlockedTags{Cache: cache, Prefix: cfg.CacheKeyPrefix}
	addons := &feed.AddonSource{Sys: sys}
	sources.Compute = missCompute(cfg, primary, metrics.ObserveCacheMiss, blocked, addons.Addons)
	attachWriteObservers(cfg, sources.Compute, metrics, log)
	if err := attachMetricsReader(cfg, sources.Compute, tp); err != nil {
		var dedicated errDedicatedReader
		if errors.As(err, &dedicated) {
			log.Error("dedicated metrics clickhouse reader not configured; metric-hash populates keep the shared reader", "err", err)
		} else {
			log.Error("clickhouse reader not configured; metric-hash misses fall back", "err", err)
		}
	}
	attachMetricsFullWait(cfg, sources.Compute, metrics.ObserveMetricsFullWait)
	if cfg.AsPostsMetricsFullWait {
		on := sources.Compute != nil && sources.Compute.MetricsFullWait != nil
		slots := 0
		if on {
			slots = sources.Compute.MetricsFullWait.Max()
		}
		log.Info("as-posts metrics full wait", "FEED_GO_AS_POSTS_METRICS_FULL_WAIT", true, "active", on,
			"FEED_GO_METRICS_FULL_WAIT_MAX", slots)
	}
	metricsSwitch, err := attachMetricsSwitch(ctx, cfg, sources.Compute, log)
	if err != nil {
		log.Error("flag not read; metric-hash populates keep the shared clickhouse", "flag", metricsClickHouseFlag, "err", err)
	}
	resourcesSwitch, err := attachImageResourcesSwitch(ctx, cfg, sources.Compute, log)
	if err != nil {
		log.Error("flag not read; image-resources misses fall back", "flag", hydrate.ImageResourceUseWriteFlag, "err", err)
	}
	log.Info("image-resources misses", "FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS", cfg.ComputeImageResourcesMiss,
		"FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP", cfg.GenerationDataResourcesLookup,
		"computed_while_flag_off", sources.Compute != nil && sources.Compute.ImageResourcesFromReplica != nil,
		"generation_data_looked_up_while_flag_off", resourcesSwitch != nil && cfg.GenerationDataResourcesLookup,
		"flag", hydrate.ImageResourceUseWriteFlag)
	log.Info("dedicated metrics clickhouse", "configured", sources.Compute != nil && sources.Compute.MetricsClickHouse != nil,
		"flag_read", metricsSwitch != nil, "CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS", cfg.MetricsClickHouseRequestTimeout.Milliseconds())
	// Under the env names, so a value that disagrees with the Node side's flag (frame-cache-negative)
	// or with the rollout step (DESIGN.md §3.1) is visible in the startup log.
	log.Info("cache misses", "FEED_GO_COMPUTE_MISSES", cfg.ComputeMisses, "FEED_GO_CACHE_WRITEBACK", cfg.CacheWriteBack.Names(),
		"primary_db", primary != nil, "FEED_GO_CACHE_WRITE_LOG_PER_MIN", cfg.CacheWriteLogPerMinute,
		"FEED_GO_FRAME_CACHE_NEGATIVE", cfg.FrameCacheNegative, "clickhouse_metrics", sources.Compute != nil && sources.Compute.ClickHouse != nil,
		"FEED_GO_CLICKHOUSE_TIMEOUT_MS", cfg.ClickHouseTimeout.Milliseconds(), "FEED_GO_METRICS_LOCK_WAIT_MS", cfg.MetricsLockWait.Milliseconds(),
		"FEED_GO_CLICKHOUSE_MAX_IN_FLIGHT", cfg.ClickHouseMaxInFlight)
	degraded := &server.RevocationDegradedReporter{Log: log, Counter: metrics.RevocationDegraded}
	// SESSION_REVOCATION_CACHE=off|0|false turns the marker record off (the plain fail-open), as in the app.
	var markers *auth.MarkerCache
	if cfg.RevocationMarkerCache {
		markers = auth.NewMarkerCache(auth.MarkerCacheMaxEntries)
	}
	verifier := &auth.Verifier{
		Issuer: cfg.AuthIssuer, JWKSURL: cfg.AuthJWKSURI, RequireIat0: cfg.AuthRequireIat0,
		RefreshInterval: cfg.JWKSRefresh,
		MaxStaleness:    cfg.JWKSMaxStaleness,
		// Called once per stale episode: every session verifies as signed out until a fetch succeeds.
		OnStale: func(age time.Duration) {
			metrics.JWKSStale.Inc()
			log.Error("jwks key set dropped: no successful fetch within the maximum staleness; sessions verify as signed out",
				"age", age.String(), "max", cfg.JWKSMaxStaleness.String())
		},
		OnRefresh: func(err error) {
			if err != nil {
				metrics.JWKSRefresh.WithLabelValues("error").Inc()
				log.Warn("jwks refresh failed; keeping the last good key set", "err", err)
				return
			}
			metrics.JWKSRefresh.WithLabelValues("ok").Inc()
		},
	}
	// Periodic refresh, so a signing key the hub removed stops verifying; ends with ctx (SIGTERM).
	go verifier.Run(ctx)
	resolver := &auth.Resolver{
		Verifier:            verifier,
		Revocation:          &auth.Revocation{Redis: sys, Timeout: cfg.SysReadTimeout, Markers: markers, OnDegraded: degraded.Report},
		Sessions:            packed,
		CookieNames:         cfg.CookieNames,
		OnSlot:              func(slot string) { metrics.SessionCookieSlot.WithLabelValues(slot).Inc() },
		ModerationAccountID: cfg.ModerationAccountID,
		HubFetch:            cfg.SessionHubFetch,
	}
	if cfg.SessionHubFetch {
		resolver.Hub = &authhub.Client{Issuer: cfg.AuthIssuer, JWKSURI: cfg.AuthJWKSURI, InternalURL: cfg.AuthHubInternalURL}
	}
	log.Info("session hub fetch", "FEED_GO_SESSION_HUB_FETCH", cfg.SessionHubFetch, "AUTH_HUB_INTERNAL_URL_set", cfg.AuthHubInternalURL != "")
	// An API key's uncached user read from the hub by id (getSessionUserById); the secret is never logged.
	if resolver.HubByID = apiKeyHubByID(cfg); resolver.HubByID != nil {
		resolver.OnHubByID = metrics.ObserveAPIKeySessionHub
		metrics.SeedAPIKeySessionHub()
	}
	log.Info("api key session hub fetch", "FEED_GO_APIKEY_SESSION_HUB_FETCH", cfg.APIKeySessionHubFetch,
		"active", resolver.HubByID != nil, "AUTH_INTERNAL_TOKEN_set", strings.TrimSpace(cfg.AuthInternalToken) != "")
	// API keys resolved from the app's principal cache (DESIGN.md §4.2); off, every one falls back.
	resolver.APIKeys = apiKeys(cfg, packed, primary, metrics)
	// The secrets themselves are never logged: only whether each is set.
	log.Info("api keys", "FEED_GO_BEARER_AUTH", cfg.BearerAuth, "NEXTAUTH_SECRET_set", strings.TrimSpace(cfg.APIKeySecret) != "",
		"ORCHESTRATOR_SERVICE_TOKEN_set", strings.TrimSpace(cfg.OrchestratorServiceToken) != "",
		"FEED_GO_BEARER_KEY_MISS_FILL", cfg.BearerKeyMissFill, "key_miss_fill_active", resolver.APIKeys != nil && resolver.APIKeys.Primary != nil,
		"FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY", cfg.BearerKeyMissFillConcurrency,
		"FEED_GO_BEARER_KEY_HASH_REQUIRED", cfg.BearerKeyHashRequired, "eval_mode", cfg.Eval.Mode)
	deps := &feed.Deps{
		DB:       pool,
		Cache:    &feed.QueryCache{Redis: cache, Prefix: cfg.CacheKeyPrefix, Enabled: cfg.ImageQueryCache},
		Hydrator: sources,
		Model3Ds: sources,
		Gallery:  &feed.GalleryStore{Cache: cache, Prefix: cfg.CacheKeyPrefix, DB: pool},
		Addons:   addons,
		Blocked:  blocked,
		// A gallery request with a postId resolves the post's model for its gates (FEED_GO_GALLERY_SERVE_INPUT_POST_ID).
		Models: sources,
		// The gallery's creator scope resolves a `username` on the replica (FEED_GO_GALLERY_SERVE_INPUT_USER).
		Usernames: sources,
		// The gallery's `newCreators` reads the boards' cached entries, read-only (FEED_GO_GALLERY_SERVE_FILTER_KEYS).
		NewCreators: &feed.NewCreatorBoards{Cache: cache, Prefix: cfg.CacheKeyPrefix},
		// A gallery-settings miss rebuilt as Node does (FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS).
		GalleryHolds: sources,
		Config: feed.Config{
			CreatorPromotions:       feed.ParsePromotionAudience(cfg.CreatorPromotion),
			LazyPostImages:          cfg.LazyPostImages,
			ImageIndexFeed:          cfg.ImageIndexFeed,
			PrioritizedVersionCache: cfg.PrioritizedVersionCache,
			VisibleDecorationEvents: cfg.DecorationEvents,
			CompletionConcurrency:   cfg.CompletionConcurrency,
			Gallery: feed.GalleryPorts{
				Scheduled: cfg.GalleryServeInputScheduled, PostID: cfg.GalleryServeInputPostID,
				StrippedKeys: cfg.GalleryServeStrippedKeys, Hidden: cfg.GalleryServeInputHidden,
				Creator: cfg.GalleryServeInputUser, SettingsMiss: cfg.GalleryServeGallerySettingsMiss,
				FilterKeys:    cfg.GalleryServeFilterKeys,
				UnmappedSorts: cfg.GalleryAnswerUnmappedSorts,
			},
		},
	}
	// The hourly API-key lastUsedAt write (FEED_GO_BEARER_LAST_USED_WRITE), through its own pool.
	var lastUsed auth.Execer
	if lastUsedOn(cfg) && resolver.APIKeys != nil {
		lastUsedPool, err := openWritePool(ctx, cfg.APIKeyWriteDatabaseURL, lastUsedMaxConns, tp)
		if err != nil {
			return err
		}
		defer lastUsedPool.Close()
		// Deferred after the close, so it runs first: the writes in flight finish before the pool closes.
		defer resolver.APIKeys.WaitLastUsed()
		lastUsed = lastUsedPool
	}
	log.Info("api key lastUsedAt write", "FEED_GO_BEARER_LAST_USED_WRITE", cfg.BearerLastUsedWrite,
		"active", wireLastUsed(cfg, resolver.APIKeys, lastUsed, metrics), "eval_mode", cfg.Eval.Mode)
	// The app's API-key client signals, recorded for the requests answered here.
	log.Info("api key client signals", "FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL", cfg.RecordAPIKeyClientSignal,
		"active", wireClientSignals(cfg, resolver, cache, cfg.CacheKeyPrefix, metrics, log),
		"API_KEY_CLIENT_ACCOUNTS_THRESHOLD", cfg.APIKeyClientAccountsThreshold,
		"API_KEY_REJECTED_CLIENT_THRESHOLD", cfg.APIKeyRejectedClientThreshold,
		"API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS", int(cfg.APIKeyClientAccountsWindow.Seconds()), "eval_mode", cfg.Eval.Mode)
	if resolver.ClientSignals != nil {
		// Deferred: the signals in flight finish (each call is bounded) before the cache client closes.
		defer resolver.ClientSignals.Wait()
	}
	// The personal-key auth metrics, behind their Flipt flag.
	pka, err := wirePersonalKeyAuth(ctx, cfg, resolver, cache, cfg.CacheKeyPrefix, metrics, log)
	if err != nil {
		return err
	}
	log.Info("personal key auth metrics", "flag", auth.PersonalKeyAuthFlag, "active", pka, "eval_mode", cfg.Eval.Mode)
	if resolver.PersonalKeyAuth != nil {
		// Deferred: the adds in flight finish (each call is bounded) before the cache client closes.
		defer resolver.PersonalKeyAuth.Wait()
	}
	// Without FEED_SERVICE_URL the Node app answers from Postgres (feedPrimaryAvailable() false: local
	// development only); with the index flag mirrored on, those requests fall back here instead.
	if cfg.FeedServiceURL != "" {
		// Fetch bounds each call (feedsvc.Timeout); the transport keeps enough idle connections for
		// the shadow workers' bounded completion fan-out, so a burst does not open new ones per call.
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.MaxIdleConnsPerHost = 16
		deps.Feed = &feedsvc.Client{BaseURL: cfg.FeedServiceURL, HTTP: &http.Client{Transport: tr}}
	}
	// The REST /api/v1/images shadow shares the feed client, the replica, the caches and the addons.
	v1 := &feed.V1Deps{
		Feed:    deps.Feed,
		Sources: sources,
		Gallery: deps.Gallery,
		Rows: func(ctx context.Context, q feed.ImagesQuery) ([]feed.RawImage, error) {
			return feed.FetchRows(ctx, pool, deps.Cache, q.Build())
		},
		Addons:        deps.Addons.Addons,
		Blocked:       blocked,
		ImageLocation: cfg.ImageLocation,
		// FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY: an empty hydrate is the app's empty page.
		ServeFeedHydrateEmpty: cfg.V1ImagesServeFeedHydrateEmpty,
		// The Node app this service shadows is the production build (isProd): nextPage on https://<host>.
		NodeProduction: true,
		// The shapes behind their own switches: computed in the shadow and served alike.
		Ports: feed.V1Ports{
			ImageID: cfg.V1ImagesServeImageID, ModelOnly: cfg.V1ImagesServeModelOnly, UnknownKeys: cfg.V1ImagesIgnoreUnknownKeys,
			Tags: cfg.V1ImagesServeTags, BaseModels: cfg.V1ImagesServeBaseModels, WithTags: cfg.V1ImagesServeWithTags,
			RepeatedFilters: cfg.V1ImagesServeRepeatedFilters, UnmappedSorts: cfg.V1ImagesServeUnmappedSorts,
			HotAsReactions:    cfg.V1ImagesServeHotAsReactions,
			AnswerRepeatedKey: cfg.V1ImagesAnswerRepeatedKey, AnswerInputBool: cfg.V1ImagesAnswerInputBool,
			AnswerSort: cfg.V1ImagesAnswerSort, AnswerBaseModels: cfg.V1ImagesAnswerBaseModels,
			AnswerInputNumber: cfg.V1ImagesAnswerInputNumber, AnswerInputUsername: cfg.V1ImagesAnswerInputUsername,
			AnswerInputPeriod: cfg.V1ImagesAnswerInputPeriod, AnswerInputType: cfg.V1ImagesAnswerInputType,
			AnswerInputIDs: cfg.V1ImagesAnswerInputIDs, AnswerTags: cfg.V1ImagesAnswerTags,
			AnswerDateCursor: cfg.V1ImagesAnswerDateCursor, AnswerInputFraction: cfg.V1ImagesAnswerInputFraction,
			AnswerInputSpelling: cfg.V1ImagesAnswerInputSpelling, AnswerInputRouting: cfg.V1ImagesAnswerInputRouting,
		},
	}
	if cfg.V1ImagesServeGallerySettingsMiss {
		// An absent gallery-settings key's hold, as image.getInfinite's switch computes it (lag-aware;
		// FEED_GO_COMPUTE_MISSES off: nil Compute, so it falls back).
		v1.Gallery = feed.HoldComputingGallery(deps.Gallery, sources)
	}
	// The image.getInfinite shadow shares all of the gallery's dependencies, plus the post→version /
	// version→model caches and the username lookup the REST port reads, and the blocked tag list.
	infinite := &feed.InfiniteDeps{
		Deps: deps,
		// FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY: an empty hydrate is the app's empty page.
		ServeFeedHydrateEmpty: cfg.InfiniteServeFeedHydrateEmpty,
		Sources:               sources,
		Blocked:               blocked,
		// `newCreators`: the "new & upcoming" boards' cached entries, read-only.
		NewCreators: &feed.NewCreatorBoards{Cache: cache, Prefix: cfg.CacheKeyPrefix},
		Ports: feed.InfinitePorts{
			PublishedOnly:       cfg.InfiniteServeInputPublishedOnly,
			PostIDs:             cfg.InfiniteServeInputPostIDs,
			SortRandom:          cfg.InfiniteServeSortRandom,
			GallerySettingsMiss: cfg.InfiniteServeGallerySettingsMiss,
			HubID:               cfg.InfiniteServeInputHubID,
			JudgeScore:          cfg.InfiniteServeJudgeScore,
			HatTurfIgnored:      cfg.InfiniteServeHatTurfIgnored,
			HatTurf:             cfg.InfiniteServeHatTurf,
			ShowcaseMiss:        cfg.InfiniteServeShowcaseMiss,
			// FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR: a VIEW contributor's collection page.
			CollectionContributor: cfg.InfiniteServeCollectionContributor,
			// FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT: each image's cached meta for 'metaSelect'.
			MetaSelect:       cfg.InfiniteServeIncludeMetaSelect,
			NotPublished:     cfg.InfiniteServeInputNotPublished,
			Scheduled:        cfg.InfiniteServeInputScheduled,
			JumpTo:           cfg.InfiniteServeInputJumpTo,
			IncludeBaseModel: cfg.InfiniteServeInputIncludeBaseModel,
			Hidden:           cfg.InfiniteServeInputHidden,
			ImageID:          cfg.InfiniteServeInputImageID,
			UnknownKey:       cfg.InfiniteServeInputUnknownKey,
			NextCursor:       cfg.InfiniteServeInputNextCursor,
			WithTags:         cfg.InfiniteServeInputWithTags,
			ClientKeys:       cfg.InfiniteServeInputClientKeys,
			// FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB: the viewer's own media tab, on the Postgres path.
			OwnMediaTab: cfg.InfiniteServeOwnMediaTab,
		},
		// A collection's Random seed: the system redis key, read-only.
		RandomSeed: &feed.RandomSeed{Sys: sys},
		// A gallery-settings miss's hold, from the replica (lag-aware; FEED_GO_COMPUTE_MISSES off: nil
		// Compute, so it falls back).
		GalleryHolds: sources,
	}
	if cfg.V1ImagesServeUsernameMiss && primary != nil {
		// A replica `username` miss on GET /api/v1/images (FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS), read as
		// findUserIdByUsername and getAllImagesUncaptured read their dbWrite fallback; each read counted.
		v1.Primary = primary
		v1.ObserveUsernameMiss = func(outcome string) {
			metrics.V1ImagesUsernameMiss.WithLabelValues(server.EndpointV1Images, outcome).Inc()
		}
	}
	if cfg.InfiniteServeUsernameMiss && primary != nil {
		// A replica `username` miss (FEED_GO_INFINITE_SERVE_USERNAME_MISS), read as findUserIdByUsername
		// reads its dbWrite fallback.
		infinite.Primary = primary
	}
	// The model.getAll shadow shares the replica, the cache readers, the gallery settings and the
	// addons; its own flags are mirrored by FEED_GO_* variables (DESIGN.md §15.3).
	// One EventLog, so shape 5's failure line shares the server's limiter.
	events := &server.EventLog{Log: log, FallbackPerMinute: cfg.FallbackLogPerMinute, ErrorPerMinute: cfg.ErrorLogPerMinute}
	models := &modelfeed.Deps{
		DB:      pool,
		Sources: sources,
		Gallery: deps.Gallery,
		Addons:  deps.Addons.Addons,
		Blocked: blocked,
		Config: modelfeed.Config{
			BaseModelMetrics:        cfg.BaseModelFeedMetrics,
			ImagesSlim:              cfg.ModelImagesSlim,
			CoverageNext:            cfg.CoverageNext,
			LoadingOpenToAll:        cfg.LoadingOpenToAll,
			VisibleDecorationEvents: cfg.DecorationEvents,
			Ports: modelfeed.Ports{IDs: cfg.GetAllServeInputIDs, Followed: cfg.GetAllServeInputFollowed, HidePaid: cfg.GetAllServeHidePaid,
				NewCreators: cfg.GetAllServeInputNewCreators, PublishedRange: cfg.GetAllServeInputPublishedRange,
				Query: cfg.GetAllServeInputQuery, Hidden: cfg.GetAllServeInputHidden, RecentlyAdded: cfg.GetAllServeSortRecentlyAdded,
				SupportsGeneration: cfg.GetAllServeInputSupportsGeneration, IsFeatured: cfg.GetAllServeInputIsFeatured,
				Availability: cfg.GetAllServeInputAvailability, Page: cfg.GetAllServeInputPage,
				UnknownKeys: cfg.GetAllServeInputUnknownKey, Pending: cfg.GetAllServeInputPending,
				NullParity: cfg.GetAllNullParity, PoiMinorOnly: cfg.GetAllServeInputPoiMinorOnly,
				Price: cfg.GetAllServePrice, Downloadable: cfg.GetAllServeInputDownloadable,
				CreatorQuery: cfg.GetAllServeInputCreatorQuery, CollectionQuery: cfg.GetAllServeInputCollectionQuery},
			ServeUserCosmeticsMiss:   cfg.GetAllServeUserCosmeticsMiss,
			ServeMembershipMiss:      cfg.GetAllServeMembershipMiss,
			ServeGallerySettingsMiss: cfg.GetAllServeGallerySettingsMiss,
			ServeLevelAbsent:         cfg.GetAllServeLevelAbsent,
			ServePersonalLeadFailed:  cfg.GetAllServePersonalLeadFailed,
			ServePendingHeld:         cfg.GetAllServePendingHeld,
			HandBackPendingHeld:      cfg.GetAllHandBackPendingHeld,
		},
		// A gallery-settings miss's hold, as image.getInfinite's switch computes it (lag-aware;
		// FEED_GO_COMPUTE_MISSES off: nil Compute, so it falls back).
		GalleryHolds: sources,
		// `newCreators`: the "new & upcoming" boards' cached entries, read-only (the image feed's reader).
		NewCreators: infinite.NewCreators,
		// `isFeatured`: getFeaturedModels' cached entry, read-only (FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED).
		Featured: &modelfeed.PackedFeaturedModels{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		// `pending`: the pending image read's tag ids (tagIdsForImagesCache, misses computed as the
		// version-images read computes them; FEED_GO_GETALL_SERVE_INPUT_PENDING).
		PendingTags: sources,
		// A flagged viewer's cached personal Hot lead, read-only, for their later pages
		// (FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR).
		PersonalLeads: &modelfeed.PackedPersonalLeads{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED's cases, counted with the store's.
		ObservePersonalLead: metrics.ObservePersonalLeadMiss,
		// Page 1's lead compute wall time by outcome, and its budget exits.
		ObservePersonalLeadCompute: metrics.ObservePersonalLeadCompute,
		// A flagged viewer's page 1 lead (FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1): the same cache entry,
		// written as Node writes it; the candidate list and hidden preferences from the cache, the stake and
		// recent follows from the replica. Read only when the switch marks a page.
		PersonalLeadPage1: &modelfeed.PersonalLeadPage1{
			Cache: &modelfeed.PackedPersonalLeads{Redis: cache, Prefix: cfg.CacheKeyPrefix},
			Sources: &modelfeed.PersonalLeadStore{Redis: cache, Prefix: cfg.CacheKeyPrefix, DB: pool,
				// The candidate list and hidden-preferences misses answered as Node answers them
				// (FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS / _HIDDEN_MISS); the block lists' fill
				// reads the primary (nil when it is not opened: such a miss still hands back).
				ServeCandidatesMiss: cfg.GetAllServePersonalLeadCandidatesMiss,
				ServeHiddenMiss:     cfg.GetAllServePersonalLeadHiddenMiss,
				Primary:             primary,
				Observe:             metrics.ObservePersonalLeadMiss},
		},
	}
	// Shape 5 of a multi-pick Hot page (modelfeed.MultiBaseMergeFlag): its read-only transaction on the
	// replica pool, its switch (nil without FLIPT_URL: off), and its outcomes.
	models.Tx = pool
	models.ObserveMultiBaseMerge = metrics.ObserveMultiBaseMerge
	models.LogMultiBaseMerge = events.MultiBaseMerge
	mergeSwitch, err := multiBaseMergeSwitch(ctx, cfg, log)
	if err != nil {
		return err
	}
	if mergeSwitch != nil {
		models.MultiBaseMerge = mergeSwitch
	}
	if cfg.GetAllServeUsernameMiss && primary != nil {
		// A replica creator-name miss on model.getAll (FEED_GO_GETALL_SERVE_USERNAME_MISS), read as
		// getModelsRaw reads its dbWrite fallback.
		models.Primary = primary
	}
	// The model.getAssociatedResourcesCardData shadow shares model.getAll's deps, plus the viewer's
	// hidden-user caches, the generation gate rules (system redis) and the creator-promotions mirror.
	associated := &modelfeed.AssocDeps{
		Deps:       models,
		Prefs:      &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		Gates:      &modelfeed.SysGateRules{Sys: sys},
		Promotions: feed.ParsePromotionAudience(cfg.CreatorPromotion),
		// A Wildcards card's visible System wildcard set, on the replica (read only with the viewer's
		// `wildcards` flag on: Server.WildcardsReader).
		WildcardSets: &modelfeed.ReplicaWildcardSets{DB: models.DB},
	}
	// The REST /api/v1/models shadows read the replica and the caches (read-only) the same way.
	mc := config.LoadV1Models()
	if err := mc.Validate(cfg.BearerAuth); err != nil {
		return err
	}
	// Eval mode opens no primary and wires no key-miss fill: turn off the V1Models switches that need
	// either (Load did Config's) before the validators below would refuse them. After Validate, so a
	// switch missing its own prerequisite still refuses.
	forced, err := cfg.ForceEvalOffV1Models(&mc)
	if err != nil {
		return err
	}
	if len(forced) > 0 {
		log.Warn(config.EvalForcedOffMessage(forced))
	}
	// The list's text search reads the search index the Node app reads (SEARCH_HOST): answered in the
	// shadow whenever it is configured, served only with FEED_GO_V1_MODELS_SERVE_QUERY.
	var search v1models.ModelSearcher
	// model.getResourceSelect reads the same backend's whole documents (SearchRaw: not the model
	// search's circuit or slot, as Node's picker call is on a limiter of its own; see SearchRaw).
	var rawSearch resourceselect.Searcher
	if mc.SearchHost != "" {
		mcl, err := newModelSearchClient(mc, log)
		if err != nil {
			return err
		}
		// The Node app's circuit settings; a rejected call (circuit open, concurrency cap) is handed
		// back as `v1-models-query` and counted here.
		mcl.SetCircuit(mc.CircuitTripThreshold, mc.CircuitWindow, mc.CircuitCooldown)
		mcl.OnReject = func(why string) { metrics.SearchRejected.WithLabelValues(why).Inc() }
		search = mcl
		rawSearch = mcl
	}
	log.Info("GET /api/v1/models text search", "configured", search != nil, "serve", mc.ServeQuery)
	// model.getAll's text search reads the same index through the same guarded client (one limiter and
	// circuit per process, as the Node app's search backend); nil: `query` falls back.
	if search != nil {
		models.Search = search
	}
	if err := mc.ValidateMisses(cfg.ComputeMisses); err != nil {
		return err
	}
	if err := mc.ValidateOrigin(); err != nil {
		return err
	}
	if err := mc.ValidateModelVersionsParityKeys(cfg.ParityReplaySecret); err != nil {
		return err
	}
	if cfg.V1ModelVersionsServeRegionEtag && !mc.ServeModelVersions {
		return errors.New("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG is on without FEED_GO_SERVE_V1_MODEL_VERSIONS: the route computes nothing, so it would answer no region, etag or conditional request")
	}
	if err := cfg.ValidateInfiniteUsernameMiss(opensPrimary(cfg)); err != nil {
		return err
	}
	if err := cfg.ValidateGetAllUsernameMiss(opensPrimary(cfg)); err != nil {
		return err
	}
	if err := cfg.ValidateGetAllUnknownKey(cfg.BearerAuth); err != nil {
		return err
	}
	if err := cfg.ValidateV1ImagesInput(); err != nil {
		return err
	}
	if err := cfg.ValidateV1ImagesUsernameMiss(opensPrimary(cfg)); err != nil {
		return err
	}
	if err := mc.ValidateUsernameMiss(opensPrimary(cfg)); err != nil {
		return err
	}
	if err := mc.ValidateOAuthKey(keyMissFillOn(cfg)); err != nil {
		return err
	}
	if err := mc.ValidateImagesOAuthKey(keyMissFillOn(cfg)); err != nil {
		return err
	}
	if err := mc.ValidateSearchOAuthKey(keyMissFillOn(cfg)); err != nil {
		return err
	}
	if err := mc.ValidateOwnList(); err != nil {
		return err
	}
	// The block-app origin allow-list `[id]` reads with FEED_GO_V1_MODELS_SERVE_ORIGIN (the replica, as
	// the app reads it); built only with the switch on.
	var blockOrigins *v1models.BlockOrigins
	if mc.ServeOrigin {
		blockOrigins = v1models.NewBlockOrigins(v1models.BlockOriginsConfig{
			AllowedOrigins: mc.BlockAllowedOrigins, AppsDomain: mc.AppsDomain, PreviewDomain: mc.PreviewDomain,
			// FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS: canonical IPv4 and comma hosts decided as WHATWG does.
			Hosts: mc.OriginHosts,
		}, v1models.ReadOauthClientOrigins(pool), nil)
		blockOrigins.Log = log
		if n := blockOrigins.EnvUnknown(); n > 0 {
			log.Warn("BLOCK_ALLOWED_ORIGINS holds entries not normalized here: every [id] request with an Origin falls back (v1-models-origin-list)", "entries", n)
		}
	}
	descriptionMediaRaw, err := descriptionMediaRawSwitch(ctx, cfg, log)
	if err != nil {
		return err
	}
	v1Models := &server.V1ModelsDeps{
		Deps: &v1models.Deps{
			DescriptionMediaRaw: descriptionMediaRaw,
			DB:                  pool,
			Packed:              packed,
			Sources:             sources,
			Gallery:             deps.Gallery,
			Addons:              deps.Addons.Addons,
			Blocked:             blocked,
			Search:              search,
			Primary:             primary,
			Config: v1models.Config{
				ServeQuery:           mc.ServeQuery,
				ImageLocation:        cfg.ImageLocation,
				BaseURL:              mc.BaseURL,
				CoverageNext:         cfg.CoverageNext,
				BaseModelFeedMetrics: cfg.BaseModelFeedMetrics,
				ComputeMisses:        cfg.ComputeMisses,
				ServeDataMiss:        mc.ServeDataMiss,
				ServeTagsMiss:        mc.ServeTagsMiss,
				ServeTagNameStale:    mc.ServeTagNameStale,
				ServeShowcaseMiss:    mc.ServeShowcaseMiss,
				ServeFilesMiss:       mc.ServeFilesMiss,
				ServeFilename:        mc.ServeFilename,
				AnswerNotFound:       mc.AnswerNotFound,
				// The list filters and misses served behind their own switches (off: the old fallback).
				ServeAllowCommercialUse:  mc.ServeAllowCommercialUse,
				ServePaidAccess:          mc.ServePaidAccess,
				ServeSupportsGeneration:  mc.ServeSupportsGeneration,
				ServeGallerySettingsMiss: mc.ServeGallerySettingsMiss,
				ServeMembershipMiss:      mc.ServeMembershipMiss,
				// The list's input answers and ports (off: the old fallback).
				AnswerInputEnum:         mc.AnswerInputEnum,
				AnswerSort:              mc.AnswerSort,
				AnswerSortRecentlyAdded: mc.AnswerSortRecentlyAdded,
				AnswerInputBool:         mc.AnswerInputBool,
				AnswerIDs:               mc.AnswerIDs,
				AnswerQuery:             mc.AnswerQuery,
				// FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY / _SERVE_FAVORITES_MISSING (off: the old fallback).
				AnswerSearchBusy:      mc.AnswerSearchBusy,
				ServeFavoritesMissing: mc.ServeFavoritesMissing,
				ServeQueryCursor:      mc.ServeQueryCursor,
				ServeUsernameMiss:     mc.ServeUsernameMiss,
				// FEED_GO_V1_MODELS_SERVE_TAG_UNICODE: the tag's blocked-name test with JS's lowercasing.
				ServeTagUnicode: mc.ServeTagUnicode,
				// The answers to a query or cursor the app certainly refuses (off: the old fallback).
				AnswerMalformed: mc.AnswerMalformed,
				AnswerCursor:    mc.AnswerCursor,
				// The list filters served behind their own switches (off: the old fallback).
				ServeFilters:      mc.ServeFilters,
				ServeAvailability: mc.ServeAvailability,
				ServeUser:         mc.ServeUser,
				ServeTagname:      mc.ServeTagname,
				// The price range, the Download Available filter and the owner view of a description (off: the old fallback).
				ServePrice:            mc.ServePrice,
				ServeDownloadable:     mc.ServeDownloadable,
				ServeDescriptionOwner: mc.ServeDescriptionOwner,
				// A lone empty baseModels, followed with no user, fromPlatform (off: the old fallback).
				ServeBaseModelsEmpty:   mc.ServeBaseModelsEmpty,
				ServeFollowedSignedOut: mc.ServeFollowedSignedOut,
				ServeFromPlatform:      mc.ServeFromPlatform,
				// Number()-spelled ids, lenient percent-decoding, the `[id]` segment's schema (off: the old fallback).
				ServeIDsNumber:     mc.ServeIDsNumber,
				ServeQueryEncoding: mc.ServeQueryEncoding,
				// FEED_GO_V1_MODELS_SERVE_QUERY_UTF8: escaped bytes that are not UTF-8 read as URLSearchParams reads them.
				ServeQueryUTF8:     mc.ServeQueryUTF8,
				AnswerID:           mc.AnswerID,
				IDAnswerLagFlagged: mc.IDAnswerLagFlagged,
				// FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED: a dropped statement row's 404 (off: `rows-dropped`).
				IDAnswerRowsDropped: mc.IDAnswerRowsDropped,
				// FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT: a rules drift on a hand-back-off route
				// answered with every Training Data file left out (off: `v1-models-training-data-drift`).
				TrainingDataDriftOmit: mc.TrainingDataDriftOmit,
				// FEED_GO_V1_MODELS_SERVE_OWN_USERNAME: a viewer's own username filter.
				ServeOwnUsername: mc.ServeOwnUsername,
				// FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT: a favorites list sorted Recently Added.
				ServeOwnListRecent: mc.ServeOwnListRecent,
				Production:         true,
				RedHosts:           v1models.RedHosts(cfg.HostPrimaries["red"], cfg.Hosts["red"]),

				PrototypeKeysFallBack: mc.PrototypeKeysFallBack,
			},
		},
		Users: sources,
		Rules: &v1models.TrainingDataRules{Redis: cache, Prefix: cfg.CacheKeyPrefix},
	}
	// POST /api/search/* (DESIGN.md §18): the shadow reshapes the backend response Node recorded and needs
	// none of this; the public route (FEED_GO_SERVE_SEARCH) calls the search backend Node calls and keeps
	// Node's rate-limit windows on the cache cluster.
	sc := config.LoadSiteSearch()
	if err := sc.Validate(); err != nil {
		return err
	}
	if err := sc.ValidateUnknownKey(cfg.BearerAuth); err != nil {
		return err
	}
	searchDeps := &server.SearchDeps{Rate: cache, KeyPrefix: cfg.CacheKeyPrefix}
	searchProfanity, err := searchProfanityChecker(cfg, sc, cache, reg)
	if err != nil {
		return err
	}
	if sc.Host != "" {
		cl, err := newSiteSearchClient(sc, log)
		if err != nil {
			return err
		}
		searchDeps.Upstream = cl
	}
	log.Info("site-search backend call", "fast_decode", sc.FastDecode, "accept_br", sc.AcceptBrotli, "http1", sc.HTTP1)
	if passthrough, err := searchPassthroughSwitch(ctx, cfg, sc, log); err != nil {
		return err
	} else if passthrough != nil {
		searchDeps.Passthrough = passthrough
	}
	genData, err := generationDataGate(ctx, cfg, log)
	if err != nil {
		return err
	}
	// generationDataRequiresLogin per viewer, for FEED_GO_V1_IMAGES_SERVE_META_VIEWER. nil (no FLIPT_URL,
	// or a bad one): a signed-in or keyed withMeta request is decided as without the switch.
	genDataViewer, err := flagReader(cfg, server.GenerationDataLoginFlag)
	if err != nil {
		log.Error("flag not read per viewer; signed-in withMeta requests are decided as before",
			"flag", server.GenerationDataLoginFlag, "err", err)
	}
	// nil (no FLIPT_URL, or a bad one): every page the flag could lead falls back.
	personalHotLead, err := personalHotLeadReader(cfg)
	if err != nil {
		log.Error("flag not read; every page it could lead falls back", "flag", server.PersonalHotLeadFlag, "err", err)
	}
	log.Info("model.getAll personal hot lead", "flag", server.PersonalHotLeadFlag, "flag_read", personalHotLead != nil)
	// nil (no FLIPT_URL, a bad one, or the hubId port off): every `hubId` request falls back.
	userHubs, err := userHubsReader(cfg)
	if err != nil {
		log.Error("flag not read; every hubId request falls back", "flag", server.UserHubsFlag, "err", err)
	}
	// imageHotSort per viewer, for FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS. nil (the switch off, no
	// FLIPT_URL, or a bad one): every `sort=Hot` request is handed back (v1-sort-hot-flag).
	var imageHotSort server.UserFlagReader
	if cfg.V1ImagesServeHotAsReactions {
		if imageHotSort, err = flagReader(cfg, server.ImageHotSortFlag); err != nil {
			log.Error("flag not read per viewer; every sort=Hot request is handed back", "flag", server.ImageHotSortFlag, "err", err)
		}
	}
	fallbackSet := map[string]bool{
		"FEED_GO_FALLBACK_URL":           cfg.FallbackURL != "",
		"FEED_GO_V1_FALLBACK_URL":        mc.FallbackURL != "",
		"FEED_GO_V1_IMAGES_FALLBACK_URL": mc.ImagesFallbackURL != "",
		"FEED_GO_SEARCH_FALLBACK_URL":    sc.FallbackURL != "",
	}
	if err := server.CheckHandBackOff(cfg.HandBackOff, func(env string) bool { return fallbackSet[env] }); err != nil {
		return err
	}
	if len(cfg.HandBackOff) > 0 {
		log.Warn("hand-back off: these public routes answer a request they do not compute with a 503, never the Node app",
			"FEED_GO_HANDBACK_OFF", cfg.HandBackOff)
	}
	wildcards, err := flagReader(cfg, server.WildcardsFlag)
	if err != nil {
		return err
	}
	storylinesFlag, err := flagReader(cfg, server.StorylinesFlag)
	if err != nil {
		return err
	}
	remixGalleryFlag, err := flagReader(cfg, server.RemixGalleryFlag)
	if err != nil {
		return err
	}
	// announcement.getFollowedAnnouncements: the `creator-announcements` flag per viewer (nil without
	// FLIPT_URL: every request there is handed back).
	creatorAnnouncementsFlag, err := flagReader(cfg, server.CreatorAnnouncementsFlag)
	if err != nil {
		return err
	}
	spaceReadCache, err := placementSpaceReadCacheSwitch(ctx, cfg, log)
	if err != nil {
		return err
	}
	// user.checkNotifications: the `mystery-box` and `user-menu-v2` flags per viewer (nil without
	// FLIPT_URL: every request there is handed back), and the notification service's count client from
	// NOTIFICATIONS_ENDPOINT and NOTIFICATIONS_TOKEN (nil without either: the route is unconfigured).
	// Neither value is ever logged.
	mysteryBoxFlag, err := flagReader(cfg, server.MysteryBoxFlag)
	if err != nil {
		return err
	}
	userMenuV2Flag, err := flagReader(cfg, server.UserMenuV2Flag)
	if err != nil {
		return err
	}
	notificationsCount, err := checknotifications.NewCountClient(cfg.NotificationsEndpoint, cfg.NotificationsToken, nil)
	if err != nil {
		log.Info("user.checkNotifications unconfigured", "reason", err.Error())
	}
	// hiddenPreferences.getHidden's cache read and field-miss fill (FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS,
	// FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK), also the remix gallery's fill (remixPrefsFill).
	hiddenPrefs := &hiddenprefs.Deps{Cache: cache, Prefix: cfg.CacheKeyPrefix,
		FillMisses: cfg.HiddenPrefsServeFieldMiss, Replica: pool, Primary: primary,
		WriteBack: hiddenPrefsWriter != nil, Writer: hiddenPrefsWriter,
		Observe: metrics.ObserveHiddenPrefsFill, ObserveFillLatency: metrics.ObserveHiddenPrefsFillLatency}
	srv := &server.Server{
		Version:          version,
		Resolver:         resolver,
		Deps:             deps,
		Models:           models,
		ServeModelGetAll: cfg.ServeModelGetAll,
		// homeBlock.getHomeBlock reads the replica and the cache cluster, never writes either.
		HomeBlock: &homeblock.Deps{Replica: pool, Cache: cache, Prefix: cfg.CacheKeyPrefix,
			ServeUserCollections: cfg.HomeBlockServeUserCollections,
			ServeCosmeticShop:    cfg.HomeBlockServeCosmeticShop},
		ServeHomeBlock: cfg.ServeHomeBlock,
		// placement.getRemixGalleryCardSummaries reads the replica and the cache cluster; it writes the cache
		// only behind a switch (the hosts cache's and the hidden-preferences hash's write-backs, below).
		RemixGallery: &remixgallery.Deps{
			Replica: pool,
			// placement.getRemixGalleryVisibility's target, space and subscription reads, which Node
			// sends to the primary (nil with the visibility off).
			Primary: remixPrimary,
			Hosts:   packed,
			Hidden:  &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
			// The visibility's host check reads the viewer's blocked-by list (amIBlockedByUser).
			BlockedBy: &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
			// FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS / _VISIBILITY_SERVE_PREFS_MISS: a viewer's hidden
			// or blocked users the hash does not hold filled as Node's getCached fills them, by the
			// hidden-preferences fill and its write-back (nil: handed back).
			HiddenFill:    remixPrefsFill(cfg.RemixCardsServePrefsMiss, hiddenPrefs, metrics, server.EndpointRemixCards),
			BlockedByFill: remixPrefsFill(cfg.RemixVisibilityServePrefsMiss, hiddenPrefs, metrics, server.EndpointRemixVisibility),
			// FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK: a looked-up miss written back as Node writes it.
			HostsWriter: remixHostsWriter(cfg, cache),
			// FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER: the space owner's cap tier read under
			// TIER_METADATA_KEY (from the same config the Node app reads); off, no tier is read.
			TierKey: remixVisibilityTierKey(cfg),
			// FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER: the host's owner answered (one more replica
			// read, their listable pending count); off, handed back.
			ServeOwnerView: cfg.RemixGalleryVisibilityServeOwner,
		},
		ServeRemixCards:      cfg.RemixGalleryServeCards,
		ServeRemixVisibility: cfg.RemixGalleryServeVisibility,
		// The `storylines` and `remix-gallery` flags, per viewer (nil without FLIPT_URL: every
		// card-summaries request is handed back).
		StorylinesReader:   storylinesFlag,
		RemixGalleryReader: remixGalleryFlag,
		PersonalHotLead:    personalHotLead,
		// model.getResourceSelect reads the search backend, the official-models cache (written only
		// under FEED_GO_CACHE_WRITEBACK, as for model.getAll) and, for the pinned first page, Node's
		// official-pin record cache (never written here), nothing else.
		ResourceSelect: &resourceselect.Deps{
			Replica:          pool,
			Search:           rawSearch,
			Official:         sources.OfficialModels,
			CoverageNext:     cfg.CoverageNext,
			LoadingOpenToAll: cfg.LoadingOpenToAll,
			ServeOfficialPin: cfg.ResourceSelectServeOfficialPin,
			Pin:              &resourceselect.PackedPin{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		},
		ServeResourceSelect: cfg.ResourceSelectServe,
		// commentv3.getSection reads the replica, the viewer's hidden-preferences hash and the user
		// caches, never writes any (a user-cosmetics miss is handed back, not computed). The viewer's
		// own section is answered only with FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW; a post's or an
		// article's only with FEED_GO_COMMENT_SECTION_SERVE_POST or _ARTICLE.
		CommentSection: &commentv3.Deps{
			Replica:        pool,
			Prefs:          &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
			Authors:        commentv3.HydrateAuthors{Sources: sources},
			ServeOwnerView: cfg.CommentSectionServeOwnerView,
			ServePost:      cfg.CommentSectionServePost,
			ServeArticle:   cfg.CommentSectionServeArticle,
		},
		ServeCommentSection: cfg.ServeCommentSection,
		// The comment masking filter: the site-search check's lists, the ones maskProfanityInHtml reads.
		CommentProfanity: searchProfanity,
		// user.getCreator reads the creator-card cache entry. With FEED_GO_USER_CREATOR_SERVE_CACHE_MISS a
		// miss is read from the replica with Node's statements (one connection per lookup) and written
		// back through a lease on its own bounded client (never in eval mode or with a frozen clock); with
		// FEED_GO_USER_CREATOR_SERVE_USERNAME a username lookup is read there too, uncached.
		UserCreator:      userCreatorDeps(cfg, cache, usercreator.PoolConns{Pool: pool}, userCreatorWriter, metrics),
		ServeUserCreator: cfg.ServeUserCreator,
		// model.getActiveSales reads the sale-window cache and looks its misses up on the replica with
		// Node's statement; it writes nothing.
		ActiveSales:      &activesales.Deps{Cache: packed, Replica: pool},
		ServeActiveSales: cfg.ServeActiveSales,
		// storyline.getForPosts reads the replica with Node's Kysely statements and the viewer's
		// hidden-preferences hash; it writes nothing. Its `storylines` flag is StorylinesReader.
		StorylinePosts: &storylineposts.Deps{
			Replica: pool,
			Hidden:  &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		},
		ServeStorylinePosts: cfg.ServeStorylinePosts,
		// placement.getStickerPlacementsAndCounts reads the listing and the kept-off check's ratings on
		// the replica and the cosmetic cache; it writes nothing.
		StickerPlacements:      &stickerplacements.Deps{Cache: packed, Replica: pool},
		ServeStickerPlacements: cfg.ServeStickerPlacements,
		// tag.getVotableTags runs the image's visibility statement and reads the image-tags cache, the
		// viewer's blocked-by list and votes, and looks a cache miss up on the replica; it writes nothing.
		VotableTags: &votabletags.Deps{
			Cache:   packed,
			Replica: pool,
			Prefs:   &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
			Observe: metrics.ObserveVotableTagsCache,
		},
		ServeVotableTags: cfg.ServeVotableTags,
		// user.getEngagedModelsByIds reads the replica with Node's two statements, unnamed (one text
		// per id count would crowd the statement cache); it writes nothing.
		EngagedModels:      &engagedmodels.Deps{Replica: engagedmodels.Unprepared(pool)},
		ServeEngagedModels: cfg.ServeEngagedModels,
		// modelVersion.donationGoal reads the visibility row, the public donation-goal cache (its misses
		// looked up on the replica with the cache's own statements) and, behind a goal, the paid-access
		// entry, the owner's settings and membership entry; it writes nothing.
		DonationGoal:      &donationgoal.Deps{Cache: packed, Replica: pool},
		ServeDonationGoal: cfg.ServeDonationGoal,
		// image.getGenerationData runs the image's visibility statement and reads the viewer's blocked-by
		// list, the image-resources cache (a miss is looked up on the replica with
		// FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP, else handed back), the generation fields and, where a
		// model is served by its other face, the models' faces; it writes nothing.
		GenerationDataRoute: &generationdata.Deps{
			Cache:     packed,
			Replica:   pool,
			Resources: generationDataResources(cfg, sources, resourcesSwitch),
			Comfy:     cfg.GenerationDataComfy,
			// FEED_GO_GENERATION_DATA_ON_SITE: an on-site generation answered with displayKeys left out
			// (the web client computes them), instead of the hand-back; off, its shadow is counted.
			OnSite:        cfg.GenerationDataOnSite,
			ObserveOnSite: metrics.ObserveGenerationDataOnSite,
			// FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED: a capped image's collection-manager read and
			// its meta without media references, instead of the hand-back.
			MediaCapped: cfg.GenerationDataServeMediaCapped,
			Prefs:       &modelfeed.PackedHiddenPrefs{Redis: cache, Prefix: cfg.CacheKeyPrefix},
			Observe:     metrics.ObserveGenerationDataResourcesCache,
		},
		ServeGenerationData: cfg.ServeGenerationData,
		// FEED_GO_GENERATION_DATA_SERVE_SSR: the image page's image.getGenerationData prefetch, from the
		// same deps as the public route (FEED_GO_GENERATION_DATA_* apply to both).
		GenerationDataServeSSR: cfg.GenerationDataServeSSR,
		// FEED_GO_GENERATION_DATA_SERVE_API_KEY / _SERVE_OAUTH_KEY: image.getGenerationData's API keys
		// decided here, as createContext and enforceTokenScope decide them, and its keys the app never
		// caches read from their primary row (an OAuth client's token answered only with the audit pool).
		GenerationDataServeAPIKey:   cfg.GenerationDataServeAPIKey,
		GenerationDataServeOAuthKey: cfg.GenerationDataServeOAuthKey,
		// placement.getSpace reads the target, the space rows and the owner's subscriptions on the
		// primary (nil with the switch off) and the config, score and reserved count on the replica, while
		// placement-space-read-cache is known off; it writes nothing.
		PlacementSpace: &placementspace.Deps{Primary: spacePrimary, Replica: pool,
			ReadCache: readCacheSwitch(spaceReadCache), TierKey: cfg.TierMetadataKey},
		ServePlacementSpace: cfg.ServePlacementSpace,
		// user.checkNotifications calls the notification service's count (POST /notifications/count
		// only) and reads the menu's other counts on the replica; it writes nothing.
		CheckNotifications: &checknotifications.Deps{
			Notifications: notificationsCount,
			Replica:       pool,
			Addons:        addons,
			Observe:       metrics.ObserveCheckNotificationsDegraded,
		},
		ServeCheckNotifications: cfg.ServeCheckNotifications,
		MysteryBoxReader:        mysteryBoxFlag,
		UserMenuV2Reader:        userMenuV2Flag,
		// system.getLiveNow and system.getSiteStatus: one GET of one cache key each; nothing written.
		SiteChrome:      &sitechrome.Deps{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		ServeLiveNow:    cfg.ServeLiveNow,
		ServeSiteStatus: cfg.ServeSiteStatus,
		// bug.getLatest: one replica statement per domain per minute (the memo); nothing written.
		BugLatest:      &sitechrome.BugDeps{Replica: pool, ReadTimeout: cfg.RequestBudget},
		ServeBugLatest: cfg.ServeBugLatest,
		// chat.getUnreadCount and announcement.getDismissedAnnouncements: the viewer's statements on the
		// replica, on every call (Node memoizes neither); nothing written.
		ViewerChrome:                pool,
		ServeChatUnreadCount:        cfg.ServeChatUnreadCount,
		ServeDismissedAnnouncements: cfg.ServeDismissedAnnouncements,
		// cosmetic.getSticker reads the cosmetic cache only; a miss is handed back. Nothing written.
		StickerCosmetics:      &stickercosmetics.Deps{Cache: packed},
		ServeStickerCosmetics: cfg.ServeStickerCosmetics,
		// placement.getFreeStanding: the placer's free-tier counts on the replica, on every call (Node
		// memoizes none); nothing written.
		FreeStanding:      pool,
		ServeFreeStanding: cfg.ServeFreeStanding,
		// user.getSearchHydration: the profile-pictures cache only; a miss is handed back. Nothing written.
		SearchHydration:      sources,
		ServeSearchHydration: cfg.ServeSearchHydration,
		// entityCollaborator.get: the post's collaborator rows on the replica, on every call (Node
		// memoizes none); a post with any is handed back. Nothing written.
		EntityCollaborators:      pool,
		ServeEntityCollaborators: cfg.ServeEntityCollaborators,
		// auction.getAll: the fetchThroughCache entry only; a missing or expired one is handed back (Node
		// refills it). Nothing written.
		Auctions:      &auctions.Deps{Redis: cache, Prefix: cfg.CacheKeyPrefix},
		ServeAuctions: cfg.ServeAuctions,
		// announcement.getFollowedAnnouncements: one statement on the replica, on every call; any live
		// followed announcement is handed back. Nothing written.
		FollowedAnnouncements:      pool,
		ServeFollowedAnnouncements: cfg.ServeFollowedAnnouncements,
		CreatorAnnouncementsReader: creatorAnnouncementsFlag,
		// image.getContestCollectionDetails: Node's contest-entries statement on the replica, on every
		// call; an image with any entry is handed back. Nothing written.
		ContestDetails:      pool,
		ServeContestDetails: cfg.ServeContestDetails,
		// FEED_GO_USER_CREATOR_SERVE_SSR: a page's user.getCreator prefetch, from the same entry.
		UserCreatorServeSSR: cfg.UserCreatorServeSSR,
		// FEED_GO_HIDDEN_PREFS_SERVE_SSR: a page's hiddenPreferences.getHidden prefetch, read from the
		// viewer's hidden-preferences hash and the moderated-tags entry. With
		// FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS a missing field is read as Node fills it: the replica,
		// and the primary for the block lists (nil when it is not opened: such a miss still hands back);
		// nothing is written. FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK writes those fields back into the
		// hash, through a lease, on its own bounded client (never in eval mode or with a frozen clock).
		HiddenPrefs:         hiddenPrefs,
		HiddenPrefsServeSSR: cfg.HiddenPrefsServeSSR,
		// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR: a flagged viewer's later Hot pages, lead excluded.
		ServePersonalLeadCursor: cfg.GetAllServePersonalLeadCursor,
		// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1: a flagged viewer's Hot page 1, led by their lead.
		ServePersonalLeadPage1: cfg.GetAllServePersonalLeadPage1,
		UserHubs:               userHubs,
		// FLIPT_DEPLOYMENT_ID, the targeting property Node's buildFliptContext adds.
		FliptDeploymentID: cfg.FliptDeploymentID,
		ServeInfinite:     cfg.ServeInfinite,
		// FEED_GO_HANDBACK_OFF: routes whose unanswered requests are this service's 503, not proxied
		// (except the Node app's kept routes under their prefix: nodeKeptPath).
		HandBackOff:   cfg.HandBackOff,
		WriteDevalue:  cfg.WriteDevalue,
		Hosts:         cfg.Hosts,
		HostPrimaries: cfg.HostPrimaries,
		// generationDataRequiresLogin, read per host color (nil without FLIPT_URL: read as off), and the
		// cache cluster its `/api/v1/images?withMeta=true` windows live on, as Node keeps them.
		GenerationData:      genData,
		V1MetaRate:          cache,
		V1MetaRateKeyPrefix: cfg.CacheKeyPrefix,
		// FEED_GO_V1_IMAGES_SERVE_META_VIEWER: the flag read per viewer (genDataViewer).
		GenerationDataViewer:          genDataViewer,
		ImageHotSort:                  imageHotSort, // FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS: the flag read per viewer.
		V1ImagesServeMetaViewer:       cfg.V1ImagesServeMetaViewer,
		V1ImagesAnswerMetaRateLimited: cfg.V1ImagesAnswerMetaRateLimited,
		RegionRules:                   cfg.RegionRules,
		// REGION_BLOCK_CONFIG, else the app's default list (apipolicy.json).
		RegionBlockRules: cfg.RegionBlockRules,
		// FEED_GO_ANSWER_REGION_BLOCKED: the app's 451 written here instead of handed back.
		AnswerRegionBlocked: cfg.AnswerRegionBlocked,
		Metrics:             metrics,
		Log:                 log,
		ShadowQueue:         make(chan struct{}, max(cfg.ShadowWorkers, 1)),

		// FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE: the app's 503 for a failed feed call written here.
		AnswerInfiniteFeedUnavailable: cfg.InfiniteAnswerFeedUnavailable,
		// FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME: that 503 also when no time is left to retry.
		AnswerInfiniteFeedUnavailableNoTime: cfg.InfiniteAnswerFeedUnavailableNoTime,
		// FEED_GO_NODE_TIMEOUT_PARITY: getInfinite and getAll time out as the app's procedures do.
		NodeTimeoutParity: cfg.NodeTimeoutParity,
		// FEED_GO_V1_NODE_TIMEOUT_PARITY: the /api/v1/models list and /api/v1/images time out as the app's handlers do.
		V1NodeTimeoutParity: cfg.V1NodeTimeoutParity,
		// FEED_GO_NODE_PARITY_LONG_IN_FLIGHT: those computations past the request budget, per pod.
		ParityLongInFlight: cfg.NodeParityLongInFlight,
		// FEED_GO_SERVE_CRAWLERS: the tRPC feeds decide and compute a verified crawler themselves.
		ServeCrawlers: cfg.ServeCrawlers,
		// FEED_GO_AS_POSTS_METRICS_FULL_WAIT: an exhausted metrics lock wait continued to Node's budget.
		AsPostsMetricsFullWait: cfg.AsPostsMetricsFullWait && sources.Compute != nil && sources.Compute.MetricsFullWait != nil,
		// FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY: an empty gallery feed hydrate read once more after a pause.
		AsPostsHydrateEmptyRetry: cfg.AsPostsFeedHydrateRetry,

		// The fixed answers (each default off): a request-decided Node answer written here.
		V1ModelsAnswerMethod:       cfg.V1ModelsAnswerMethod,
		V1ModelsIDServeMethods:     cfg.V1ModelsIDServeMethods,
		V1ModelsIDServeBearerSpace: cfg.V1ModelsIDServeBearerSpace,
		// FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1 / _OAUTH_KEY: `[id]` bearers holding a latin-1 byte, and
		// keys the app never caches, decided as withBlockScope decides them.
		V1ModelsIDServeBearerLatin1: cfg.V1ModelsIDServeBearerLatin1,
		V1ModelsIDServeOAuthKey:     cfg.V1ModelsIDServeOAuthKey,
		// FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS: a bodyless PUT, PATCH or DELETE computed as a GET.
		V1ModelsIDServeOtherMethods: mc.IDServeOtherMethods,
		V1ImagesServeMethods:        cfg.V1ImagesServeMethods,
		V1ImagesServeOtherMethods:   cfg.V1ImagesServeOtherMethods,
		V1ImagesServeCrawlers:       cfg.V1ImagesServeCrawlers,
		V1ModelsAnswerAuthOnly:      cfg.V1ModelsAnswerAuthOnly,
		V1ModelsAnswerPageLimit:     cfg.V1ModelsAnswerPageLimit,
		V1ImagesAnswerPageLimit:     cfg.V1ImagesAnswerPageLimit,
		V1ImagesAnswerFeedRefused:   cfg.V1ImagesAnswerFeedRefused,
		V1ImagesAnswerCursor:        cfg.V1ImagesAnswerCursor,
		V1ImagesServeUsernameMiss:   cfg.V1ImagesServeUsernameMiss,
		TRPCAnswerOrigin:            cfg.TRPCAnswerOrigin,
		TRPCAnswerMalformed:         cfg.TRPCAnswerMalformed,
		TRPCHandBackNestedUndefined: cfg.TRPCHandBackNestedUndefined,
		InfiniteServeInputEnvelope:  cfg.InfiniteServeInputEnvelope,
		InfiniteServeBatch:          cfg.InfiniteServeBatch,
		ServeTRPCBatch:              cfg.ServeTRPCBatch,

		// FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT: a preflight whose Origin the block-app allow-list does not accept.
		V1ModelsIDServeOriginPreflight: mc.IDServeOriginPreflight,

		// The Go-first probes get as many slots as the comparisons, in their own queue.
		ProbeQueue:     make(chan struct{}, max(cfg.ShadowWorkers, 1)),
		AllowedOrigins: cfg.AllowedOriginHosts,
		V1:             v1,
		Infinite:       infinite,
		V1Models:       v1Models,
		ServeV1Models:  mc.Serve,
		// FEED_GO_PREVIEW_ORIGIN_SUFFIXES: PR preview hosts forwarded here (default none).
		PreviewOriginSuffixes: cfg.PreviewOriginSuffixes,
		// FEED_GO_SERVE_V1_MODEL_VERSIONS: `GET /api/v1/model-versions/{id}` (DESIGN.md §37).
		ServeV1ModelVersions: mc.ServeModelVersions,
		// FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL / _ANSWER_METHOD: its callers and methods (§37.5).
		V1ModelVersionsServeCredential: mc.ModelVersionsServeCredential,
		V1ModelVersionsAnswerMethod:    mc.ModelVersionsAnswerMethod,
		// FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG: a restricted region, an `etag` query (read on the
		// primary) and every conditional request answered here (§37.2).
		V1ModelVersionsServeRegionEtag: cfg.V1ModelVersionsServeRegionEtag,
		V1ModelVersionsPrimary:         versionsPrimary,
		// FEED_GO_V1_MODELS_SERVE_ORIGIN: `[id]`'s Origin, with the app's block-app allow-list.
		V1ModelsServeOrigin: mc.ServeOrigin,
		BlockOrigins:        blockOrigins,
		ServeV1Images:       mc.ServeImages,
		V1BearerAuth:        mc.BearerAuth,
		// FEED_GO_V1_MODELS_SERVE_CREDENTIAL: the list's API credentials on the public route.
		V1ModelsServeCredential: mc.ServeCredential,
		// FEED_GO_V1_MODELS_SERVE_SESSION_ANON: the list's session cookies that resolve to nobody.
		V1ListAnonSessions: mc.ServeSessionAnon,
		// FEED_GO_V1_MODELS_SERVE_SIGNED_IN: the list's signed-in callers, as the viewer.
		V1ListSignedIn: mc.ServeSignedIn,
		// FEED_GO_V1_MODELS_SERVE_OAUTH_KEY: the list's keys the app never caches, read from the primary.
		V1ModelsServeOAuthKey: mc.ServeOAuthKey,
		// FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER / _KEY_NONE: bearers that stand for no session, and an
		// Authorization header with no token, decided as the app decides them.
		V1ModelsServeKeyProvider: mc.ServeKeyProvider,
		V1ModelsServeKeyNone:     mc.ServeKeyNone,
		// FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE: an Authorization token beside a session cookie,
		// decided as the token alone (the app reads no cookie once it has a token).
		V1ModelsServeBearerWithCookie: mc.ServeBearerWithCookie,
		// FEED_GO_V1_MODELS_SERVE_OWN_LIST: the list's own lists, with the app's REST_SCOPE_ENFORCE.
		V1ModelsServeOwnList: mc.ServeOwnList,
		// FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION: an own list from a credential with no session.
		V1ModelsAnswerKeyOwnListNoSession: mc.AnswerKeyOwnListNoSession,
		// FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY: a header bearer still malformed once JS-trimmed read as an unknown key.
		V1ModelsAnswerMalformedKey: mc.AnswerMalformedKey,
		RestScopeEnforce:           mc.RestScopeEnforce,
		// The images route's API keys: the shadow's and the public route's switches, apart.
		V1ImagesBearerAuth:   mc.ImagesBearerAuth,
		ServeV1ImagesBearer:  mc.ImagesServeBearer,
		ServeV1ImagesSession: mc.ImagesServeSession,
		// FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN: the images route's `?token=` API keys.
		ServeV1ImagesQueryToken: mc.ImagesServeQueryToken,
		// FEED_GO_V1_IMAGES_SERVE_KEY_NONE / _KEY_SCOPE / _OAUTH_KEY: the images route's header with no
		// token part, keys short of its scope (under REST_SCOPE_ENFORCE), keys the app never caches.
		ServeV1ImagesKeyNone:  mc.ImagesServeKeyNone,
		ServeV1ImagesKeyScope: mc.ImagesServeKeyScope,
		ServeV1ImagesOAuthKey: mc.ImagesServeOAuthKey,
		// FEED_GO_V1_ANSWER_UNKNOWN_KEY: an API key with no ApiKey row, signed out on the three v1 routes.
		V1AnswerUnknownKey: mc.AnswerUnknownKey,
		Associated:         associated,
		// FEED_GO_SERVE_ASSOCIATED: model.getAssociatedResourcesCardData's public route; the `wildcards`
		// flag per viewer for a Wildcards card (nil without FLIPT_URL: such a card is handed back).
		ServeAssociated: cfg.ServeAssociated,
		// FEED_GO_SERVE_ASSOCIATED_SIGNED_IN: off, a request with a session is handed back (signed-out first).
		ServeAssociatedSignedIn: cfg.ServeAssociatedSignedIn,
		WildcardsReader:         wildcards,
		Search:                  searchDeps,
		SearchProfanity:         searchProfanity,
		ServeSearch:             sc.Serve,
		// FEED_GO_SEARCH_SERVE_PROFANITY: the SFW site's profanity refusal (422) written here.
		SearchServeProfanity: sc.ServeProfanity,
		// FEED_GO_SEARCH_ANSWER_METHOD: the route's 405 and CORS preflight written here.
		SearchAnswerMethod: sc.AnswerMethod,
		// FEED_GO_SEARCH_ANSWER_REGION_BLOCKED: the handler's 451, with the wrapper's headers, written here.
		SearchAnswerRegionBlocked: sc.AnswerRegionBlocked,
		// FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH: the wrapper's 405 / preflight on an escaped path too.
		SearchAnswerMethodEscapedPath: sc.AnswerMethodEscapedPath,
		// FEED_GO_INFINITE_ANSWER_FEED_REFUSED / _SERVE_USERNAME_MISS / _ANSWER_INPUT_SORT: image.getInfinite's
		// own 400 / 404 / schema 400, written here.
		InfiniteAnswerFeedRefused: cfg.InfiniteAnswerFeedRefused,
		InfiniteServeUsernameMiss: cfg.InfiniteServeUsernameMiss,
		InfiniteAnswerInputSort:   cfg.InfiniteAnswerInputSort,
		InfiniteNullParity:        cfg.InfiniteNullParity,
		// FEED_GO_INFINITE_SERVE_CREDENTIAL: image.getInfinite's narrow-scope API keys decided here, as
		// createContext and enforceTokenScope decide them.
		InfiniteServeCredential: cfg.InfiniteServeCredential,
		// FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS: the same decision on the refused-Origin, no-input and
		// sort paths (inert without FEED_GO_INFINITE_SERVE_CREDENTIAL).
		InfiniteServeCredentialPaths: cfg.InfiniteServeCredentialPaths,
		// FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY / _SERVE_OAUTH_KEY: image.getInfinite's API keys with no ApiKey
		// row read as no session, and its keys the app never caches decided as enforceTokenScope decides them.
		InfiniteAnswerUnknownKey: cfg.InfiniteAnswerUnknownKey,
		InfiniteServeOAuthKey:    cfg.InfiniteServeOAuthKey,
		// FEED_GO_GETALL_SERVE_CREDENTIAL: model.getAll's narrow-scope API keys decided here, as
		// createContext and enforceTokenScope decide them, on every path that reads the key.
		GetAllServeCredential: cfg.GetAllServeCredential,
		// FEED_GO_GETALL_SERVE_USERNAME_MISS / _ANSWER_UNKNOWN_KEY: model.getAll's 404 to a creator name
		// neither database has, and an API key with no ApiKey row read as no session.
		GetAllServeUsernameMiss: cfg.GetAllServeUsernameMiss,
		GetAllAnswerUnknownKey:  cfg.GetAllAnswerUnknownKey,
		// FEED_GO_SEARCH_SERVE_CREDENTIAL: an API key's site search decided here, as the wrapper decides it.
		SearchServeCredential: sc.ServeCredential,
		// FEED_GO_SEARCH_SERVE_OAUTH_KEY: site search's keys the app never caches, read from the primary
		// and decided under REST_SCOPE_ENFORCE (RestScopeEnforce, above).
		SearchServeOAuthKey: mc.SearchServeOAuthKey,
		// FEED_GO_SEARCH_SERVE_SCOPED_KEY: site search's cached keys short of a full-scope personal key,
		// decided under REST_SCOPE_ENFORCE.
		SearchServeScopedKey: mc.SearchServeScopedKey,
		// FEED_GO_SEARCH_ANSWER_INVALID: the route's 400 / 404 / 403 to a request it refuses, written here.
		SearchAnswerInvalid: sc.AnswerInvalid,
		// FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION: the backend's 4xx passed through as Node passes it.
		SearchAnswerUpstreamRejection: sc.AnswerUpstreamRejection,
		// FEED_GO_SEARCH_ANSWER_RATE_LIMITED: the route's 429 with Retry-After, written here.
		SearchAnswerRateLimited: sc.AnswerRateLimited,
		// FEED_GO_SEARCH_ANSWER_BODY_PARSER: Next's body-parser 413 / 400 written here.
		SearchAnswerBodyParser: sc.AnswerBodyParser,
		// FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS: a body key outside the schema dropped as zod strips it.
		SearchStripUnknownKeys: sc.StripUnknownKeys,
		// FEED_GO_SEARCH_ANSWER_BANNED: the wrapper's 403 to a banned session written here.
		SearchAnswerBanned: sc.AnswerBanned,
		// FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY: an API key with no ApiKey row, searched signed out.
		SearchAnswerUnknownKey: sc.AnswerUnknownKey,
		RequestBudget:          cfg.RequestBudget,
		// The pool's resolved ceiling (FEED_GO_DB_MAX_CONNS, the URL's pool_max_conns, or the default).
		MaxInFlight: server.ResolveMaxInFlight(log, cfg.MaxInFlight, int(poolCfg.MaxConns)),
		Events:      events,
		// FEED_GO_EVAL_MODE (default off): hand-backs answer the stub, never the Node app.
		EvalMode: cfg.Eval.Mode,
	}
	var prop propagation.TextMapPropagator
	if tp != nil {
		srv.Tracer, srv.Propagator, prop = tp.Tracer, tp.Propagator, tp.Propagator
	}
	// The Node apps the serve-side parity replays go to (FEED_GO_SERVE_PARITY_SAMPLE_RATE, default 0 =
	// off): each route's own hand-back target, set below.
	var parityTarget, parityV1Target *url.URL
	if cfg.FallbackURL != "" {
		target, err := url.Parse(cfg.FallbackURL)
		if err != nil {
			return err
		}
		srv.Fallback = fallbackProxy(target, fallbackIdleTimeout, func(r *http.Request, reason string, err error) {
			metrics.FallbackProxyErrors.WithLabelValues(reason).Inc()
			srv.NoteProxyError(r, reason, err)
		}, prop)
		parityTarget = target
	}
	// The eval capture (FEED_GO_EVAL_CAPTURE, default off; DESIGN.md §19.6): nil writers when off.
	evalSamples, evalCases, err := newEvalCapture(cfg, srv, log)
	if err != nil {
		return err
	}
	log.Info("eval capture", "FEED_GO_EVAL_CAPTURE", cfg.EvalCapture, "FEED_GO_EVAL_CAPTURE_SERVE_RATE", cfg.EvalCaptureServeRate,
		"FEED_GO_EVAL_CAPTURE_SHADOW_RATE", cfg.EvalCaptureShadowRate)
	// The public /api/v1/models and /api/v1/images routes hand their fallbacks to the Node app that
	// serves /api/v1, a different upstream from the tRPC routes' (FEED_GO_V1_FALLBACK_URL; unset, the
	// routes are not mounted).
	if mc.FallbackURL != "" {
		target, err := url.Parse(mc.FallbackURL)
		if err != nil {
			return err
		}
		srv.V1Fallback = fallbackProxy(target, fallbackIdleTimeout, func(r *http.Request, reason string, err error) {
			metrics.FallbackProxyErrors.WithLabelValues(reason).Inc()
			srv.NoteProxyError(r, reason, err)
		}, prop)
		parityV1Target = target
	}
	// The public /api/v1/images route's one upstream (FEED_GO_V1_IMAGES_FALLBACK_URL); unset, the route
	// is not mounted (FEED_GO_V1_FALLBACK_URL is never used for it).
	var parityImagesTarget *url.URL
	if mc.ImagesFallbackURL != "" {
		target, err := url.Parse(mc.ImagesFallbackURL)
		if err != nil {
			return err
		}
		srv.V1ImagesFallback = fallbackProxy(target, fallbackIdleTimeout, func(r *http.Request, reason string, err error) {
			metrics.FallbackProxyErrors.WithLabelValues(reason).Inc()
			srv.NoteProxyError(r, reason, err)
		}, prop)
		parityImagesTarget = target
	}
	// The public /api/search route's one upstream (FEED_GO_SEARCH_FALLBACK_URL); unset, the route is not
	// mounted.
	if sc.FallbackURL != "" {
		target, err := url.Parse(sc.FallbackURL)
		if err != nil {
			return err
		}
		srv.SearchFallback = fallbackProxy(target, fallbackIdleTimeout, func(r *http.Request, reason string, err error) {
			metrics.FallbackProxyErrors.WithLabelValues(reason).Inc()
			srv.NoteProxyError(r, reason, err)
		}, prop)
	}
	// The serve-side parity replays go to the same Node app as each route's hand-backs (the tRPC routes:
	// FEED_GO_FALLBACK_URL; the public model routes: FEED_GO_V1_FALLBACK_URL) through the same proxy
	// code, but their own instances: a replay's failure is counted as its outcome
	// (feed_go_serve_parity_total), never as a fallback proxy error. Site search is not replayed (its
	// Node implementation is deleted, DESIGN.md §20.3).
	if err := validateParityRates(cfg.ServeParityRates); err != nil {
		return err
	}
	// FEED_GO_INFINITE_OAUTH_AUDIT_WRITE: the external-OAuth scope-usage audit row, through a write pool of
	// its own (wireOAuthAudit), opened only with the lastUsedAt write (not in eval mode, nor with a frozen clock).
	oauthAuditPool, err := wireOAuthAudit(ctx, cfg, srv, lastUsed, tp)
	if err != nil {
		return err
	}
	if oauthAuditPool != nil {
		defer oauthAuditPool.Close()
		// Deferred after the pool's close, so it runs first: the rows in flight finish before it closes.
		defer srv.WaitOAuthAudit()
	}
	log.Info("oauth scope-usage audit write", "FEED_GO_INFINITE_OAUTH_AUDIT_WRITE", cfg.InfiniteOAuthAuditWrite,
		"active", srv.OAuthAudit != nil)
	srv.Parity = newServeParity(cfg.ServeParityRate, cfg.ServeParityRates, parityTarget, parityV1Target, prop)
	log.Info("serve-side parity", "FEED_GO_SERVE_PARITY_SAMPLE_RATE", cfg.ServeParityRate,
		"FEED_GO_SERVE_PARITY_ENDPOINT_RATES", cfg.ServeParityRates, "on", srv.Parity != nil,
		"trpc_routes", srv.Parity != nil && srv.Parity.Upstream != nil, "v1_model_routes", srv.Parity != nil && srv.Parity.V1Upstream != nil)
	// The images route's replays only with FEED_GO_SERVE_PARITY_V1_IMAGES, added to the sampler built
	// above (built after every route's target is known, so nothing set here is overwritten).
	if mc.ParityImages && parityImagesTarget != nil {
		srv.Parity = withImagesParity(srv.Parity, parityImagesTarget, prop)
	}
	log.Info("serve-side parity, /api/v1/images", "FEED_GO_SERVE_PARITY_V1_IMAGES", mc.ParityImages,
		"on", srv.Parity != nil && srv.Parity.V1ImagesUpstream != nil)
	// The replay secret itself is never logged, only where it came from (secret_from).
	srv.Parity = withModelVersionsKeys(srv.Parity, mc.ModelVersionsParityKeys, cfg.ParityReplaySecret)
	log.Info("serve-side parity, model-versions API keys", "FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS", mc.ModelVersionsParityKeys,
		"on", srv.Parity != nil && srv.Parity.V1ModelVersionsKeys,
		"route_replayed", slices.Contains(server.ParityEndpoints, server.EndpointV1ModelVersions),
		"secret_from", cfg.ParityReplaySecretSource)

	// The failed-API-key-authentication throttle, behind the app's Flipt flag (before PublicMux, which
	// puts it in front of every public route).
	kt, err := wireKeyThrottle(ctx, cfg, resolver, cache, cfg.CacheKeyPrefix, metrics, log)
	if err != nil {
		return err
	}
	srv.KeyThrottle = kt
	log.Info("api key auth throttle", "flag", auth.APIKeyAuthThrottleFlag, "active", kt != nil, "eval_mode", cfg.Eval.Mode,
		"API_KEY_AUTH_FAILURE_IP_THRESHOLD", cfg.APIKeyAuthIPThreshold,
		"API_KEY_AUTH_FAILURE_NET_THRESHOLD", cfg.APIKeyAuthNetThreshold,
		"API_KEY_AUTH_FAILURE_WINDOW_SECONDS", int(cfg.APIKeyAuthWindow.Seconds()),
		"API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS", int(cfg.APIKeyAuthCooldown.Seconds()))
	if kt != nil {
		// Deferred: the recordings in flight finish (each call is bounded) before the cache client closes.
		defer kt.Wait()
	}
	// The signed-in tRPC caller rate limit, behind FEED_GO_TRPC_CALLER_LIMIT and the app's Flipt flag
	// (before PublicMux, which puts it on every public tRPC route).
	// Its own bounded client (callerLimitClient), only when the switch is on.
	var clCache redis.UniversalClient
	if cfg.TRPCCallerLimit != config.CallerLimitOff && !cfg.Eval.Mode && cfg.Eval.Now.IsZero() {
		clc, err := callerLimitClient(cfg)
		if err != nil {
			return err
		}
		defer func() { _ = clc.Close() }()
		if tp != nil {
			clc.AddHook(tracing.RedisHook{Tracer: tp.Tracer, Client: "cache"})
		}
		clCache = clc
	}
	cl, err := wireCallerLimit(ctx, cfg, clCache, cfg.CacheKeyPrefix, metrics, log)
	if err != nil {
		return err
	}
	srv.CallerLimit = cl
	log.Info("trpc caller limit", "FEED_GO_TRPC_CALLER_LIMIT", cfg.TRPCCallerLimit, "flag", callerlimit.Flag, "active", cl != nil,
		"eval_mode", cfg.Eval.Mode, "TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS", cfg.TRPCCallerLimitEnforceDeadline.Milliseconds())
	if cl != nil {
		// Deferred: the counts and refunds in flight finish (each call is bounded) before the cache client closes.
		defer cl.Wait()
	}
	public := server.PublicMux(srv)
	log.Info("public image.getImagesAsPostsInfinite ports",
		"FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED", cfg.GalleryServeInputScheduled,
		"FEED_GO_GALLERY_SERVE_INPUT_POST_ID", cfg.GalleryServeInputPostID,
		"FEED_GO_GALLERY_SERVE_STRIPPED_KEYS", cfg.GalleryServeStrippedKeys,
		"FEED_GO_GALLERY_SERVE_INPUT_HIDDEN", cfg.GalleryServeInputHidden,
		"FEED_GO_GALLERY_SERVE_INPUT_USER", cfg.GalleryServeInputUser,
		"FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS", cfg.GalleryServeGallerySettingsMiss,
		"FEED_GO_GALLERY_SERVE_FILTER_KEYS", cfg.GalleryServeFilterKeys,
		"FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS", cfg.GalleryAnswerUnmappedSorts)
	log.Info("public homeBlock.getHomeBlock", "FEED_GO_SERVE_HOME_BLOCK", cfg.ServeHomeBlock,
		"FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS", cfg.HomeBlockServeUserCollections,
		"FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP", cfg.HomeBlockServeCosmeticShop)
	log.Info("public placement.getRemixGalleryVisibility", "FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY", cfg.RemixGalleryServeVisibility)
	log.Info("public placement.getRemixGalleryCardSummaries", "FEED_GO_REMIX_GALLERY_SERVE_CARDS", cfg.RemixGalleryServeCards,
		"FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK", cfg.RemixGalleryHostsWriteBack)
	log.Info("public commentv3.getSection", "FEED_GO_SERVE_COMMENT_SECTION", cfg.ServeCommentSection,
		"FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW", cfg.CommentSectionServeOwnerView,
		"FEED_GO_COMMENT_SECTION_SERVE_POST", cfg.CommentSectionServePost,
		"FEED_GO_COMMENT_SECTION_SERVE_ARTICLE", cfg.CommentSectionServeArticle)
	log.Info("public user.getCreator", "FEED_GO_SERVE_USER_CREATOR", cfg.ServeUserCreator,
		"FEED_GO_USER_CREATOR_SERVE_SSR", cfg.UserCreatorServeSSR,
		"FEED_GO_USER_CREATOR_SERVE_CACHE_MISS", cfg.UserCreatorServeCacheMiss, "writeback_active", userCreatorWritesBack(cfg),
		"FEED_GO_USER_CREATOR_SERVE_USERNAME", cfg.UserCreatorServeUsername)
	log.Info("ssr hiddenPreferences.getHidden", "FEED_GO_HIDDEN_PREFS_SERVE_SSR", cfg.HiddenPrefsServeSSR,
		"FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS", cfg.HiddenPrefsServeFieldMiss, "block_list_fill_primary", primary != nil,
		"FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK", cfg.HiddenPrefsFieldMissWriteBack, "writeback_active", hiddenPrefsWritesBack(cfg),
		"FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS", cfg.RemixCardsServePrefsMiss,
		"FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS", cfg.RemixVisibilityServePrefsMiss)
	log.Info("public model.getActiveSales", "FEED_GO_SERVE_ACTIVE_SALES", cfg.ServeActiveSales)
	log.Info("public storyline.getForPosts", "FEED_GO_SERVE_STORYLINE_POSTS", cfg.ServeStorylinePosts,
		"storylines_flag_read", storylinesFlag != nil)
	log.Info("public placement.getStickerPlacementsAndCounts", "FEED_GO_SERVE_STICKER_PLACEMENTS", cfg.ServeStickerPlacements)
	log.Info("public tag.getVotableTags", "FEED_GO_SERVE_VOTABLE_TAGS", cfg.ServeVotableTags)
	log.Info("public user.getEngagedModelsByIds", "FEED_GO_SERVE_ENGAGED_MODELS", cfg.ServeEngagedModels)
	log.Info("public modelVersion.donationGoal", "FEED_GO_SERVE_DONATION_GOAL", cfg.ServeDonationGoal)
	log.Info("public model.getAssociatedResourcesCardData", "FEED_GO_SERVE_ASSOCIATED", cfg.ServeAssociated,
		"FEED_GO_SERVE_ASSOCIATED_SIGNED_IN", cfg.ServeAssociatedSignedIn, "wildcards_flag_read", wildcards != nil)
	log.Info("public image.getGenerationData", "FEED_GO_SERVE_GENERATION_DATA", cfg.ServeGenerationData,
		"FEED_GO_GENERATION_DATA_COMFY", cfg.GenerationDataComfy,
		"FEED_GO_GENERATION_DATA_ON_SITE", cfg.GenerationDataOnSite,
		"FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED", cfg.GenerationDataServeMediaCapped,
		"FEED_GO_GENERATION_DATA_SERVE_API_KEY", cfg.GenerationDataServeAPIKey,
		"FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY", cfg.GenerationDataServeOAuthKey,
		"FEED_GO_GENERATION_DATA_SERVE_SSR", cfg.GenerationDataServeSSR)
	log.Info("public placement.getSpace", "FEED_GO_SERVE_PLACEMENT_SPACE", cfg.ServePlacementSpace,
		"read-cache flag read", spaceReadCache != nil)
	log.Info("public user.checkNotifications", "FEED_GO_SERVE_CHECK_NOTIFICATIONS", cfg.ServeCheckNotifications,
		"notifications_configured", notificationsCount != nil, "flags_read", mysteryBoxFlag != nil && userMenuV2Flag != nil)
	log.Info("public page chrome", "FEED_GO_SERVE_LIVE_NOW", cfg.ServeLiveNow, "FEED_GO_SERVE_SITE_STATUS", cfg.ServeSiteStatus, "FEED_GO_SERVE_BUG_LATEST", cfg.ServeBugLatest, "FEED_GO_SERVE_CHAT_UNREAD_COUNT", cfg.ServeChatUnreadCount, "FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS", cfg.ServeDismissedAnnouncements, "FEED_GO_SERVE_STICKER_COSMETICS", cfg.ServeStickerCosmetics, "FEED_GO_SERVE_FREE_STANDING", cfg.ServeFreeStanding, "FEED_GO_SERVE_SEARCH_HYDRATION", cfg.ServeSearchHydration, "FEED_GO_SERVE_ENTITY_COLLABORATORS", cfg.ServeEntityCollaborators, "FEED_GO_SERVE_AUCTIONS", cfg.ServeAuctions, "FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS", cfg.ServeFollowedAnnouncements, "creator_announcements_flag_read", creatorAnnouncementsFlag != nil, "FEED_GO_SERVE_CONTEST_DETAILS", cfg.ServeContestDetails)
	log.Info("public model.getResourceSelect", "FEED_GO_RESOURCE_SELECT_SERVE", cfg.ResourceSelectServe,
		"FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN", cfg.ResourceSelectServeOfficialPin,
		"search configured", rawSearch != nil)
	log.Info("public model.getAll", "FEED_GO_SERVE_MODEL_GETALL", cfg.ServeModelGetAll,
		"FEED_GO_GETALL_SERVE_INPUT_IDS", cfg.GetAllServeInputIDs, "FEED_GO_GETALL_SERVE_INPUT_FOLLOWED", cfg.GetAllServeInputFollowed,
		"FEED_GO_GETALL_SERVE_HIDE_PAID", cfg.GetAllServeHidePaid,
		"FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS", cfg.GetAllServeInputNewCreators,
		"FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE", cfg.GetAllServeInputPublishedRange,
		"FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS", cfg.GetAllServeUserCosmeticsMiss,
		"FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS", cfg.GetAllServeMembershipMiss,
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR", cfg.GetAllServePersonalLeadCursor,
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1", cfg.GetAllServePersonalLeadPage1,
		"FEED_GO_GETALL_SERVE_INPUT_QUERY", cfg.GetAllServeInputQuery,
		"FEED_GO_GETALL_SERVE_INPUT_HIDDEN", cfg.GetAllServeInputHidden,
		"FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED", cfg.GetAllServeSortRecentlyAdded,
		"FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS", cfg.GetAllServeGallerySettingsMiss,
		"FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION", cfg.GetAllServeInputSupportsGeneration,
		"FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED", cfg.GetAllServeInputIsFeatured,
		"FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY", cfg.GetAllServeInputAvailability,
		"FEED_GO_GETALL_SERVE_INPUT_PAGE", cfg.GetAllServeInputPage,
		"FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY", cfg.GetAllServeInputUnknownKey,
		"FEED_GO_GETALL_SERVE_INPUT_PENDING", cfg.GetAllServeInputPending,
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS", cfg.GetAllServePersonalLeadCandidatesMiss,
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS", cfg.GetAllServePersonalLeadHiddenMiss,
		"FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED", cfg.GetAllServePersonalLeadFailed,
		"personal lead primary configured", primary != nil,
		"FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY", cfg.GetAllServeInputPoiMinorOnly,
		"FEED_GO_GETALL_SERVE_PRICE", cfg.GetAllServePrice,
		"FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE", cfg.GetAllServeInputDownloadable,
		"FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY", cfg.GetAllServeInputCreatorQuery,
		"FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY", cfg.GetAllServeInputCollectionQuery,
		"FEED_GO_GETALL_SERVE_USERNAME_MISS", cfg.GetAllServeUsernameMiss,
		"FEED_GO_GETALL_ANSWER_UNKNOWN_KEY", cfg.GetAllAnswerUnknownKey,
		"FEED_GO_GETALL_SERVE_PENDING_HELD", cfg.GetAllServePendingHeld,
		"FEED_GO_GETALL_HANDBACK_PENDING_HELD", cfg.GetAllHandBackPendingHeld,
		"FEED_GO_GETALL_SERVE_LEVEL_ABSENT", cfg.GetAllServeLevelAbsent,
		"FEED_GO_GETALL_NULL_PARITY", cfg.GetAllNullParity)
	log.Info("public image.getInfinite", "FEED_GO_SERVE_INFINITE", cfg.ServeInfinite,
		"FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY", cfg.InfiniteServeInputPublishedOnly,
		"FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY", cfg.InfiniteServeFeedHydrateEmpty,
		"FEED_GO_INFINITE_SERVE_INPUT_POST_IDS", cfg.InfiniteServeInputPostIDs,
		"FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED", cfg.InfiniteServeInputNotPublished,
		"FEED_GO_INFINITE_SERVE_INPUT_SCHEDULED", cfg.InfiniteServeInputScheduled,
		"FEED_GO_INFINITE_SERVE_INPUT_JUMP_TO", cfg.InfiniteServeInputJumpTo,
		"FEED_GO_INFINITE_SERVE_INPUT_INCLUDE_BASE_MODEL", cfg.InfiniteServeInputIncludeBaseModel,
		"FEED_GO_INFINITE_SERVE_INPUT_HIDDEN", cfg.InfiniteServeInputHidden,
		"FEED_GO_INFINITE_SERVE_INPUT_IMAGE_ID", cfg.InfiniteServeInputImageID,
		"FEED_GO_INFINITE_SERVE_INPUT_UNKNOWN_KEY", cfg.InfiniteServeInputUnknownKey,
		"FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR", cfg.InfiniteServeInputNextCursor,
		"FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS", cfg.InfiniteServeInputWithTags,
		"FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS", cfg.InfiniteServeInputClientKeys,
		"FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB", cfg.InfiniteServeOwnMediaTab,
		"FEED_GO_INFINITE_NULL_PARITY", cfg.InfiniteNullParity,
		"FEED_GO_INFINITE_SERVE_SORT_RANDOM", cfg.InfiniteServeSortRandom,
		"FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS", cfg.InfiniteServeGallerySettingsMiss,
		"FEED_GO_INFINITE_SERVE_JUDGE_SCORE", cfg.InfiniteServeJudgeScore,
		"FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED", cfg.InfiniteServeHatTurfIgnored,
		"FEED_GO_INFINITE_SERVE_HAT_TURF", cfg.InfiniteServeHatTurf,
		"FEED_GO_INFINITE_SERVE_SHOWCASE_MISS", cfg.InfiniteServeShowcaseMiss,
		"FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", cfg.InfiniteAnswerFeedUnavailable,
		"FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME", cfg.InfiniteAnswerFeedUnavailableNoTime,
		"FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR", cfg.InfiniteServeCollectionContributor,
		"FEED_GO_INFINITE_ANSWER_FEED_REFUSED", cfg.InfiniteAnswerFeedRefused,
		"FEED_GO_INFINITE_SERVE_USERNAME_MISS", cfg.InfiniteServeUsernameMiss,
		"FEED_GO_INFINITE_ANSWER_INPUT_SORT", cfg.InfiniteAnswerInputSort,
		"FEED_GO_INFINITE_SERVE_CREDENTIAL", cfg.InfiniteServeCredential,
		"FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS", cfg.InfiniteServeCredentialPaths,
		"FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY", cfg.InfiniteAnswerUnknownKey,
		"FEED_GO_INFINITE_SERVE_OAUTH_KEY", cfg.InfiniteServeOAuthKey,
		"FEED_GO_INFINITE_OAUTH_AUDIT_WRITE", cfg.InfiniteOAuthAuditWrite,
		"FEED_GO_GETALL_SERVE_CREDENTIAL", cfg.GetAllServeCredential,
		"FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT", cfg.InfiniteServeIncludeMetaSelect,
		"FEED_GO_INFINITE_SERVE_INPUT_HUB_ID", cfg.InfiniteServeInputHubID, "user_hubs_flag_read", userHubs != nil)
	log.Info("fixed answers", "FEED_GO_V1_MODELS_ANSWER_METHOD", cfg.V1ModelsAnswerMethod,
		"FEED_GO_V1_MODELS_ID_SERVE_METHODS", cfg.V1ModelsIDServeMethods,
		"FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE", cfg.V1ModelsIDServeBearerSpace,
		"FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1", cfg.V1ModelsIDServeBearerLatin1,
		"FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY", cfg.V1ModelsIDServeOAuthKey,
		"FEED_GO_V1_IMAGES_SERVE_METHODS", cfg.V1ImagesServeMethods,
		"FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY", cfg.V1ModelsAnswerAuthOnly,
		"FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT", cfg.V1ModelsAnswerPageLimit,
		"FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT", cfg.V1ImagesAnswerPageLimit,
		"FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED", cfg.V1ImagesAnswerFeedRefused,
		"FEED_GO_V1_IMAGES_ANSWER_CURSOR", cfg.V1ImagesAnswerCursor,
		"FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED", cfg.V1ImagesAnswerMetaRateLimited,
		"FEED_GO_V1_IMAGES_SERVE_META_VIEWER", cfg.V1ImagesServeMetaViewer, "generation_data_viewer_read", genDataViewer != nil,
		"FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS", cfg.V1ImagesServeUsernameMiss,
		"FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY", cfg.V1ImagesServeFeedHydrateEmpty,
		"FEED_GO_TRPC_ANSWER_ORIGIN", cfg.TRPCAnswerOrigin,
		"FEED_GO_TRPC_ANSWER_MALFORMED", cfg.TRPCAnswerMalformed,
		"FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED", cfg.TRPCHandBackNestedUndefined,
		"FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE", cfg.InfiniteServeInputEnvelope,
		"FEED_GO_INFINITE_SERVE_BATCH", cfg.InfiniteServeBatch,
		"FEED_GO_SERVE_TRPC_BATCH", cfg.ServeTRPCBatch)
	log.Info("public /api/v1/model-versions/{id}", "FEED_GO_SERVE_V1_MODEL_VERSIONS", mc.ServeModelVersions, "mounted", srv.V1Fallback != nil)
	log.Info("public /api/v1/models", "FEED_GO_SERVE_V1_MODELS", mc.Serve, "mounted", srv.V1Fallback != nil,
		"FEED_GO_V1_BEARER_AUTH", mc.BearerAuth, "FEED_GO_V1_MODELS_ANSWER_NOT_FOUND", mc.AnswerNotFound,
		"FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED", mc.IDAnswerRowsDropped,
		"FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT", mc.TrainingDataDriftOmit,
		"FEED_GO_V1_MODELS_SERVE_ORIGIN", mc.ServeOrigin, "FEED_GO_V1_MODELS_SERVE_CREDENTIAL", mc.ServeCredential,
		"FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS", mc.IDServeOtherMethods, "FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT", mc.IDServeOriginPreflight,
		"FEED_GO_V1_MODELS_SERVE_SESSION_ANON", mc.ServeSessionAnon,
		"FEED_GO_V1_MODELS_SERVE_SIGNED_IN", mc.ServeSignedIn, "FEED_GO_V1_MODELS_SERVE_OWN_USERNAME", mc.ServeOwnUsername, "FEED_GO_V1_MODELS_SERVE_OAUTH_KEY", mc.ServeOAuthKey,
		"FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER", mc.ServeKeyProvider, "FEED_GO_V1_MODELS_SERVE_KEY_NONE", mc.ServeKeyNone,
		"FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE", mc.ServeBearerWithCookie,
		"FEED_GO_V1_MODELS_SERVE_OWN_LIST", mc.ServeOwnList, "FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT", mc.ServeOwnListRecent,
		"FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING", mc.ServeQueryEncoding, "FEED_GO_V1_MODELS_SERVE_QUERY_UTF8", mc.ServeQueryUTF8,
		"REST_SCOPE_ENFORCE", mc.RestScopeEnforce)
	log.Info("public /api/v1/images", "FEED_GO_SERVE_V1_IMAGES", mc.ServeImages,
		"mounted", srv.V1ImagesFallback != nil,
		"FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS", cfg.V1ImagesServeGallerySettingsMiss,
		"FEED_GO_V1_IMAGES_BEARER_AUTH", mc.ImagesBearerAuth, "FEED_GO_V1_IMAGES_SERVE_BEARER", mc.ImagesServeBearer,
		"FEED_GO_V1_IMAGES_SERVE_SESSION", mc.ImagesServeSession,
		"FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN", mc.ImagesServeQueryToken, "FEED_GO_V1_ANSWER_UNKNOWN_KEY", mc.AnswerUnknownKey,
		"FEED_GO_V1_IMAGES_SERVE_KEY_NONE", mc.ImagesServeKeyNone, "FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE", mc.ImagesServeKeyScope,
		"FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY", mc.ImagesServeOAuthKey, "REST_SCOPE_ENFORCE", mc.RestScopeEnforce)
	log.Info("GET /api/v1/images legacy-path shapes", "FEED_GO_V1_IMAGES_SERVE_IMAGE_ID", cfg.V1ImagesServeImageID,
		"FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY", cfg.V1ImagesServeModelOnly,
		"FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS", cfg.V1ImagesIgnoreUnknownKeys)
	log.Info("GET /api/v1/images input shapes", "FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS", cfg.V1ImagesServeRepeatedFilters,
		"FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS", cfg.V1ImagesServeUnmappedSorts,
		"FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS", cfg.V1ImagesServeHotAsReactions, "image_hot_sort_read", imageHotSort != nil,
		"FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY", cfg.V1ImagesAnswerRepeatedKey,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_BOOL", cfg.V1ImagesAnswerInputBool,
		"FEED_GO_V1_IMAGES_ANSWER_SORT", cfg.V1ImagesAnswerSort,
		"FEED_GO_V1_IMAGES_ANSWER_BASE_MODELS", cfg.V1ImagesAnswerBaseModels,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER", cfg.V1ImagesAnswerInputNumber,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_USERNAME", cfg.V1ImagesAnswerInputUsername,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_PERIOD", cfg.V1ImagesAnswerInputPeriod,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_TYPE", cfg.V1ImagesAnswerInputType,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS", cfg.V1ImagesAnswerInputIDs,
		"FEED_GO_V1_IMAGES_ANSWER_TAGS", cfg.V1ImagesAnswerTags,
		"FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR", cfg.V1ImagesAnswerDateCursor,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION", cfg.V1ImagesAnswerInputFraction,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_SPELLING", cfg.V1ImagesAnswerInputSpelling,
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING", cfg.V1ImagesAnswerInputRouting,
		"FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS", cfg.V1ImagesServeOtherMethods,
		"FEED_GO_V1_IMAGES_SERVE_CRAWLERS", cfg.V1ImagesServeCrawlers)
	log.Info("public /api/search", "FEED_GO_SERVE_SEARCH", sc.Serve, "mounted", srv.SearchFallback != nil,
		"search_backend_configured", searchDeps.Upstream != nil, "FEED_GO_SEARCH_SERVE_PROFANITY", sc.ServeProfanity,
		"FEED_GO_SEARCH_PROFANITY_UNICODE", sc.ProfanityUnicode, "FEED_GO_SEARCH_ANSWER_METHOD", sc.AnswerMethod,
		"FEED_GO_SEARCH_ANSWER_REGION_BLOCKED", sc.AnswerRegionBlocked,
		"FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH", sc.AnswerMethodEscapedPath,
		"FEED_GO_SEARCH_ANSWER_INVALID", sc.AnswerInvalid,
		"FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION", sc.AnswerUpstreamRejection,
		"FEED_GO_SEARCH_ANSWER_RATE_LIMITED", sc.AnswerRateLimited,
		"FEED_GO_SEARCH_ANSWER_BODY_PARSER", sc.AnswerBodyParser,
		"FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS", sc.StripUnknownKeys,
		"FEED_GO_SEARCH_ANSWER_BANNED", sc.AnswerBanned,
		"FEED_GO_SEARCH_SERVE_CREDENTIAL", sc.ServeCredential,
		"FEED_GO_SEARCH_SERVE_OAUTH_KEY", mc.SearchServeOAuthKey,
		"FEED_GO_SEARCH_SERVE_SCOPED_KEY", mc.SearchServeScopedKey, "REST_SCOPE_ENFORCE", mc.RestScopeEnforce)
	log.Info("public tRPC answers' write format", "TRPC_WRITE_DEVALUE", cfg.WriteDevalue)
	log.Info("blocked-region requests answered here (451) instead of handed back", "FEED_GO_ANSWER_REGION_BLOCKED", cfg.AnswerRegionBlocked)
	// pprof only on the internal listener, and only with FEED_GO_PPROF set (default off).
	// OpenMetrics on request only with tracing on: the exemplars ride in that format alone.
	// The heap-threshold dump (FEED_GO_HEAP_DUMP, default off): off, no goroutine, no series, no route.
	if d := heapdump.Start(ctx, cfg.HeapDump, cfg.HeapDumpThresholdBytes(), reg, log); d != nil {
		srv.HeapDump = d.Handler()
		log.Info("heap-threshold dump enabled on the internal listener", "addr", cfg.InternalAddr,
			"path", heapdump.Path, "FEED_GO_HEAP_DUMP_THRESHOLD_MIB", cfg.HeapDumpThresholdMiB)
	}
	internal := server.InternalMux(srv, server.MetricsHandler(reg, tp != nil), cfg.Pprof)
	if cfg.Pprof {
		log.Info("pprof enabled on the internal listener", "addr", cfg.InternalAddr, "path", "/debug/pprof/")
	}

	// Timeouts and header limits per listener: server.PublicHTTPServer / InternalHTTPServer (a pprof
	// capture extends its own write deadline, so it is not cut by the internal write timeout).
	servers := []*http.Server{server.InternalHTTPServer(cfg.InternalAddr, internal)}
	// Without a fallback the public route could only answer the ported shapes: shadow-only deployments
	// do not listen publicly at all. An eval pod always listens: its hand-backs are the stub.
	if srv.EvalMode || srv.Fallback != nil || srv.V1Fallback != nil || srv.V1ImagesFallback != nil || srv.SearchFallback != nil {
		// The write deadline covers the longest computation a public route runs (Server.ListenerBudget).
		servers = append(servers, server.PublicHTTPServer(cfg.Addr, public, srv.ListenerBudget()))
	}
	errs := make(chan error, len(servers))
	for _, s := range servers {
		go func(s *http.Server) {
			log.Info("listening", "addr", s.Addr)
			if err := s.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errs <- err
			}
		}(s)
	}
	select {
	case err := <-errs:
		return err
	case <-ctx.Done():
	}
	// server.Drain: /readyz fails now, the listeners keep serving for ShutdownDelay (so requests the
	// router still sends here are answered, not refused), then they close and drain.
	log.Info("draining: readiness failing, listeners still serving", "FEED_GO_SHUTDOWN_DELAY_MS",
		cfg.ShutdownDelay.Milliseconds())
	server.Drain(&srv.Readiness, func() { time.Sleep(cfg.ShutdownDelay) }, func() {
		// One grace period for the whole sequence: first cancel the shadow samples and wait for them to
		// return (they hold replica connections), then drain the listeners' in-flight requests; the
		// deferred closes of the pool and both redis clients run after both.
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := srv.Close(shutdown); err != nil {
			log.Warn("shadow samples still running at the end of the grace period", "err", err)
		}
		for _, s := range servers {
			_ = s.Shutdown(shutdown)
		}
		// The eval capture's queued rows are sent once nothing can add more (the taps run on the
		// shadow path, ended by srv.Close, and on requests, drained above).
		for _, w := range []*chwrite.Writer{evalSamples, evalCases} {
			if w != nil {
				if err := w.Close(shutdown); err != nil {
					log.Warn("eval capture rows still queued at the end of the grace period", "err", err)
				}
			}
		}
		// The spans of the drained requests are exported before exit.
		if err := tp.Shutdown(shutdown); err != nil {
			log.Warn("trace exporter shutdown", "err", err)
		}
	})
	return nil
}
