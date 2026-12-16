// Command app-data-go serves app clients their users' private app data. A read is answered from a
// per-user stream on the registry adapter, opened with a token this service exchanged from the user's
// own token as the adapter's relay, so the origin stays the only judge of what the user may read; when no stream can answer in time, from the site's document-store REST
// read, made with the same token. Browsers never subscribe to the registry themselves. See
// apps/app-data-go/README.md and DESIGN.md.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"

	"github.com/civitai/civitai/apps/app-data-go/internal/api"
	"github.com/civitai/civitai/apps/app-data-go/internal/cache"
	"github.com/civitai/civitai/apps/app-data-go/internal/config"
	"github.com/civitai/civitai/apps/app-data-go/internal/exchange"
	"github.com/civitai/civitai/apps/app-data-go/internal/metrics"
	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
	"github.com/civitai/civitai/apps/app-data-go/internal/registry"
	"github.com/civitai/civitai/apps/app-data-go/internal/rest"
	"github.com/civitai/civitai/apps/app-data-go/internal/session"
	"github.com/civitai/civitai/apps/app-data-go/internal/shared"
	"github.com/civitai/civitai/apps/app-data-go/internal/token"
	"github.com/civitai/civitai/apps/app-data-go/internal/writes"
)

// Stream timings that are not configuration: how long a stream that failed is not reopened; how
// long a collection the private feed does not serve is left to REST; how long before its exchanged
// token expires a stream is closed; how often a live stream re-checks its user's token; how long one
// exchange may take.
const (
	streamCooldown     = 30 * time.Second
	notPrivateCooldown = 15 * time.Minute
	expiryMargin       = 30 * time.Second
	tokenRecheck       = 2 * time.Minute
	exchangeTimeout    = 5 * time.Second
	// overlayMargin is how much longer than one adapter poll an acknowledged write is shown over a
	// stream that has not caught up with it (WRITES-DESIGN.md: "one poll interval plus 30 s").
	overlayMargin = 30 * time.Second
	// levelMaxAge closes a level stream an hour after it opened (a fresh snapshot of the board), and
	// maxSharedOverlays bounds the acknowledged shared writes held in all.
	levelMaxAge       = time.Hour
	maxSharedOverlays = 10_000
	// signedOutProbesPerApp bounds the signed-out reads of a collection major not yet known to
	// resolve that run at once per app (package shared, SIGNED-OUT).
	signedOutProbesPerApp = 2
	// serviceTokenScope is the one scope the level streams' service token asks for: the adapter's
	// service tokens must grant AppsRead (auth.jwt.ts).
	serviceTokenScope = "AppsRead"
	// stallWaiters bounds the reads that wait at once on a private stream that has not reached Live
	// after a read gave up on it (session.Options.StallWaiters): past it, a read is refused `stalled`.
	stallWaiters = 16
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("exit", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	for _, w := range cfg.Warnings() {
		log.Warn("configuration", "warning", w)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	reg := prometheus.NewRegistry()
	reg.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))

	// The private streams' manager, and with the shared reads on the level and per-viewer streams'.
	var mgr, levels, viewers *session.Manager
	var overlays *shared.Overlays
	var sharedReader *shared.Reader
	var m *metrics.Metrics
	stats := func() (int, int, int, int) {
		var sum session.Stats
		for _, mm := range []*session.Manager{mgr, levels, viewers} {
			if mm == nil {
				continue
			}
			st := mm.Stats()
			sum.Streams, sum.Live, sum.Records, sum.Bytes = sum.Streams+st.Streams, sum.Live+st.Live, sum.Records+st.Records, sum.Bytes+st.Bytes
		}
		return sum.Streams, sum.Live, sum.Records, sum.Bytes
	}
	m = metrics.New(reg, stats)
	// The shared cache (CACHE-DESIGN.md): nil, and nothing wired to it, when APP_DATA_CACHE_URL is unset.
	store, err := openCache(cfg, m, reg)
	if err != nil {
		return err
	}

	srv := &api.Server{
		REST: &rest.Client{BaseURL: cfg.RESTURL, MaxRecords: cfg.MaxRecords,
			HTTP: &http.Client{Timeout: cfg.RequestDeadline}},
		Metrics:   m,
		Gatherer:  reg,
		Log:       log.With("component", "api"),
		Deadline:  cfg.RequestDeadline,
		LiveWait:  cfg.LiveWait,
		RESTSlots: make(chan struct{}, cfg.RESTMaxInFlight),
	}
	// One verifier, and one key set, for the block exchange and the writes alike.
	var verifier *exchange.BlockVerifier
	if cfg.BlockJWKSURL != "" {
		verifier = &exchange.BlockVerifier{JWKSURL: cfg.BlockJWKSURL, HTTP: &http.Client{Timeout: exchangeTimeout}}
	}
	// This service's own service token, minted as its service client: the level streams' and the
	// registration's, one token. Nil without a service client, or with neither using it (the start
	// warned it is ignored).
	var svc *token.Source
	if cfg.SharedReads || cfg.Registration != nil {
		svc = serviceSource(ctx, cfg, m, log.With("component", "service-token"))
	}
	swept := make(chan struct{})
	if cfg.RegistryURL != "" {
		ex := &exchange.Exchanger{
			Config: exchange.Config{URL: cfg.Relay.TokenURL, ClientID: cfg.Relay.ClientID,
				ClientSecret: cfg.Relay.ClientSecret, Resource: cfg.Relay.Resource},
			HTTP: &http.Client{Timeout: exchangeTimeout},
		}
		// One router decides which tokens are exchanged, for the handler and the streams alike. Its
		// block cache is nil while APP_DATA_BLOCK_EXCHANGE is off: block tokens then read REST only.
		// The user exchange goes through a Guard (exchange.NewRouter): a token the hub refused is not sent
		// again for a while, and an address presenting many tokens the hub cannot exchange is throttled
		// before the hub.
		router, _ := exchange.NewRouter(ex.Exchange, func(o string) { m.UserExchangeGuard.WithLabelValues(o).Inc() })
		if cfg.BlockExchange {
			// Each block token is verified against the site's JWKS before it is sent to the hub.
			router.Blocks = &exchange.BlockCache{Hub: ex.ExchangeBlock, Verify: verifier.Check, Margin: expiryMargin,
				Observe: m.ObserveBlockExchange(log.With("component", "block-exchange"), cfg.Writes)}
		}
		srv.Exchangeable = router.Accepts
		// What a stream's open and its re-check exchange with: the router itself, unless the cache
		// stands in front of it (cache.Tokens: a hub token's exchange is answered from the cache only
		// within the re-check window; a re-check always asks the hub).
		open := cacheHooks{exchange: router.Exchange}
		if store != nil {
			open = withCache(store, router, m)
		}
		// One budget over every stream this process opens, private, level and per-viewer
		// (config.DefaultCacheBudgetBytes).
		budget := session.NewBudget(cfg.MaxSubscriptions, cfg.CacheBudgetBytes)
		mgr = session.New(session.ClientSubscriber{Client: &registry.Client{
			BaseURL: cfg.RegistryURL, UserAgent: "app-data-go", HTTP: registry.NewHTTPClient(),
		}}, session.Options{
			MaxStreams: cfg.MaxStreams, MaxPerToken: cfg.MaxStreamsPerToken,
			IdleTTL: cfg.IdleTTL, MaxAge: cfg.MaxAge,
			MaxRecords: cfg.MaxRecords, MaxBytes: cfg.MaxBytes, MaxOverlayBytes: cfg.MaxOverlayBytes,
			Budget: budget, Reserve: cfg.PrivateReserve(),
			Cooldown: streamCooldown, NotPrivateCooldown: notPrivateCooldown,
			Exchange: open.exchange, ExchangeFresh: open.fresh, Forget: open.forget,
			Snapshots: open.snapshots, Resumed: open.resumed,
			ExpiryMargin: expiryMargin, Recheck: tokenRecheck,
			Opened: m.StreamsOpened.Inc,
			Closed: func(reason string) { m.StreamsClosed.WithLabelValues(reason).Inc() },
			// Read-your-writes; zero with the writes off, which turns all of it off (session.Options).
			OverlayTTL:  overlayTTL(cfg),
			ReopenEvery: cfg.AdapterPoll,
			Floor:       func(outcome string) { m.FloorReopens.WithLabelValues(outcome).Inc() },
			Overlaid:    func(kind string) { m.Overlays.WithLabelValues(kind).Inc() },
			// The private feed judges the viewer's region too (WRITES-DESIGN.md, "Region").
			Region:       cfg.ForwardRegion,
			StallWaiters: stallWaiters,
			OpenStage:    m.ObserveStreamOpen,
		})
		srv.Streams = mgr
		if cfg.SharedReads {
			sub := session.ClientSubscriber{Client: &registry.Client{
				BaseURL: cfg.RegistryURL, UserAgent: "app-data-go", HTTP: registry.NewHTTPClient(),
			}}
			// The level streams run under this service's own token, minted as its service client
			// (client credentials), whatever subject a read names; one the registry refuses is
			// re-minted. With no service client every shared read is refused
			// service_client_unconfigured: never minted as the relay client, which the hub refuses.
			var serviceToken func(context.Context) (string, time.Time, error)
			var serviceRefused func()
			if svc != nil {
				serviceToken, serviceRefused = svc.TokenExpiring, svc.Invalidate
			}
			var reader *shared.Reader
			reader, levels, viewers = shared.NewReader(shared.Build{
				Sub: sub, Budget: budget,
				Level:          shared.Bounds{MaxStreams: cfg.LevelMaxStreams, MaxRecords: cfg.LevelMaxRecords, MaxBytes: cfg.LevelMaxBytes},
				Viewer:         shared.Bounds{MaxStreams: cfg.ViewerMaxStreams, MaxRecords: cfg.ViewerMaxRecords, MaxBytes: cfg.ViewerMaxBytes},
				ServiceToken:   serviceToken,
				ServiceRefused: serviceRefused,
				ForwardRegion:  cfg.ForwardRegion,
				ViewerExchange: router.Exchange,
				LevelMaxAge:    levelMaxAge,
				IdleTTL:        cfg.IdleTTL, MaxAge: cfg.MaxAge, Cooldown: streamCooldown, NotPrivateCooldown: notPrivateCooldown,
				ExpiryMargin: expiryMargin, Recheck: tokenRecheck, OverlayTTL: overlayTTL(cfg), ReopenEvery: cfg.AdapterPoll,
				MaxStreamsPerToken: cfg.MaxStreamsPerToken,
				Opened:             m.StreamsOpened.Inc,
				Closed:             func(reason string) { m.StreamsClosed.WithLabelValues(reason).Inc() },
				MaxOverlays:        maxSharedOverlays, MaxOverlayBytes: config.MaxSharedOverlayBytes,
				ProbesPerApp: signedOutProbesPerApp,
			})
			overlays = reader.Overlays
			srv.Shared = reader
			sharedReader = reader
			srv.Anonymous = verifier.CheckAnonymous
		}
		go func() {
			defer close(swept)
			var wg sync.WaitGroup
			for _, mm := range []*session.Manager{mgr, levels, viewers} {
				if mm != nil {
					wg.Go(func() { mm.Run(ctx, sweepInterval(cfg.IdleTTL)) })
				}
			}
			wg.Wait()
		}()
	} else {
		close(swept)
	}

	// The service registration (internal/registration): off unless APP_DATA_REGISTRATION_URL is set.
	registered, err := startRegistration(ctx, cfg, svc, m, log.With("component", "registration"))
	if err != nil {
		return err
	}

	var draining atomic.Bool
	srv.Ready = func() bool { return !draining.Load() }
	if cfg.Writes {
		site, err := url.Parse(cfg.WritesSiteURL)
		if err != nil {
			return err // config validated it; never reached
		}
		fwd := &writes.Forwarder{
			Site: site, Key: []byte(cfg.WritesSigningKey), Timeout: cfg.WritesTimeout,
			HTTP:   &http.Client{}, // bounded per forward by Timeout; redirects never followed (writes.Forwarder)
			Verify: verifier.Check, Ready: srv.Ready,
			Metrics: m, Log: log.With("component", "writes"),
		}
		if mgr != nil {
			fwd.Acked = mgr.Ack
		}
		if overlays != nil {
			fwd.Acked = shared.AckBoth(mgr, sharedReader)
		}
		srv.Writes = fwd
	}
	// A response may take as long as the slowest request: a read's deadline, or a forward's timeout.
	longest := max(cfg.RequestDeadline, cfg.WritesTimeout)
	httpSrv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      longest + 5*time.Second,
		IdleTimeout:       100 * time.Second,
	}
	log.Info("app-data-go starting", "addr", cfg.Addr, "registry", cfg.RegistryURL != "", "registration", cfg.Registration != nil, "block_exchange", cfg.BlockExchange,
		"writes", cfg.Writes, "shared_reads", cfg.SharedReads, "service_client", cfg.Service != nil, "forward_region", cfg.ForwardRegion, "cache", cfg.Cache != nil,
		"max_streams", cfg.MaxStreams, "max_streams_per_token", cfg.MaxStreamsPerToken,
		"max_subscriptions", cfg.MaxSubscriptions, "cache_budget_bytes", cfg.CacheBudgetBytes)

	served := make(chan error, 1)
	go func() { served <- httpSrv.ListenAndServe() }()
	select {
	case <-ctx.Done():
	case err = <-served:
		stop()
	}
	draining.Store(true)
	// In-flight writes are let finish: one cut off here would answer its client nothing, its outcome
	// unknown. New writes are refused 503 not_forwarded once draining is set. The wait is sized by the
	// forward timeout alone (a read cut off is only retried), and that timeout's cap
	// (config.MaxWritesTimeout) keeps it inside the pod's termination grace period.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), max(10*time.Second, cfg.WritesTimeout+config.ShutdownMargin))
	defer cancel()
	_ = httpSrv.Shutdown(shutdownCtx) //nolint:contextcheck // shutdown outlives the cancelled ctx by design
	<-swept
	<-registered
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// openCache is the shared cache when cfg names one, its series registered on reg; nil otherwise. It
// connects to nothing: the first operation dials.
func openCache(cfg *config.Config, m *metrics.Metrics, reg prometheus.Registerer) (*cache.Cache, error) {
	if cfg.Cache == nil {
		return nil, nil
	}
	resp, err := cache.ParseURL(cfg.Cache.URL)
	if err != nil {
		return nil, err // config validated it; never reached
	}
	resp.Password = cfg.Cache.Password
	store, err := cache.New(resp, cfg.Cache.Key, cache.Options{Timeout: cfg.Cache.Timeout,
		Observe: func(kind cache.Kind, op, outcome string) { m.ObserveCache(string(kind), op, outcome) }})
	if err != nil {
		return nil, err // config validated the key's length; never reached
	}
	m.EnableCache(reg, store.BreakerOpen)
	return store, nil
}

