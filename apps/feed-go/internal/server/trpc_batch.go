package server

// FEED_GO_SERVE_TRPC_BATCH (Server.ServeTRPCBatch, DESIGN.md §38): a tRPC batch of the procedures this
// service serves by their own routes (batchRoutes), sent as one request, `/api/trpc/<p1>,<p2>,…?batch=1`
// (the web client's Go-transport batch, `feedGoTransportBatch`), or `?batch=1` on one procedure's own
// route. The batch is served only when every call in it is: each call is computed here exactly as its
// own route computes it unbatched (decideServe: the serve switch, the request policy, the origin, the
// caller limit, the compute in a serve slot), and the answers are written as the app writes a batch
// (writeBatch). If any call would not be served here (its procedure is not one of batchRoutes, its
// serve switch is off, or it ends in any fallback, refusal or fixed answer), the WHOLE batch is handed
// back to the app as it came (`batch-partial`), which answers it natively, still one request. A request
// outside the batch shape the app reads exactly as these calls is handed back too (`batch-shape`).
// Generalises the batch of one (infinite_batch.go, §14.13) to any number of calls.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// EndpointTRPCBatch is the batch route's feed_endpoint label (its span, its proxy hop and its errors).
const EndpointTRPCBatch = "trpc-batch"

// trpcBatchPattern is the batch route's PublicMux pattern: one path segment under /api/trpc/, which
// the exact procedure routes outrank. Only a comma list of known procedures is a batch (batchProcedures);
// any other path there is the mux's own 404, as before the route existed.
const trpcBatchPattern = "/api/trpc/{procedures}"

// The batch's hand-back reasons (feed_go_trpc_batch_total{reason}).
const (
	// ReasonTRPCBatchOff: FEED_GO_SERVE_TRPC_BATCH off, on the multi-procedure route.
	ReasonTRPCBatchOff = "trpc-batch-off"
	// ReasonBatchShape: a request the app does not read exactly as this batch's calls (or reads as more
	// calls than MaxTRPCBatchCalls), or whose answer is not written here as the app writes it.
	ReasonBatchShape = "batch-shape"
	// ReasonBatchPartial: at least one call would not be served here; its own reason is counted on
	// feed_go_trpc_batch_partial_calls_total.
	ReasonBatchPartial = "batch-partial"
	// ReasonBatchCanceled: the client went away; nothing is proxied (serveFallback's `canceled`).
	ReasonBatchCanceled = "canceled"
	// ReasonBatchDeadline: the batch's own deadline (the request budget, as one unbatched call's)
	// passed before every call was decided; the calls still running are abandoned.
	ReasonBatchDeadline = "batch-deadline"
)

// ReasonBatchProcedure is a call's own reason (feed_go_trpc_batch_partial_calls_total) when its
// procedure is a known tRPC route of this service but not one a batch serves (batchRoutes).
const ReasonBatchProcedure = "batch-procedure"

// TRPCBatchReasons lists every feed_go_trpc_batch_total reason of a handed-back batch, for seeding.
var TRPCBatchReasons = []string{ReasonTRPCBatchOff, ReasonBatchShape, ReasonBatchPartial, ReasonBatchDeadline, ReasonBatchCanceled}

// The feed_go_trpc_batch_total / _calls_total outcomes.
const (
	TRPCBatchServed     = "served"
	TRPCBatchHandedBack = "handed_back"
)

// MaxTRPCBatchCalls is the app's default tRPC batch cap (TRPC_MAX_BATCH_SIZE,
// src/shared/constants/trpc.constants.ts): a wider batch is handed back (`batch-shape`) for the app
// to answer as it does (its 400, or the calls if its own cap was raised).
const MaxTRPCBatchCalls = 30

// MaxTRPCBatchParallel bounds how many calls of one batch compute at once. Each call takes its own
// serve slot (MaxInFlight, shared by every public route), as it would unbatched: the bound lets one
// page's batch run in a single wave (costing its slowest call) without one batch holding most of a
// pod's slots. The batch's deadline (the request budget) bounds a wider batch's waves.
const MaxTRPCBatchParallel = 8

// TRPCBatchSlotWait is how long a batch call waits for a serve slot when every one is taken, before it
// is the `bulkhead` fallback (an unbatched call never waits: the Node bulkhead never queues). One call's
// bulkhead hands its whole batch back, so the app recomputes every call of it exactly when the pod is
// busiest; a slot frees as soon as any compute finishes, so a short wait admits most of those calls
// for a fraction of one call's time, bounded well inside the batch's deadline.
const TRPCBatchSlotWait = 25 * time.Millisecond

