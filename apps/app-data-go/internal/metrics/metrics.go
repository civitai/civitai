// Package metrics is the service's Prometheus series. Every label has a fixed value set; no label
// ever holds a token, a user, an app or a collection (unbounded, and a user names a person: the auth
// extension's Telemetry section).
package metrics

import (
	"log/slog"
	"slices"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/app-data-go/internal/exchange"
	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
	"github.com/civitai/civitai/apps/app-data-go/internal/token"
)

// Sources are the `source` values of app_data_reads_total: where a read's answer came from.
// `none` is a read refused before either was asked (bad request, no token, overloaded), or a
// registry-only read the registry did not answer (outcome `registry_only`).
var Sources = []string{"registry", "rest", "none"}

// FallbackReasons are the `reason` values of app_data_fallbacks_total: why a read went to REST.
// `empty` is a stream that holds nothing, which the origin also answers a token it refuses.
// `unkeyed` is a `keyPrefix` read of a stream whose records carry no key (an adapter that predates
// private keys), which cannot be filtered. `read_hooked` is a collection whose approved manifest
// declares a read hook, which only the site runs: the adapter ended its stream (api.ReadHookedReason).
var FallbackReasons = []string{
	"registry_off", "token_not_exchangeable", "empty", "capacity", "token_capacity", "not_live", "stalled",
	"cooling_down", "invalid_token", "exchange_refused", "not_private", "too_large", "ended", "failed", "closed",
	"block_spent", "block_cache_full", "unkeyed", "cursor_expired", "read_hooked",
}

// SharedRefusalReasons are the `reason` values of app_data_shared_refusals_total: why a shared or
// signed-out read (api/shared.go: the level streams and the per-viewer stream) was answered with a
// refusal (401, 503) instead of documents. Each is the code the answer carries, except where one code
// covers two causes or names none:
//   - viewer_refused, block_mismatch (both answer `refused`), block_token_refused (`unauthenticated`:
//     a signed-out block token the verifier refused), signed_out_busy (`capacity`: shared.ErrSignedOutBusy;
//     `capacity` itself is the stream caps, session.ErrCapacity);
//   - the stream reasons (capacity … cursor_expired, failed, read_hooked) are the ones
//     app_data_fallbacks_total names, from the same mapping (api.fallbackReason), but a shared read
//     never goes to REST, so no read is counted in both (`read_hooked`: a read-hooked collection,
//     refused 503, fail closed);
//   - `other` is a reason not in this list: never expected, and a sign this list needs the new one.
//
// Not refusals, not counted: 200, 404 not_found, and a 400 (a request this service does not take).
var SharedRefusalReasons = []string{
	"token_not_exchangeable", "unverifiable", "block_token_refused", "sign_in_required", "viewer_refused",
	"block_mismatch", "unkeyed", "too_large", "floor_not_met", "not_resolved", "service_client_unconfigured",
	"service_token_refused", "service_token_unavailable", "signed_out_busy",
	"capacity", "token_capacity", "not_live", "stalled", "cooling_down", "invalid_token", "exchange_refused",
	"not_private", "ended", "closed", "block_spent", "block_cache_full", "cursor_expired", "failed",
	"read_hooked", "other",
}

// CloseReasons are the `reason` values of app_data_streams_closed_total (session.Close*).
var CloseReasons = []string{"idle", "age", "expiry", "invalid_token", "exchange_refused", "not_private", "revoked", "too_large", "end", "malformed", "error", "shutdown", "block_spent", "block_cache_full", "cursor_expired", "floor_reopen",
	// A stream its one read released when it moved to another schema major (session.CloseReleased).
	"released",
	// A level stream whose service token was not minted (shared.CloseServiceToken*).
	"service_token_refused", "service_token_unavailable"}