// cacheHooks are the private streams' session.Options that the cache sets; the zero value but
// exchange is no cache.
type cacheHooks struct {
	exchange, fresh func(context.Context, string) (exchange.Token, error)
	forget          func([32]byte)
	snapshots       session.Snapshots
	resumed         func(string)
}

// withCache puts store in front of router: the hub-token exchange (cache.Tokens), the block
// exchange's issued tokens (cache.Blocks, with the block exchange on), and the snapshots.
func withCache(store *cache.Cache, router *exchange.Router, m *metrics.Metrics) cacheHooks {
	tokens := &cache.Tokens{C: store, Exchange: router.Exchange, Recheck: tokenRecheck, Margin: expiryMargin}
	h := cacheHooks{exchange: tokens.Open, fresh: tokens.Fresh, forget: tokens.Forget,
		snapshots: cache.Snapshots{C: store}, resumed: m.ObserveResume}
	if router.Blocks != nil {
		router.Blocks.Shared = &cache.Blocks{C: store}
	}
	return h
}

// serviceSource is this service's service token, minted as cfg.Service at the relay's token endpoint
// for the relay's resource (the adapter's), each fetch counted (metrics ServiceTokenFetches): the level
// streams' and the registration's. One token serves both: the hub sets a service token's `roles` from
// the client's entry at the resource whatever scope is asked, so it carries ServiceRegistrant once
// that entry grants it. Nil without a service client. One token is minted at once in
// the background, as a start-up self-check: its outcome is logged (never the token), and the token it
// got is kept for the first use.
func serviceSource(ctx context.Context, cfg *config.Config, m *metrics.Metrics, log *slog.Logger) *token.Source {
	if cfg.Service == nil {
		return nil
	}
	svc := token.New(token.Config{URL: cfg.Relay.TokenURL, ClientID: cfg.Service.ClientID,
		ClientSecret: cfg.Service.ClientSecret, Resource: cfg.Relay.Resource, Scope: serviceTokenScope}, &http.Client{Timeout: exchangeTimeout})
	svc.OnFetch = m.ObserveServiceTokenFetch
	go selfCheck(ctx, svc, log)
	return svc
}