var (
	errTRPCBatchOff   = fallback.New(ReasonTRPCBatchOff)
	errBatchShape     = fallback.New(ReasonBatchShape)
	errBatchPartial   = fallback.New(ReasonBatchPartial)
	errBatchProcedure = fallback.New(ReasonBatchProcedure)
	errBatchCanceled  = fallback.New(ReasonBatchCanceled)
	errBatchDeadline  = fallback.New(ReasonBatchDeadline)
	// endpointOfProcedure is trpcProcedures inverted: each public tRPC procedure's endpoint label.
	endpointOfProcedure = func() map[string]string {
		m := make(map[string]string, len(trpcProcedures))
		for e, p := range trpcProcedures {
			m[p] = e
		}
		return m
	}()
)

// procedureRoute is one batch-served procedure's route: its endpoint label, its serve switch's
// fallback (nil when on) and its compute, exactly as its own public route runs them (serveProcedure).
type procedureRoute struct {
	endpoint string
	off      error
	fn       func(context.Context, *http.Request) (*computed, error)
}

// batchRoutes are the procedures a batch may serve: every public tRPC route whose handler is exactly
// serve(endpoint, procedure, off, fn) with nothing around it (serveProcedure runs each of them).
// model.getAssociatedResourcesCardData is one: its signed-in gate is part of its route's compute
// (associatedServeRoute), so a batch call is gated exactly as the unbatched request. Not
// image.getInfinite, model.getAll, image.getImagesAsPostsInfinite or image.getGenerationData: each
// wraps its compute in more (a retry, an audit row, its own batch of one), and the web client never
// batches them (NEVER_BATCH_PROCEDURES). A batch naming one of them is handed back (`batch-partial`,
// its call's reason `batch-procedure`).
var batchRoutes = map[string]func(s *Server) procedureRoute{
	ProcedureHomeBlock: func(s *Server) procedureRoute {
		return pick(EndpointHomeBlock, s.ServeHomeBlock, errHomeBlockOff, s.computeHomeBlock, s.computeHomeBlockFn)
	},
	ProcedureRemixCards: func(s *Server) procedureRoute {
		return pick(EndpointRemixCards, s.ServeRemixCards, errRemixCardsOff, s.computeRemixCards, s.computeRemixCardsFn)
	},
	ProcedureRemixVisibility: func(s *Server) procedureRoute {
		return pick(EndpointRemixVisibility, s.ServeRemixVisibility, errRemixVisibilityOff, s.computeRemixVisibility, s.computeRemixVisibilityFn)
	},
	ProcedureResourceSelect: func(s *Server) procedureRoute {
		return pick(EndpointResourceSelect, s.ServeResourceSelect, errResourceSelectOff, s.computeResourceSelect, s.computeResourceSelectFn)
	},
	ProcedureCommentSection: func(s *Server) procedureRoute {
		return pick(EndpointCommentSection, s.ServeCommentSection, errCommentSectionOff, s.computeCommentSection, s.computeCommentSectionFn)
	},
	ProcedureUserCreator: func(s *Server) procedureRoute {
		return pick(EndpointUserCreator, s.ServeUserCreator, errUserCreatorOff, s.computeUserCreator, s.computeUserCreatorFn)
	},
	ProcedureActiveSales: func(s *Server) procedureRoute {
		return pick(EndpointActiveSales, s.ServeActiveSales, errActiveSalesOff, s.computeActiveSales, s.computeActiveSalesFn)
	},
	ProcedureStorylinePosts: func(s *Server) procedureRoute {
		return pick(EndpointStorylinePosts, s.ServeStorylinePosts, errStorylinePostsOff, s.computeStorylinePosts, s.computeStorylinePostsFn)
	},
	ProcedureStickerPlacements: func(s *Server) procedureRoute {
		return pick(EndpointStickerPlacements, s.ServeStickerPlacements, errStickerPlacementsOff, s.computeStickerPlacements, s.computeStickerPlacementsFn)
	},
	ProcedureVotableTags: func(s *Server) procedureRoute {
		return pick(EndpointVotableTags, s.ServeVotableTags, errVotableTagsOff, s.computeVotableTags, s.computeVotableTagsFn)
	},
	ProcedureEngagedModels: func(s *Server) procedureRoute {
		return pick(EndpointEngagedModels, s.ServeEngagedModels, errEngagedModelsOff, s.computeEngagedModels, s.computeEngagedModelsFn)
	},
	ProcedureDonationGoal: func(s *Server) procedureRoute {
		return pick(EndpointDonationGoal, s.ServeDonationGoal, errDonationGoalOff, s.computeDonationGoal, s.computeDonationGoalFn)
	},
	ProcedurePlacementSpace: func(s *Server) procedureRoute {
		return pick(EndpointPlacementSpace, s.ServePlacementSpace, errPlacementSpaceOff, s.computePlacementSpace, s.computePlacementSpaceFn)
	},
	ProcedureCheckNotifications: func(s *Server) procedureRoute {
		return pick(EndpointCheckNotifications, s.ServeCheckNotifications, errCheckNotificationsOff, s.computeCheckNotifications, s.computeCheckNotificationsFn)
	},
	ProcedureLiveNow: func(s *Server) procedureRoute {
		return pick(EndpointLiveNow, s.ServeLiveNow, errLiveNowOff, s.computeLiveNow, s.computeLiveNowFn)
	},
	ProcedureSiteStatus: func(s *Server) procedureRoute {
		return pick(EndpointSiteStatus, s.ServeSiteStatus, errSiteStatusOff, s.computeSiteStatus, s.computeSiteStatusFn)
	},
	ProcedureBugLatest: func(s *Server) procedureRoute {
		return pick(EndpointBugLatest, s.ServeBugLatest, errBugLatestOff, s.computeBugLatest, s.computeBugLatestFn)
	},
	ProcedureChatUnreadCount: func(s *Server) procedureRoute {
		return pick(EndpointChatUnreadCount, s.ServeChatUnreadCount, errChatUnreadCountOff, s.computeChatUnreadCount, s.computeChatUnreadCountFn)
	},
	ProcedureDismissedAnnouncements: func(s *Server) procedureRoute {
		return pick(EndpointDismissedAnnouncements, s.ServeDismissedAnnouncements, errDismissedAnnouncementsOff, s.computeDismissedAnnouncements, s.computeDismissedAnnouncementsFn)
	},
	ProcedureStickerCosmetics: func(s *Server) procedureRoute {
		return pick(EndpointStickerCosmetics, s.ServeStickerCosmetics, errStickerCosmeticsOff, s.computeStickerCosmetics, s.computeStickerCosmeticsFn)
	},
	ProcedureFreeStanding: func(s *Server) procedureRoute {
		return pick(EndpointFreeStanding, s.ServeFreeStanding, errFreeStandingOff, s.computeFreeStanding, s.computeFreeStandingFn)
	},
	ProcedureSearchHydration: func(s *Server) procedureRoute {
		return pick(EndpointSearchHydration, s.ServeSearchHydration, errSearchHydrationOff, s.computeSearchHydration, s.computeSearchHydrationFn)
	},
	ProcedureEntityCollaborators: func(s *Server) procedureRoute {
		return pick(EndpointEntityCollaborators, s.ServeEntityCollaborators, errEntityCollaboratorsOff, s.computeEntityCollaborators, s.computeEntityCollaboratorsFn)
	},
	ProcedureAuctions: func(s *Server) procedureRoute {
		return pick(EndpointAuctions, s.ServeAuctions, errAuctionsOff, s.computeAuctions, s.computeAuctionsFn)
	},
	ProcedureFollowedAnnouncements: func(s *Server) procedureRoute {
		return pick(EndpointFollowedAnnouncements, s.ServeFollowedAnnouncements, errFollowedAnnouncementsOff, s.computeFollowedAnnouncements, s.computeFollowedAnnouncementsFn)
	},
	ProcedureContestDetails: func(s *Server) procedureRoute {
		return pick(EndpointContestDetails, s.ServeContestDetails, errContestDetailsOff, s.computeContestDetails, s.computeContestDetailsFn)
	},
	ProcedureAssociated: func(s *Server) procedureRoute {
		return s.associatedServeRoute()
	},
}