// Outcomes are the `outcome` values of app_data_reads_total. `registry_only` is a read that asked for
// the registry's answer only (api.RegistryOnlyHeader) and that the registry could not answer: REST
// was not read, and the read is not counted in app_data_fallbacks_total. `floor_not_met` is a read
// whose floor (`minSeq`) its stream did not meet (503); `not_found` and `unavailable` are the keyed
// get's 404 and its other 503s, answered without a REST read.
var Outcomes = []string{"ok", "refused", "bad_request", "unauthenticated", "busy", "error", "registry_only", "floor_not_met", "not_found", "unavailable"}

// FloorOutcomes are the `outcome` values of app_data_floor_reopens_total (session.Floor*): a read
// whose floor its stream had not met was met by the one reopen, still not met after it, or not
// reopened because this interval's reopen was spent.
var FloorOutcomes = []string{"met", "still_behind", "spent"}

// ImpliedMajorOutcomes (app_data_implied_major_total, api/major.go): matched, moved, unnamed, hint_dropped.
var ImpliedMajorOutcomes = []string{"matched", "moved", "unnamed", "hint_dropped"}

// OverlayKinds are the `kind` values of app_data_cache_overlays_total (session.Overlay*).
var OverlayKinds = []string{"record", "delete_marker"}

// BlockOutcomes are the `outcome` values of app_data_block_exchanges_total (exchange.Block*). Only
// `refused` and `remembered` carry a refusal code in `error` (exchange.RefusalCodes); the rest `none`.
var BlockOutcomes = []string{
	exchange.BlockIssued, exchange.BlockReused, exchange.BlockRefused, exchange.BlockRemembered,
	exchange.BlockFailed, exchange.BlockSpent, exchange.BlockFull, exchange.BlockUnverifiable,
	exchange.BlockRateLimited,
}

// GuardOutcomes are the `outcome` values of app_data_user_exchange_guarded_total (exchange.Guard*).
var GuardOutcomes = []string{exchange.GuardThrottled, exchange.GuardRemembered, exchange.GuardJoined}

// WriteOps are the `op` values of app_data_writes_total and app_data_write_forward_seconds (the
// write routes, WRITES-DESIGN.md "The API"). PATCH is no write route: the mux answers it 405.
var WriteOps = []string{"create", "put", "delete", "info"}

// WriteOutcomes are the `outcome` values of app_data_writes_total. `2xx`, `4xx` and `501` are the
// store's answer, passed on. `refused_here` is a request this service refused before forwarding it
// (its shape, its token); `unavailable` is `503 not_forwarded` refused here (shutting down, the
// block-token key set unavailable, the request could not be built), and `signature` is `503
// not_forwarded` for the site's refusal of the forward itself (its signature check, or its internal
// route off), each safe to resend; `unknown` is a
// forward whose answer was lost (`504`, a site 5xx other than 501, a transport error, the timeout, a
// redirect).
var WriteOutcomes = []string{"2xx", "4xx", "501", "refused_here", "unknown", "unavailable", "signature"}

// CacheOps are the `op` values of app_data_cache_ops_total, each with the `outcome` values it can
// have (cache.Op*, cache.Outcome*): a get's hit, miss, invalid (a value that did not open: another key
// or format, or garbage, read as a miss) or error; a set's or del's ok or error; and for each,
// skipped_breaker (not asked: the breaker was open). `kind` is one of CacheKinds.
var CacheOps = map[string][]string{
	"get": {"hit", "miss", "invalid", "error", "skipped_breaker"},
	"set": {"ok", "error", "skipped_breaker"},
	"del": {"ok", "error", "skipped_breaker"},
}

// CacheKinds are the `kind` values of app_data_cache_ops_total (cache.Kind*).
var CacheKinds = []string{"block", "user", "snapshot"}

// ResumeOutcomes are the `outcome` values of app_data_stream_resumes_total (session.Resume*).
var ResumeOutcomes = []string{"synced", "cursor_refused", "unsupported", "discarded"}

// OpenStages are the `stage` values of app_data_stream_open_seconds (session.Stage*).
var OpenStages = []string{"exchange", "subscribe", "snapshot", "total"}