// startRegistration keeps this service's entity registered (registration.Registrar) until ctx ends,
// with svc's token, its calls counted (metrics Registrations); the channel closes when it has stopped.
// Off (the channel already closed) without cfg.Registration, which config allows only with the
// service client. It never stops the service, and does not deregister on shutdown: the other
// replicas hold the same lease (the registration package's comment).
func startRegistration(ctx context.Context, cfg *config.Config, svc *token.Source, m *metrics.Metrics, log *slog.Logger) (<-chan struct{}, error) {
	done := make(chan struct{})
	if cfg.Registration == nil || svc == nil {
		close(done)
		return done, nil
	}
	body, err := registration.Body(cfg.Registration.PublicURL)
	if err != nil {
		return nil, err // config validated the URL; never reached
	}
	r := &registration.Registrar{
		Endpoint: cfg.Registration.URL, URN: registration.URN, Body: body,
		Token: svc.Token, Invalidate: svc.Invalidate,
		HTTP: registration.NewHTTPClient(), Observe: m.ObserveRegistration, Log: log,
	}
	go func() {
		defer close(done)
		r.Run(ctx)
	}()
	return done, nil
}

// selfCheck mints the service token once and logs the outcome: never the token, and the error names
// only the endpoint's status and OAuth error code (token.EndpointError).
func selfCheck(ctx context.Context, svc *token.Source, log *slog.Logger) {
	ctx, cancel := context.WithTimeout(ctx, exchangeTimeout)
	defer cancel()
	if _, err := svc.Token(ctx); err != nil {
		log.Error("service token self-check failed: shared reads are refused until the hub mints it",
			"outcome", token.Outcome(err), "err", err)
		return
	}
	log.Info("service token self-check passed", "outcome", token.OutcomeOK)
}

// overlayTTL is how long an acknowledged write is shown over its stream: zero with the writes off.
func overlayTTL(cfg *config.Config) time.Duration {
	if !cfg.Writes {
		return 0
	}
	return cfg.AdapterPoll + overlayMargin
}

// sweepInterval checks for idle streams four times per idle TTL, at most every 10 seconds.
func sweepInterval(idle time.Duration) time.Duration {
	return min(idle/4, 10*time.Second)
}