// pick is a route's procedureRoute: off is the switch's fallback when the switch is off, and fn is a
// test's override when set, else the compute.
func pick(endpoint string, on bool, offErr error, compute, override func(context.Context, *http.Request) (*computed, error)) procedureRoute {
	rt := procedureRoute{endpoint: endpoint, fn: compute}
	if !on {
		rt.off = offErr
	}
	if override != nil {
		rt.fn = override
	}
	return rt
}

// batchRoute is procedure's route, ok false for a procedure batchRoutes does not name.
func (s *Server) batchRoute(procedure string) (procedureRoute, bool) {
	f, ok := batchRoutes[procedure]
	if !ok {
		return procedureRoute{}, false
	}
	return f(s), true
}

// serveProcedure is the public route of one batchRoutes procedure, unbatched: serve with its route.
func (s *Server) serveProcedure(w http.ResponseWriter, r *http.Request, procedure string) {
	rt, _ := s.batchRoute(procedure)
	s.serve(w, r, rt.endpoint, procedure, rt.off, rt.fn)
}

// batchProcedures is the procedures a public tRPC path names, in call order: the path after /api/trpc/
// split on commas, as tRPC's batch reads it (one call per name); ok only when every name is one of
// this service's public tRPC procedures (any other is not routed here, as before: the mux's 404).
func batchProcedures(path string) ([]string, bool) {
	rest, ok := strings.CutPrefix(path, trpcPathPrefix)
	if !ok || rest == "" {
		return nil, false
	}
	procs := strings.Split(rest, ",")
	for _, p := range procs {
		if _, known := endpointOfProcedure[p]; !known {
			return nil, false
		}
	}
	return procs, true
}