// Metrics holds the series.
type Metrics struct {
	Reads         *prometheus.CounterVec
	Fallbacks     *prometheus.CounterVec
	StreamsOpened prometheus.Counter
	StreamsClosed *prometheus.CounterVec
	ReadTime      *prometheus.HistogramVec
	// StreamOpen is the time of each stage of a private stream's open, by stage (OpenStages;
	// ObserveStreamOpen): how long a stream takes to warm up, and where.
	StreamOpen *prometheus.HistogramVec
	// BlockExchanges counts App Block token exchanges by outcome and refusal code; zero while the block
	// exchange is off.
	BlockExchanges *prometheus.CounterVec
	// UserExchangeGuard counts hub-token exchanges not sent to the hub, by outcome (GuardOutcomes).
	UserExchangeGuard *prometheus.CounterVec
	// Writes counts the write routes' answers by op and outcome (WriteOps, WriteOutcomes); zero while
	// APP_DATA_WRITES is off.
	Writes *prometheus.CounterVec
	// WriteForward is the time of each forward to the site, by op: only requests that were sent.
	WriteForward *prometheus.HistogramVec
	// FloorReopens counts reads whose floor their stream had not met, by outcome (FloorOutcomes);
	// Overlays the acknowledged writes shown over a stream, by kind (OverlayKinds). Zero while
	// APP_DATA_WRITES is off.
	FloorReopens *prometheus.CounterVec
	Overlays     *prometheus.CounterVec
	// ImpliedMajor counts no-major reads' major decisions, by outcome (ImpliedMajorOutcomes).
	ImpliedMajor *prometheus.CounterVec
	// SignedOutReads counts signed-out viewers' shared reads by outcome (Outcomes); zero while
	// APP_DATA_WRITES is off.
	SignedOutReads *prometheus.CounterVec
	// SharedRefusals counts shared and signed-out reads answered with a refusal, by reason
	// (SharedRefusalReasons; ObserveSharedRefusal); zero while APP_DATA_WRITES is off.
	SharedRefusals *prometheus.CounterVec
	// ServiceTokenFetches counts each call to the hub's token endpoint for the service token (the level
	// streams' and the registration's: one token), by outcome (token.Outcomes: ok, refused,
	// unavailable); zero without a service client.
	ServiceTokenFetches *prometheus.CounterVec
	// Registrations counts the calls to the registry adapter's service registration API, by outcome
	// (registration.Outcomes); zero while APP_DATA_REGISTRATION_URL is unset.
	Registrations *prometheus.CounterVec
	// CacheOps counts the shared cache's operations by kind, op and outcome (CacheOps), and Resumes the
	// private streams resumed from a snapshot, by outcome (ResumeOutcomes). Both nil, and not
	// registered, unless EnableCache was called (APP_DATA_CACHE_URL set).
	CacheOps *prometheus.CounterVec
	Resumes  *prometheus.CounterVec
}

// EnableCache registers the shared cache's series on reg: app_data_cache_ops_total,
// app_data_stream_resumes_total, and app_data_cache_breaker_open (1 while breakerOpen reports the
// breaker open). Without it none of them exists, so a service with no cache exposes what it did
// before.
func (m *Metrics) EnableCache(reg prometheus.Registerer, breakerOpen func() bool) {
	m.CacheOps = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "app_data_cache_ops_total",
		Help: "Shared cache (valkey) operations, by what they hold (kind), op and outcome (skipped_breaker: not asked, the breaker open). Every error is a miss or a no-op: the service never fails on the cache.",
	}, []string{"kind", "op", "outcome"})
	m.Resumes = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "app_data_stream_resumes_total",
		Help: "Private streams resumed from a cached snapshot, by outcome (synced: served after the adapter's first poll; cursor_refused, unsupported: started over from a fresh snapshot; discarded: the snapshot was not usable).",
	}, []string{"outcome"})
	reg.MustRegister(m.CacheOps, m.Resumes, prometheus.NewGaugeFunc(prometheus.GaugeOpts{
		Name: "app_data_cache_breaker_open",
		Help: "1 while the shared cache's circuit breaker is open (valkey not asked), else 0.",
	}, func() float64 {
		if breakerOpen() {
			return 1
		}
		return 0
	}))
	for _, kind := range CacheKinds {
		for op, outcomes := range CacheOps {
			for _, o := range outcomes {
				m.CacheOps.WithLabelValues(kind, op, o)
			}
		}
	}
	for _, o := range ResumeOutcomes {
		m.Resumes.WithLabelValues(o)
	}
}

