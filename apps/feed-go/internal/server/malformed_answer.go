package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_TRPC_ANSWER_MALFORMED (Server.TRPCAnswerMalformed, DESIGN.md §6.3.1): a public tRPC request
// the app certainly refuses, whatever its state, is answered here at the app's status and tRPC code
// with this service's own message (nodeanswer.TRPCMalformed), instead of handed back. Each marking
// below names why the app's answer is certain; a request that is not certainly refused keeps its
// plain fallback. The fallback reason is unchanged, so with the switch off nothing differs.

// Messages this service writes with a TRPCMalformed answer. The origin refusal reuses the app's own
// message (trpcOriginError) and an absent input the ZodError message every z.object input schema
// gives `undefined` (infiniteNoInputError); the rest are this service's.
const (
	// MalformedEnvelopeMessage is the 400's message for an input the app's transformer or schema
	// cannot read at all (the app answers it BAD_REQUEST with its own message, or 500 for a primitive
	// `json`: DESIGN.md §6.3.1, measured).
	MalformedEnvelopeMessage = "Invalid input: the request input is not a readable tRPC input"
)

// malformedAnswer marks fb with a TRPCMalformed answer at status / code with message.
func malformedAnswer(fb error, status int, code, message string) error {
	return nodeanswer.Wrap(fb, nodeanswer.Answer{
		Kind: nodeanswer.TRPCMalformed, Status: status, TRPCCode: code, TRPCMessage: message,
	})
}

// inputReadAsNode reports whether the app reads r's `input` exactly as ParseInput read it: a GET (a
// query's only method), unbatched, every query pair Go reads the app reads too (queryReadAsNode), no
// body (bodyless), and tRPC's JSON content-type handler (jsonHandlerRequest; a form-data or
// octet-stream Content-Type is that handler's own 405 first).
func inputReadAsNode(r *http.Request) bool {
	return r.Method == http.MethodGet && !batched(r.URL) && queryReadAsNode(r.URL.RawQuery) && bodyless(r) &&
		jsonHandlerRequest(r.Header)
}

// envelopeFallback is the `input-envelope` fallback of a ParseInput refusal err, its safe detail
// naming the refusal's branch (trpc.EnvelopeBranch), marked with a 400 and MalformedEnvelopeMessage
// when the app certainly refuses that input too and reads it as ParseInput did (inputReadAsNode). The
// app's own answer, measured (DESIGN.md §6.3.1), is a 400 BAD_REQUEST, but a 500 for a `json` that is a
// primitive. Where the input reaches the validator (a `json` of null or an array), the app's
// enforceTokenScope (403 for a scoped key) or heavyProcedure's bulkhead (429) may answer first; this
// answer is 400 regardless (operator decision 2026-12-01: a malformed envelope is answered 400).
func envelopeFallback(r *http.Request, err error) error {
	branch, refused := trpc.EnvelopeBranch(err)
	fb := fallback.NewfSafe("input-envelope", branch, "%v", err)
	if !refused || !inputReadAsNode(r) {
		return fb
	}
	return malformedAnswer(fb, http.StatusBadRequest, "BAD_REQUEST", MalformedEnvelopeMessage)
}

// noInputAfterViewer is endpoint's answer to a GET with no `input` (fb, its `no-input` fallback) once
// the viewer resolves, as the app answers it: every middleware ahead of the input validator runs first
// (createContext's session, enforceTokenScope's key check: viewerAheadOfInput), then every z.object
// input schema refuses `undefined` with a 400 whose message is infiniteNoInputError's. Only with
// TRPCAnswerMalformed on (the viewer is not read for it otherwise) and the input read as the app reads
// it; a verified crawler or a viewer not decided here keeps the plain fallback, and enforceTokenScope's
// 403 (image.getInfinite and model.getAll with keyScopePaths) is the answer instead of the 400.
func (s *Server) noInputAfterViewer(ctx context.Context, r *http.Request, endpoint string, fb error) error {
	if !s.TRPCAnswerMalformed || s.Resolver == nil || !inputReadAsNode(r) {
		return fb
	}
	if s.verifiedBotFallback(r) != nil {
		return fb
	}
	if err := s.viewerAheadOfInput(ctx, r, endpoint); err != nil {
		return keyScopeOr(err, fb)
	}
	return malformedAnswer(fb, http.StatusBadRequest, "BAD_REQUEST", infiniteNoInputError.Message)
}

// keyScopeOr is err when it is keyScopeViewer's 403 to a key without the procedure's requiredScope
// (isKeyScope: the app's answer ahead of the input validator), fb for any other viewer error.
func keyScopeOr(err, fb error) error {
	if isKeyScope(err) {
		return err
	}
	return fb
}

// inputEnvelopeError is endpoint's answer to a ParseInput refusal err: an absent input
// (noInputAfterViewer), a `json` that is not an object on a refused-Origin path with a scoped key
// (image.getInfinite's and model.getAll's, keyScopePaths: originKeyEnvelope), any other refusal
// envelopeFallback's.
func (s *Server) inputEnvelopeError(ctx context.Context, r *http.Request, endpoint string, err error) error {
	fb := envelopeFallback(r, err)
	branch, _ := trpc.EnvelopeBranch(err)
	switch {
	case branch == "no-input":
		return s.noInputAfterViewer(ctx, r, endpoint, fb)
	case branch == "json-not-object" && s.keyScopePaths(endpoint) && refusedOriginKey(ctx) &&
		isKind(fb, nodeanswer.TRPCMalformed):
		return s.originKeyEnvelope(ctx, r, endpoint, fb)
	}
	return fb
}