// isBatchPath reports whether path is a multi-procedure batch path this service routes (batchProcedures, at
// least two names): the only paths the batch route's pattern takes from the mux's 404.
func isBatchPath(path string) bool {
	procs, ok := batchProcedures(path)
	return ok && len(procs) > 1
}

// batchInputs is each call's input (its superjson envelope, as sent) of a batch of n calls that tRPC
// v11's JSON handler reads exactly as those n calls, and whose answer this service writes as the app
// does; ok false for anything else. As batchOfOneInput (§14.13), for n calls:
//
//   - a GET with no body and a Content-Type the JSON handler takes (bodyless, jsonHandlerRequest);
//   - a query of exactly one `batch=1` and one `input`, read by Go as URLSearchParams reads it
//     (queryReadAsNode): no `token` or other pair, which the credential and policy steps read;
//   - not streamed (batchStreamed): a jsonl stream is not this format;
//   - `input` a JSON object whose keys are exactly "0" … "n-1" (call i reads `inputs[i]`; a missing
//     key is an undefined input and an extra one is ignored by the app, neither taken here);
//   - 1 ≤ n ≤ MaxTRPCBatchCalls.
func batchInputs(r *http.Request, n int) ([]string, bool) {
	if n < 1 || n > MaxTRPCBatchCalls || r.Method != http.MethodGet || !bodyless(r) ||
		!jsonHandlerRequest(r.Header) || !queryReadAsNode(r.URL.RawQuery) || batchStreamed(r.Header) {
		return nil, false
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q) != 2 || len(q["batch"]) != 1 || q["batch"][0] != "1" || len(q["input"]) != 1 {
		return nil, false
	}
	var inputs map[string]json.RawMessage
	if err := json.Unmarshal([]byte(q["input"][0]), &inputs); err != nil || len(inputs) != n {
		return nil, false
	}
	out := make([]string, n)
	for i := range out {
		call, ok := inputs[strconv.Itoa(i)]
		if !ok {
			return nil, false
		}
		out[i] = string(call)
	}
	return out, true
}

// trpcBatchCall is one call of a batch: its procedure and route, its input, and how it was decided.
type trpcBatchCall struct {
	procedure string
	rt        procedureRoute
	input     string
	cr        *callerRequest
	c         *computed
	err       error
	// finished: the call was decided (c or err set) before the batch stopped waiting for it.
	finished bool
	// elapsed is the call's own decision time (feed_go_request_duration_seconds of its route).
	elapsed time.Duration
}

// batchRun is one batch's calls in flight: each publishes its decision under mu, unless the batch has
// stopped waiting (abandoned: its deadline passed), in which case the call drops its own answer and
// takes back its caller-limit count itself, as the hand-back did for the others.
type batchRun struct {
	mu        sync.Mutex
	abandoned bool
	pending   int
	done      chan struct{}
}