// ObserveCache counts one cache operation (cache.Options.Observe).
func (m *Metrics) ObserveCache(kind, op, outcome string) {
	m.CacheOps.WithLabelValues(kind, op, outcome).Inc()
}

// ObserveResume counts one resume by its outcome (session.Options.Resumed).
func (m *Metrics) ObserveResume(outcome string) {
	m.Resumes.WithLabelValues(outcome).Inc()
}

// ObserveServiceTokenFetch is token.Source.OnFetch: it counts each fetch by its outcome.
func (m *Metrics) ObserveServiceTokenFetch(err error) {
	m.ServiceTokenFetches.WithLabelValues(token.Outcome(err)).Inc()
}

// ObserveRegistration counts one registration call by its outcome (registration.Registrar.Observe). An
// outcome outside registration.Outcomes is not counted, so the label set stays the registered one.
func (m *Metrics) ObserveRegistration(outcome string) {
	if !slices.Contains(registration.Outcomes, outcome) {
		return
	}
	m.Registrations.WithLabelValues(outcome).Inc()
}

// Stats is what the session manager holds now (session.Stats), read at scrape time.
type Stats func() (streams, live, records, bytes int)

// New registers the series on reg.
func New(reg prometheus.Registerer, stats Stats) *Metrics {
	m := &Metrics{
		Reads: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_reads_total",
			Help: "Reads answered, by where the answer came from and its outcome (refused: the site refused the token or the collection).",
		}, []string{"source", "outcome"}),
		Fallbacks: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_fallbacks_total",
			Help: "Reads that went to the REST document store instead of a registry stream, by why.",
		}, []string{"reason"}),
		StreamsOpened: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "app_data_streams_opened_total",
			Help: "Per-user registry streams opened.",
		}),
		StreamsClosed: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_streams_closed_total",
			Help: "Per-user registry streams closed, by why.",
		}, []string{"reason"}),
		ReadTime: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "app_data_read_duration_seconds",
			Help:    "Time to answer a read, by where the answer came from.",
			Buckets: []float64{.001, .005, .01, .05, .1, .25, .5, 1, 2, 4, 8},
		}, []string{"source"}),
		StreamOpen: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "app_data_stream_open_seconds",
			Help:    "Time of each stage of a private stream's open, by stage (exchange: the token exchange call, a refused or failed one included; subscribe: a subscription call that returned a stream; snapshot: from that call to Live, or a resume's sync; total: from the read that opened the stream to Live). A stream that never reaches Live observes no snapshot and no total.",
			Buckets: []float64{.01, .05, .1, .25, .5, 1, 2, 4, 8, 15, 30, 60, 120},
		}, []string{"stage"}),
		BlockExchanges: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_block_exchanges_total",
			Help: "App Block token exchanges at the hub, by outcome (issued, reused, refused, remembered, failed, spent, full, unverifiable) and the refusal code (local: refused here, never sent).",
		}, []string{"outcome", "error"}),
		UserExchangeGuard: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_user_exchange_guarded_total",
			Help: "Hub-token exchanges not sent to the hub, by outcome (throttled: the viewer's address presented too many tokens not seen exchanged; remembered: the hub refused this token moments ago; joined: the same token's exchange was in flight, its answer shared).",
		}, []string{"outcome"}),
		Writes: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_writes_total",
			Help: "Write-route answers (and info), by op and outcome (2xx, 4xx, 501: the store's; refused_here; unavailable, signature: 503 not_forwarded; unknown: 504, the outcome lost).",
		}, []string{"op", "outcome"}),
		WriteForward: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "app_data_write_forward_seconds",
			Help:    "Time of one forward to the site's internal storage route, by op.",
			Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 30, 60},
		}, []string{"op"}),
		ImpliedMajor: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_implied_major_total",
			Help: "Reads naming no schema major, by how their major was decided.",
		}, []string{"outcome"}),
		FloorReopens: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_floor_reopens_total",
			Help: "Reads whose floor (minSeq) their stream had not met, by outcome (met, still_behind: after the one reopen; spent: no reopen left in this poll interval).",
		}, []string{"outcome"}),
		Overlays: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_cache_overlays_total",
			Help: "Acknowledged writes shown over their token's stream until it shows them, by kind (record, delete_marker).",
		}, []string{"kind"}),
		SignedOutReads: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_signed_out_reads_total",
			Help: "Signed-out viewers' shared-collection reads, served from the level streams, by outcome.",
		}, []string{"outcome"}),
		SharedRefusals: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_shared_refusals_total",
			Help: "Shared-collection and signed-out reads answered with a refusal (401, 503) instead of documents, by why. Each is also one app_data_reads_total{source=\"registry\"} refused, unavailable or floor_not_met (and, signed out, one app_data_signed_out_reads_total); never an app_data_fallbacks_total, as a shared read never goes to REST.",
		}, []string{"reason"}),
		ServiceTokenFetches: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_service_token_fetch_total",
			Help: "Calls to the hub's token endpoint for the service token (level streams, registration), by outcome (ok; refused: the hub refused this client; unavailable: unreachable, a 429 or 5xx, or no token in the answer).",
		}, []string{"outcome"}),
		Registrations: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "app_data_registration_total",
			Help: "Calls to the registry adapter's service registration API keeping this service's entity registered, by outcome (registered, renewed; lease_lost: registering again; conflict, unauthorized, forbidden, invalid, token_failed, unavailable: retried with backoff).",
		}, []string{"outcome"}),
	}
	gauge := func(name, help string, pick func(s, l, r, b int) int) prometheus.Collector {
		return prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: name, Help: help}, func() float64 {
			return float64(pick(stats()))
		})
	}
	reg.MustRegister(m.Reads, m.Fallbacks, m.StreamsOpened, m.StreamsClosed, m.ReadTime, m.StreamOpen, m.BlockExchanges, m.UserExchangeGuard,
		m.Writes, m.WriteForward, m.FloorReopens, m.ImpliedMajor, m.Overlays, m.SignedOutReads, m.SharedRefusals, m.ServiceTokenFetches,
		m.Registrations,
		gauge("app_data_streams_open", "Per-user registry streams open now (each counts against the origin's subscription caps).",
			func(s, _, _, _ int) int { return s }),
		gauge("app_data_streams_live", "Open streams that have sent Live, so reads are answered from them.",
			func(_, l, _, _ int) int { return l }),
		gauge("app_data_cached_records", "Records held in every stream's cache, acknowledged writes shown over a stream included.",
			func(_, _, r, _ int) int { return r }),
		gauge("app_data_cached_bytes", "Approximate bytes held in every stream's cache.",
			func(_, _, _, b int) int { return b }),
	)
	// Every labelled series exists from the start, at zero, so a rate over it is never absent.
	for _, s := range Sources {
		m.ReadTime.WithLabelValues(s)
		for _, o := range Outcomes {
			m.Reads.WithLabelValues(s, o)
		}
	}
	for _, r := range FallbackReasons {
		m.Fallbacks.WithLabelValues(r)
	}
	for _, st := range OpenStages {
		m.StreamOpen.WithLabelValues(st)
	}
	for _, r := range CloseReasons {
		m.StreamsClosed.WithLabelValues(r)
	}
	for _, o := range ImpliedMajorOutcomes {
		m.ImpliedMajor.WithLabelValues(o)
	}
	for _, o := range FloorOutcomes {
		m.FloorReopens.WithLabelValues(o)
	}
	for _, k := range OverlayKinds {
		m.Overlays.WithLabelValues(k)
	}
	for _, o := range Outcomes {
		m.SignedOutReads.WithLabelValues(o)
	}
	for _, r := range SharedRefusalReasons {
		m.SharedRefusals.WithLabelValues(r)
	}
	for _, op := range WriteOps {
		m.WriteForward.WithLabelValues(op)
		for _, o := range WriteOutcomes {
			m.Writes.WithLabelValues(op, o)
		}
	}
	for _, o := range token.Outcomes {
		m.ServiceTokenFetches.WithLabelValues(o)
	}
	for _, o := range registration.Outcomes {
		m.Registrations.WithLabelValues(o)
	}
	for _, o := range GuardOutcomes {
		m.UserExchangeGuard.WithLabelValues(o)
	}
	for _, o := range BlockOutcomes {
		if o != exchange.BlockRefused && o != exchange.BlockRemembered {
			m.BlockExchanges.WithLabelValues(o, "none")
			continue
		}
		for _, c := range exchange.RefusalCodes {
			m.BlockExchanges.WithLabelValues(o, c)
		}
	}
	return m
}