// originRefusedCertain reports whether the app answers r its origin 401 whatever its credential holds,
// for a request carrying one: a production build with an allow-list, a GET, unbatched, Origin and
// Referer read as the app reads them (originHeadersDecided), and no credential the app could resolve
// to an API key (isBearerAuth, which alone admits a foreign origin): no `?token=`, and either no
// Authorization at all (cookieOnly) or a bearer this service already resolved to no session. A session
// cookie is resolved by createContext before the 401 (it may roll the cookie: the one header the app's
// answer can carry that this one does not).
func originRefusedCertain(allowed map[string]bool, r *http.Request, cookieOnly bool) bool {
	if len(allowed) == 0 || r.Method != http.MethodGet || batched(r.URL) || auth.AnyQueryToken(r.URL.RawQuery) ||
		!originHeadersDecided(r.Header) {
		return false
	}
	return !cookieOnly || (len(r.Header.Values("Authorization")) == 0 && v1models.HasSessionCookie(r.Header))
}

// originMalformed marks an `origin` fallback fb with the app's 401 (its own message) for
// TRPCAnswerMalformed.
func originMalformed(fb error) error {
	return malformedAnswer(fb, http.StatusUnauthorized, trpcOriginError.Code, trpcOriginError.Message)
}

// isKind reports whether err carries a fixed answer of kind k.
func isKind(err error, k nodeanswer.Kind) bool {
	a, ok := nodeanswer.From(err)
	return ok && a.Kind == k
}

// InputSortMessage is this service's message for image.getInfinite's 400 to a `sort` outside
// ImageSort (the app's is the ZodError's).
const InputSortMessage = "Invalid input: sort is not an image sort"

// inputSortAfterViewer is image.getInfinite's answer to a `sort` its input schema refuses (fb, the
// `input-sort` fallback feed.SortOutsideSchema marks), with InfiniteAnswerInputSort: the schema's
// 400 BAD_REQUEST once everything ahead of the validator runs as the app runs it (createContext's
// session and enforceTokenScope's key check: viewerAheadOfInput, whose 403 is the answer instead), for
// an input the app reads as ParseInput read it (inputReadAsNode) and no verified crawler, as
// noInputAfterViewer. Like the malformed envelope, the app's bulkhead 429 is not weighed (operator
// decision 2026-12-01). Otherwise fb stands.
func (s *Server) inputSortAfterViewer(ctx context.Context, r *http.Request, fb error) error {
	return s.schemaAfterViewer(ctx, r, fb, nodeanswer.InfiniteInputSort, InputSortMessage)
}

// schemaAfterViewer is image.getInfinite's answer to an input its schema certainly refuses (fb, the
// fallback the parser returned): the schema's 400 BAD_REQUEST of kind with message, once everything
// ahead of the validator runs as the app runs it (inputSortAfterViewer's conditions). Otherwise fb.
func (s *Server) schemaAfterViewer(ctx context.Context, r *http.Request, fb error, kind nodeanswer.Kind, message string) error {
	if s.Resolver == nil || !inputReadAsNode(r) || s.verifiedBotFallback(r) != nil {
		return fb
	}
	if err := s.viewerAheadOfInput(ctx, r, EndpointInfinite); err != nil {
		return keyScopeOr(err, fb)
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: kind, Status: http.StatusBadRequest,
		TRPCCode: "BAD_REQUEST", TRPCMessage: message})
}

// InputNullMessage is this service's message for image.getInfinite's 400 to a JSON null its input
// schema refuses at path (a schema key, `key.N` or `key.N.field`; the app's message is the ZodError's).
func InputNullMessage(path string) string {
	return "Invalid input: " + path + " does not accept null"
}

// inputNullAfterViewer is image.getInfinite's answer to an input holding a JSON null its schema refuses
// at path (fb, the `input-invalid` fallback feed.NullRefusedPath marks), with
// InfiniteNullParity: the schema's 400 under schemaAfterViewer's conditions, otherwise fb,
// the hand-back (never the page the null would be computed as).
func (s *Server) inputNullAfterViewer(ctx context.Context, r *http.Request, fb error, path string) error {
	return s.schemaAfterViewer(ctx, r, fb, nodeanswer.InfiniteInputNull, InputNullMessage(path))
}

// levelNullAnswer decides an image.getInfinite input whose level key (`browsingLevel` or
// `preCapBrowsingLevel`) is a JSON null (feed.InfiniteNullRefused's levelNull), once the viewer
// resolved and its domain cap (cap, the one the page is computed under) is known: applyDomainFeature
// rewrites the null to the cap where there is one (nil: the page is computed, the level read as
// absent, which is the cap too), and where there is none (cap 0) the schema refuses it: the 400 here
// for an input the app reads as ParseInput read it and no verified crawler (whose cap is decided
// apart); otherwise the `input-invalid` hand-back, never the computed page. A banned viewer needs no
// case of its own: trpcViewer moves it off ctx.user, so its cap is a signed-out one in the app, as it
// is here.
func levelNullAnswer(r *http.Request, key string, cap int, crawler bool) error {
	if cap != 0 {
		return nil
	}
	fb := fallback.NewfSafe("input-invalid", "null", "a level null the schema refuses")
	if crawler || !inputReadAsNode(r) {
		return fb
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: nodeanswer.InfiniteInputNull, Status: http.StatusBadRequest,
		TRPCCode: "BAD_REQUEST", TRPCMessage: InputNullMessage(key)})
}