// finish publishes call's decision, or cleans up after it when the batch was abandoned.
// ctx is the batch's: handedBack keeps its values, not its cancellation.
func (run *batchRun) finish(ctx context.Context, call *trpcBatchCall, c *computed, err error, elapsed time.Duration) {
	run.mu.Lock()
	if run.abandoned {
		run.mu.Unlock()
		c.release()
		call.cr.handedBack(ctx)
		return
	}
	call.c, call.err, call.elapsed, call.finished = c, err, elapsed, true
	run.pending--
	if run.pending == 0 {
		close(run.done)
	}
	run.mu.Unlock()
}

// ServeTRPCBatchHTTP is the batch route (trpcBatchPattern), and a batched request on one of
// batchRoutes' own routes with ServeTRPCBatch on (countTRPCEntry): a request whose path is not a list
// of known procedures is the mux's 404, as before.
func (s *Server) ServeTRPCBatchHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveBatchPath(w, r, true)
}

// serveBatchPath is ServeTRPCBatchHTTP; countEntry counts each call on feed_go_trpc_entry_total under
// its own route, as that route counts a request (the multi-procedure route; a batch on one route's own
// path was counted by that route's countTRPCEntry already).
func (s *Server) serveBatchPath(w http.ResponseWriter, r *http.Request, countEntry bool) {
	procs, ok := batchProcedures(r.URL.Path)
	if !ok {
		http.NotFound(w, r)
		return
	}
	if countEntry && s.Metrics != nil && s.Metrics.TRPCEntry != nil {
		entry, session := TRPCEntryLabels(r)
		for _, p := range procs {
			s.Metrics.TRPCEntry.WithLabelValues(endpointOfProcedure[p], entry, session).Inc()
		}
	}
	withProfileLabels(r.Context(), EndpointTRPCBatch, "serve", func(ctx context.Context) {
		s.serveTRPCBatch(w, r.WithContext(ctx), procs)
	})
}

// serveTRPCBatch serves the batch of procs on r, or hands the whole of it back (see the file comment).
func (s *Server) serveTRPCBatch(w http.ResponseWriter, r *http.Request, procs []string) {
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, "serve", EndpointTRPCBatch)
	defer span.End()
	if s.Tracer != nil {
		r = r.WithContext(ctx)
	}
	if !s.ServeTRPCBatch {
		s.handBackBatch(ctx, span, start, w, r, procs, nil, errTRPCBatchOff)
		return
	}
	inputs, ok := batchInputs(r, len(procs))
	if !ok {
		s.handBackBatch(ctx, span, start, w, r, procs, nil, errBatchShape)
		return
	}
	calls := make([]trpcBatchCall, len(procs))
	partial := false
	for i, p := range procs {
		rt, known := s.batchRoute(p)
		calls[i] = trpcBatchCall{procedure: p, rt: rt, input: inputs[i]}
		switch {
		case !known:
			calls[i].err = errBatchProcedure
		case rt.off != nil:
			calls[i].err = rt.off
		}
		partial = partial || calls[i].err != nil
	}
	handBack := errBatchPartial
	if !partial {
		if s.decideBatchCalls(r, procs, calls) {
			handBack = errBatchDeadline
			partial = true
		}
		for i := range calls {
			partial = partial || calls[i].err != nil
		}
	}
	if partial {
		s.handBackBatch(ctx, span, start, w, r, procs, calls, handBack)
		return
	}
	payloads := make([][]byte, len(calls))
	for i := range calls {
		payloads[i] = calls[i].c.payload
	}
	w.Header().Set(ServedByHeader, ServedByGo)
	writeBatch(w, payloads)
	for i := range calls {
		c := calls[i].c
		served := "served"
		if c.trivial {
			served = "served_empty"
		}
		// Each call counts as its own route's served call, as it would unbatched, with its own time.
		s.Metrics.Requests.WithLabelValues(calls[i].rt.endpoint, "serve", served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(calls[i].rt.endpoint, "serve", served), calls[i].elapsed.Seconds())
		s.noteWriteFormat(ctx, calls[i].rt.endpoint, c)
		c.release() // writeBatch has sent every payload and keeps none
	}
	setOutcome(span, "served")
	s.Metrics.TRPCBatch.WithLabelValues(EndpointTRPCBatch, TRPCBatchServed, "").Inc()
	s.Metrics.TRPCBatchCalls.WithLabelValues(EndpointTRPCBatch, TRPCBatchServed).Add(float64(len(calls)))
	tracing.Observe(ctx, s.Metrics.TRPCBatchDuration.WithLabelValues(EndpointTRPCBatch, TRPCBatchServed), time.Since(start).Seconds())
}