// ObserveStreamOpen observes one stage of a stream's open (session.Options.OpenStage). A stage outside
// OpenStages is not observed, so the label set stays the registered one.
func (m *Metrics) ObserveStreamOpen(stage string, d time.Duration) {
	if !slices.Contains(OpenStages, stage) {
		return
	}
	m.StreamOpen.WithLabelValues(stage).Observe(d.Seconds())
}

// ObserveSharedRefusal counts one shared read answered with a refusal. A reason outside
// SharedRefusalReasons is counted as `other`, so the label set stays the registered one.
func (m *Metrics) ObserveSharedRefusal(reason string) {
	if !sharedRefusalReason[reason] {
		reason = "other"
	}
	m.SharedRefusals.WithLabelValues(reason).Inc()
}

var sharedRefusalReason = func() map[string]bool {
	out := make(map[string]bool, len(SharedRefusalReasons))
	for _, r := range SharedRefusalReasons {
		out[r] = true
	}
	return out
}()

// Log messages for a block token not exchanged (ObserveBlockExchange), by what its read does next.
const (
	// BlockNotExchangedREST: APP_DATA_WRITES off, the read falls back to REST (a registry-only read
	// answers `source: none`).
	BlockNotExchangedREST = "block token not exchanged; the read falls back to REST"
	// BlockNotExchangedRefused: APP_DATA_WRITES on, every read is cut over (private) or shared, and
	// neither has a REST fallback: the read is answered with its refusal (401 or 503).
	BlockNotExchangedRefused = "block token not exchanged; the read is refused (no REST fallback with APP_DATA_WRITES on)"
)

// ObserveBlockExchange is the exchange.BlockCache observer: it counts each outcome and logs every one
// that leaves the read without a stream, with the hub's refusal code and what the read does instead:
// writes is APP_DATA_WRITES (BlockNotExchangedREST, BlockNotExchangedRefused). Neither carries a
// token, user or app.
func (m *Metrics) ObserveBlockExchange(log *slog.Logger, writes bool) func(outcome, code string) {
	msg, next := BlockNotExchangedREST, "rest"
	if writes {
		msg, next = BlockNotExchangedRefused, "refused"
	}
	return func(outcome, code string) {
		m.BlockExchanges.WithLabelValues(outcome, code).Inc()
		// A token refused here or not checkable here is counted, not logged: a flood of made-up tokens (or a
		// JWKS outage) must not become a flood of log lines.
		if log == nil || outcome == exchange.BlockIssued || outcome == exchange.BlockReused ||
			outcome == exchange.BlockUnverifiable || code == exchange.LocalRefusalCode {
			return
		}
		log.Info(msg, "outcome", outcome, "error", code, "read", next)
	}
}