// decideBatchCalls decides every call of the batch r in this process (a batch costs its calls' CPU
// here and nothing in the app), at most MaxTRPCBatchParallel at once, under one deadline for the whole
// batch: the request budget, as one unbatched call's. The first call that will not be served cancels
// the rest and ends the wait (the batch is handed back whatever they answer), and a call not yet
// started is not. Calls still running when the wait ends are abandoned (each drops its answer and
// takes back its count when it ends, batchRun.finish); it reports whether the deadline ended it, those
// calls then marked `batch-deadline`.
func (s *Server) decideBatchCalls(r *http.Request, procs []string, calls []trpcBatchCall) (expired bool) {
	bctx, cancel := context.WithTimeout(r.Context(), s.budget())
	defer cancel()
	run := &batchRun{pending: len(calls), done: make(chan struct{})}
	sem := make(chan struct{}, min(len(calls), MaxTRPCBatchParallel))
	for i := range calls {
		call := &calls[i]
		if s.CallerLimit != nil {
			// Made here, so the hand-back can take back the count of a call it stopped waiting for.
			call.cr = &callerRequest{c: s.CallerLimit, endpoint: call.rt.endpoint, procedure: call.procedure, canHandBack: !s.batchHandBackOff(r, procs)}
		}
		select {
		case sem <- struct{}{}:
		case <-bctx.Done():
		}
		if bctx.Err() != nil {
			run.finish(bctx, call, nil, fallback.New("canceled"), 0)
			continue
		}
		s.batchCalls.Add(1)
		go func() {
			defer s.batchCalls.Done()
			defer func() { <-sem }()
			began := time.Now()
			c, err := s.decideBatchCall(bctx, r, call)
			// Published before the cancel, so the call that ended the batch keeps its own reason.
			run.finish(bctx, call, c, err, time.Since(began))
			if err != nil {
				cancel()
			}
		}()
	}
	select {
	case <-run.done:
	case <-bctx.Done():
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	run.abandoned = true
	if run.pending == 0 {
		return false
	}
	// Not waited for: the deadline passed, or a call that will not be served ended the batch (its
	// siblings are cancelled, and one that ignores that is not waited for either).
	expired = errors.Is(bctx.Err(), context.DeadlineExceeded)
	for i := range calls {
		if !calls[i].finished {
			calls[i].err = fallback.New("canceled")
			if expired {
				calls[i].err = errBatchDeadline
			}
		}
	}
	return expired
}

// decideBatchCall decides one call of the batch r as its own route decides it unbatched (decideServe):
// a request carrying that call's input as its only query pair on its procedure's own path, under its
// own caller-limit count (each call counts as it would unbatched; withCallerLimit), written as the app
// writes a call of a batch (trpc.WithBatchWrite: never edge-cached, so devalue for a capable client),
// waiting up to TRPCBatchSlotWait for a serve slot. A panic outside the compute (which recovers its own)
// is the `panic` fallback, counted, never a crash. The serve-side parity sample and the eval capture
// take no batch call (§38).
func (s *Server) decideBatchCall(ctx context.Context, r *http.Request, call *trpcBatchCall) (c *computed, err error) {
	defer func() {
		if v := recover(); v != nil {
			s.panicked(EndpointTRPCBatch, v, debug.Stack())
			c.release()
			c, err = nil, fallback.New("panic")
		}
	}()
	if s.batchCallHook != nil {
		s.batchCallHook(call.procedure)
	}
	if call.cr != nil {
		ctx = context.WithValue(ctx, callerRequestKey{}, call.cr)
		ctx = auth.WithResolveGate(ctx, call.cr.gate)
	}
	if s.WriteDevalue && trpc.CanDecodeDevalueResponse(r.Header) {
		ctx = trpc.WithDevalueWrite(ctx)
	}
	ctx = withSlotWait(trpc.WithBatchWrite(ctx), TRPCBatchSlotWait)
	u := *r.URL
	u.Path = trpcPathPrefix + call.procedure
	u.RawPath = ""
	u.RawQuery = url.Values{"input": {call.input}}.Encode()
	cr := r.WithContext(ctx)
	cr.URL = &u
	cr.RequestURI = u.RequestURI()
	withProfileLabels(ctx, call.rt.endpoint, "serve", func(pctx context.Context) {
		c, err = s.decideServe(cr.WithContext(pctx), call.rt.endpoint, nil, call.rt.fn)
	})
	if err != nil && c != nil {
		c.release()
		c = nil
	}
	return c, err
}

type slotWaitKey struct{}

// withSlotWait has a public compute on ctx wait up to d for a serve slot (acquireServeWithin).
func withSlotWait(ctx context.Context, d time.Duration) context.Context {
	return context.WithValue(ctx, slotWaitKey{}, d)
}

// slotWaitPoll is how often a waiting call retries for a serve slot.
const slotWaitPoll = time.Millisecond

// acquireServeWithin is acquireServe, waiting up to ctx's slot wait (withSlotWait; none: no wait, as
// every unbatched call) for a slot to free, polling, and never past ctx. A wait is counted
// (feed_go_trpc_batch_slot_wait_total: endpoint, acquired | bulkhead).
func (s *Server) acquireServeWithin(ctx context.Context, endpoint string) bool {
	if s.acquireServe() {
		return true
	}
	d, _ := ctx.Value(slotWaitKey{}).(time.Duration)
	if d <= 0 {
		return false
	}
	t := time.NewTimer(d)
	defer t.Stop()
	tick := time.NewTicker(slotWaitPoll)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			if s.acquireServe() {
				s.Metrics.TRPCBatchSlotWait.WithLabelValues(endpoint, SlotWaitAcquired).Inc()
				return true
			}
			continue
		case <-t.C:
		case <-ctx.Done():
		}
		s.Metrics.TRPCBatchSlotWait.WithLabelValues(endpoint, SlotWaitBulkhead).Inc()
		return false
	}
}

// The feed_go_trpc_batch_slot_wait_total outcomes.
const (
	SlotWaitAcquired = "acquired"
	SlotWaitBulkhead = "bulkhead"
)

// batchHandBackOff reports whether the batch on r cannot be handed back: it carries NoHandbackHeader,
// or one of its procedures' routes is in FEED_GO_HANDBACK_OFF (handBackOff).
func (s *Server) batchHandBackOff(r *http.Request, procs []string) bool {
	if r.Header.Get(NoHandbackHeader) != "" {
		return true
	}
	for _, p := range procs {
		if rt, ok := s.batchRoute(p); ok && s.HandBackOff[rt.endpoint] {
			return true
		}
	}
	return false
}

// handBackBatch hands the whole batch on r back to the app, as it came, under err (one of
// TRPCBatchReasons): each call's caller-limit count is taken back (the app counts the calls again),
// any answer computed is dropped, and each call that would not be served is counted under its own
// reason. A client gone is proxied nothing. Where the batch cannot be handed back (batchHandBackOff,
// or no fallback upstream outside eval mode) it is answered with the hand-back-off 503 for every call,
// as a batch (trpc.WriteBatchAppErrors). Eval mode's stub is handBack's.
func (s *Server) handBackBatch(ctx context.Context, span trace.Span, start time.Time, w http.ResponseWriter, r *http.Request, procs []string, calls []trpcBatchCall, err error) {
	if r.Context().Err() != nil {
		err = errBatchCanceled
	}
	reason := fallback.Reason(err)
	for i := range calls {
		call := &calls[i]
		if call.c != nil {
			call.c.release()
			call.c = nil
		}
		if call.cr != nil {
			call.cr.handedBack(ctx)
		}
		if call.err != nil && (reason == ReasonBatchPartial || reason == ReasonBatchDeadline) {
			why := fallback.Reason(call.err)
			if why == "" {
				why = HandbackReasonError
			}
			// A sibling cancelled after the first unserved call is not a reason of its own.
			if why != "canceled" {
				s.Metrics.TRPCBatchPartialCalls.WithLabelValues(endpointOfProcedure[call.procedure], why).Inc()
			}
		}
	}
	setOutcome(span, "fallback")
	s.noteFallback(ctx, "serve", EndpointTRPCBatch, err)
	s.Metrics.TRPCBatch.WithLabelValues(EndpointTRPCBatch, TRPCBatchHandedBack, reason).Inc()
	s.Metrics.TRPCBatchCalls.WithLabelValues(EndpointTRPCBatch, TRPCBatchHandedBack).Add(float64(len(procs)))
	tracing.Observe(ctx, s.Metrics.TRPCBatchDuration.WithLabelValues(EndpointTRPCBatch, TRPCBatchHandedBack), time.Since(start).Seconds())
	if reason == ReasonBatchCanceled {
		return
	}
	if !s.EvalMode && (s.Fallback == nil || s.batchHandBackOff(r, procs)) {
		writeBatchHandBackOff(w, procs, reason)
		return
	}
	s.handBack(s.Fallback, w, r, EndpointTRPCBatch, err)
}

// writeBatchHandBackOff is writeHandBackOff for a batch: SERVICE_UNAVAILABLE for each call, in a batch
// answer, after the next.config.mjs headers, with X-Feed-Go-Served: go and the reason.
func writeBatchHandBackOff(w http.ResponseWriter, procs []string, reason string) {
	h := w.Header()
	for _, x := range v1models.ConfigHeaders() {
		h.Set(x.Name, x.Value)
	}
	h.Set(ServedByHeader, ServedByGo)
	h.Set(HandbackReasonHeader, reason)
	trpc.WriteBatchAppErrors(w, procs, &trpc.Error{Code: "SERVICE_UNAVAILABLE", HTTPStatus: http.StatusServiceUnavailable, Message: HandBackOffMessage})
}

// registerTRPCBatch registers the batch's metrics on reg and seeds them: every outcome with its
// reasons, and every batch-served route with every serve switch's reason, so a ramp's first event is
// an increase, not a new series.
func (m *Metrics) registerTRPCBatch(reg prometheus.Registerer) {
	m.TRPCBatch = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_trpc_batch_total",
		Help: "tRPC batches (FEED_GO_SERVE_TRPC_BATCH) by outcome: served (every call computed here) or handed_back, with the reason (trpc-batch-off, batch-shape, batch-partial, batch-deadline, canceled; empty when served).",
	}, []string{EndpointLabel, "outcome", "reason"})
	m.TRPCBatchCalls = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_trpc_batch_calls_total",
		Help: "Calls in the tRPC batches of feed_go_trpc_batch_total, by the batch's outcome (served or handed_back).",
	}, []string{EndpointLabel, "outcome"})
	m.TRPCBatchPartialCalls = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_trpc_batch_partial_calls_total",
		Help: "Calls that made a tRPC batch hand back (batch-partial, batch-deadline), by the call's route and its own reason: its fallback's, batch-procedure (a procedure a batch does not serve), panic (outside its compute) or batch-deadline (still running at the batch's deadline).",
	}, []string{EndpointLabel, "reason"})
	m.TRPCBatchDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "feed_go_trpc_batch_duration_seconds",
		Help:    "Wall time deciding a tRPC batch (excludes a proxied hand-back), by outcome.",
		Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10},
	}, []string{EndpointLabel, "outcome"})
	m.TRPCBatchSlotWait = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_trpc_batch_slot_wait_total",
		Help: "tRPC batch calls that found every serve slot taken and waited (up to TRPCBatchSlotWait), by route and outcome: acquired (a slot freed in time) or bulkhead (it did not: the call, and so its batch, handed back).",
	}, []string{EndpointLabel, "outcome"})
	reg.MustRegister(m.TRPCBatch, m.TRPCBatchCalls, m.TRPCBatchPartialCalls, m.TRPCBatchDuration, m.TRPCBatchSlotWait)
	m.TRPCBatch.WithLabelValues(EndpointTRPCBatch, TRPCBatchServed, "")
	for _, reason := range TRPCBatchReasons {
		m.TRPCBatch.WithLabelValues(EndpointTRPCBatch, TRPCBatchHandedBack, reason)
	}
	for _, o := range []string{TRPCBatchServed, TRPCBatchHandedBack} {
		m.TRPCBatchCalls.WithLabelValues(EndpointTRPCBatch, o)
		m.TRPCBatchDuration.WithLabelValues(EndpointTRPCBatch, o)
	}
	s := &Server{}
	for p := range batchRoutes {
		rt, _ := s.batchRoute(p)
		m.TRPCBatchPartialCalls.WithLabelValues(rt.endpoint, fallback.Reason(rt.off))
		for _, o := range []string{SlotWaitAcquired, SlotWaitBulkhead} {
			m.TRPCBatchSlotWait.WithLabelValues(rt.endpoint, o)
		}
	}
}
