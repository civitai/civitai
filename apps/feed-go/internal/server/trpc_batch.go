package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// The single-call batch of `model.getAll` (FEED_GO_TRPC_SERVE_SINGLE_BATCH, default off; DESIGN.md
// §15.8.1). The web client never batches the procedure (NEVER_BATCH_PROCEDURES in src/utils/trpc.ts),
// yet a share of its signed-in traffic arrives as a tRPC batch holding exactly one call, as a GET
// (`?batch=1&input={"0":<envelope>}`) or a POST (`?batch=1`, the body `{"0":<envelope>}`; the app's
// handler sets allowMethodOverride, so a query may be a POST). With the switch on, exactly that shape
// is computed as the unbatched GET with `input=<envelope>` is computed, and answered in tRPC's batch
// envelope (trpc.WriteBatchResult). Every other request naming `batch` is handed back under one of
// the reasons below, and any error of the computation, the region block aside, is handed back too:
// nothing here writes a batched error.

// The fallback reasons of a request naming `batch` that is not the single-call shape (switch on only).
const (
	// ReasonTRPCBatchShape: the query or the input is not exactly the one-call shape: a `batch` value
	// other than one `1`, a query Node and this service could read differently (url.ParseQuery refuses
	// it, or it holds a `;`), a path other than the procedure's own (a comma list, an escaped path), a
	// GET without exactly one `input`, a GET with a body or a Content-Type other than JSON, a POST that
	// also names `input` in its query, an input or body that is not a JSON object with the single key
	// "0" whose value is an object (two calls, another key, a duplicate key, trailing bytes, malformed
	// JSON in a GET's `input`).
	ReasonTRPCBatchShape = "trpc-batch-shape"
	// ReasonTRPCBatchBody: a POST's body is not one Next's body parser and tRPC's JSON handler read as
	// this service reads it: a Content-Type that is not exactly application/json (case-sensitive, as
	// tRPC's `startsWith('application/json')`, with no charset but UTF-8), a Content-Encoding, a body
	// over maxTRPCBatchBody, or a body that is not JSON (Next's own 400 before tRPC runs).
	ReasonTRPCBatchBody = "trpc-batch-body"
	// ReasonTRPCBatchStream: the request asks for tRPC's streamed batch (httpBatchStreamLink: a
	// `trpc-accept` header, or `application/jsonl` in Accept), a JSON-lines answer not written here.
	ReasonTRPCBatchStream = "trpc-batch-stream"
	// ReasonTRPCBatchMethod: a method other than GET or POST (Node answers HEAD 204, and refuses the
	// rest before any procedure runs).
	ReasonTRPCBatchMethod = "trpc-batch-method"
	// ReasonTRPCBatchCacheable: the computation returned an answer with a cache TTL for a batch, which
	// createContext never gives one (computeModelGetAll does not: modelGetAllTTL). Never expected; a
	// guard on the seam between the route and its compute, so a batch is never written with a format
	// chosen for an edge-cacheable answer.
	ReasonTRPCBatchCacheable = "trpc-batch-cacheable"
)

// TRPCBatchReasons are the reasons above, seeded on feed_go_trpc_batch_total. They are not in
// RequestFallbackReasons (feed_go_fallback_total's request-determined set, which an external consumer
// mirrors as requestDeterminedRe in metrics_seed_test.go): there they are lazy series.
var TRPCBatchReasons = []string{ReasonTRPCBatchShape, ReasonTRPCBatchBody, ReasonTRPCBatchStream, ReasonTRPCBatchMethod, ReasonTRPCBatchCacheable}

// maxTRPCBatchBody bounds the POST body read here: the site-search body bound (Next's default API
// body-parser limit, 1 MiB). The app's tRPC route reads up to 17 MB, so a larger body is not refused
// by Node: it is handed back (trpc-batch-body) and Node answers it.
const maxTRPCBatchBody = maxSearchBody

// The outcomes of feed_go_trpc_batch_total.
const (
	BatchOutcomeAnswered      = "answered"       // computed here and written as a one-element batch
	BatchOutcomeRegionBlocked = "region_blocked" // the app's 451, which it answers before tRPC runs, a batch included
	BatchOutcomeHandedBack    = "handed_back"    // handed to the Node app (or not proxied: canceled), by the fallback reason
	// BatchReasonNone is the reason label of an outcome that is not a hand-back.
	BatchReasonNone = "none"
)

// batchCall is a request naming `batch` on the public model.getAll route, carried on its context
// from ServeModelGetAllHTTP through serve. With synthetic set the request serve runs is the unbatched
// GET built from the one call (singleBatchRequest): its answer is written as a batch, its errors are
// handed back as orig, the request as it came. Without it (the switch off, or a shape not answered)
// serve runs orig itself, exactly as before; only the outcome is noted. outcome and reason are set by
// serve (noteBatch) and counted by the route after it returns.
type batchCall struct {
	orig      *http.Request
	body      []byte // a POST's body, as read (nil for a GET)
	synthetic bool
	outcome   string
	reason    string
}

type batchCallKey struct{}

func withBatchCall(ctx context.Context, b *batchCall) context.Context {
	return context.WithValue(ctx, batchCallKey{}, b)
}

// batchCallOf is the request's batchCall, nil for a request that names no `batch` (every other route).
func batchCallOf(ctx context.Context) *batchCall {
	b, _ := ctx.Value(batchCallKey{}).(*batchCall)
	return b
}

// singleBatchServed reports whether ctx is the computation of an answered single-call batch.
func singleBatchServed(ctx context.Context) bool {
	b := batchCallOf(ctx)
	return b != nil && b.synthetic
}

// note records the outcome serve reached (nil-safe).
func (b *batchCall) note(outcome string, err error) {
	if b == nil {
		return
	}
	b.outcome, b.reason = outcome, BatchReasonNone
	if outcome == BatchOutcomeHandedBack {
		if b.reason = fallback.Reason(err); b.reason == "" {
			b.reason = "error"
		}
	}
}

// singleBatchRequest decides a request naming `batch` with the switch on. For the single-call shape
// it returns the unbatched GET serve computes (the batchCall, synthetic, on its context) and nil; for
// any other it returns the request to hand back, r as it came (a POST's body left replayable for the
// proxy), and its fallback. b is the request's batchCall (orig r); singleBatchRequest fills it.
func singleBatchRequest(r *http.Request, b *batchCall) (*http.Request, error) {
	switch r.Method {
	case http.MethodGet, http.MethodPost:
	default:
		return r, fallback.New(ReasonTRPCBatchMethod)
	}
	// The path is exactly the procedure's (the mux routes only that pattern; an escaped form is read by
	// Node's decodeURIComponent, which is not reproduced). A comma list never matches the pattern.
	if r.URL.Path != "/api/trpc/"+ProcedureModelGetAll || r.URL.RawPath != "" {
		return r, fallback.New(ReasonTRPCBatchShape)
	}
	// url.ParseQuery and Node's URLSearchParams agree only on a query ParseQuery accepts without a `;`
	// (queryReadAsNode). tRPC batches on `searchParams.get('batch') === '1'`: exactly one value, `1`.
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || !queryReadAsNode(r.URL.RawQuery) || len(q["batch"]) != 1 || q.Get("batch") != "1" {
		return r, fallback.New(ReasonTRPCBatchShape)
	}
	// getAcceptHeader: `trpc-accept` when present, else `application/jsonl` among Accept's values.
	if streamedBatch(r.Header) {
		return r, fallback.New(ReasonTRPCBatchStream)
	}
	var raw []byte
	if r.Method == http.MethodGet {
		// tRPC's JSON handler reads a GET's `input` query value (the only one: two are not decided here);
		// a body or a non-JSON Content-Type is Next's or another handler's to refuse.
		if len(q["input"]) != 1 || !bodyless(r) || !jsonHandlerRequest(r.Header) {
			return r, fallback.New(ReasonTRPCBatchShape)
		}
		raw = []byte(q.Get("input"))
	} else {
		if _, ok := q["input"]; ok {
			return r, fallback.New(ReasonTRPCBatchShape)
		}
		if err := batchJSONBody(r); err != nil {
			return r, err
		}
		var over bool
		var rerr error
		r, raw, over, rerr = bufferBody(r, maxTRPCBatchBody)
		if rerr != nil {
			return r, rerr
		}
		b.orig, b.body = r, raw
		if over || !json.Valid(raw) {
			// Over the bound, or not JSON: Next's parser answers its own 400 for the latter.
			return r, fallback.New(ReasonTRPCBatchBody)
		}
	}
	inner, ok := singleBatchInput(raw)
	if !ok {
		return r, fallback.New(ReasonTRPCBatchShape)
	}
	// The unbatched GET: the same headers, host and context, the other query values kept, `batch`
	// dropped and `input` set to the one call's envelope, as the compute reads an unbatched request.
	// r's context already carries b (serveModelGetAllBatch), so the computation sees it.
	delete(q, "batch")
	q.Set("input", string(inner))
	b.synthetic = true
	g := asGet(r)
	g.TransferEncoding = nil
	g.URL.RawQuery = q.Encode()
	g.RequestURI = g.URL.RequestURI()
	return g, nil
}

// streamedBatch reports whether tRPC answers r as a streamed batch, read as getAcceptHeader reads it
// but wider: any `trpc-accept` header at all (tRPC streams only on `application/jsonl`, but any value
// there is the client's own protocol choice), or `application/jsonl` among Accept's comma-separated
// values.
func streamedBatch(h http.Header) bool {
	if len(h.Values("Trpc-Accept")) > 0 {
		return true
	}
	for _, v := range h.Values("Accept") {
		for _, t := range strings.Split(v, ",") {
			if strings.TrimSpace(t) == "application/jsonl" {
				return true
			}
		}
	}
	return false
}

// batchJSONBody checks a POST's body is read here as Next's body parser and tRPC's JSON handler read
// it: one Content-Type, starting with `application/json` exactly as tRPC's isMatch tests it (case
// included: `Application/JSON` passes Next's parser and fails tRPC's, 415), whose media type is
// application/json with no charset but UTF-8 (Next decodes any other with iconv), and no
// Content-Encoding.
func batchJSONBody(r *http.Request) error {
	values := r.Header.Values("Content-Type")
	if len(values) != 1 || !strings.HasPrefix(values[0], "application/json") || len(r.Header.Values("Content-Encoding")) > 0 {
		return fallback.New(ReasonTRPCBatchBody)
	}
	mt, params, err := mime.ParseMediaType(values[0])
	if err != nil || mt != "application/json" {
		return fallback.New(ReasonTRPCBatchBody)
	}
	if cs, ok := params["charset"]; ok && !strings.EqualFold(cs, "utf-8") {
		return fallback.New(ReasonTRPCBatchBody)
	}
	return nil
}

// singleBatchInput is the one call's input of a batch's inputs object raw: the raw JSON of the value
// of its key "0", when raw is a JSON object holding that key and no other (a duplicate key included,
// which JSON.parse would resolve to its last value) and the value is an object, with nothing after it
// but whitespace. Anything else reports false.
func singleBatchInput(raw []byte) ([]byte, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, false
	}
	if t, err := dec.Token(); err != nil || t != "0" {
		return nil, false
	}
	var v json.RawMessage
	if err := dec.Decode(&v); err != nil {
		return nil, false
	}
	if t, err := dec.Token(); err != nil || t != json.Delim('}') {
		return nil, false
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, false
	}
	v = bytes.TrimSpace(v)
	if len(v) == 0 || v[0] != '{' {
		return nil, false
	}
	return v, true
}

// bufferBody reads r's body, up to max bytes and one more, and returns r with its body replayable (the
// bytes read, then whatever was left) for a hand-back's proxy, the bytes read, and whether the body is
// over max. A read that fails (the client went away) is the `canceled` fallback, which is not proxied.
// A request with no body reads as nil.
func bufferBody(r *http.Request, max int) (*http.Request, []byte, bool, error) {
	if r.Body == nil || r.Body == http.NoBody {
		return r, nil, false, nil
	}
	buf, err := io.ReadAll(io.LimitReader(r.Body, int64(max)+1))
	if err != nil {
		return r, nil, false, fallback.New("canceled")
	}
	r2 := *r // a shallow copy, as WithContext makes, with the same context
	r2.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(buf), r.Body), r.Body}
	return &r2, buf, len(buf) > max, nil
}

// serveModelGetAllBatch is ServeModelGetAllHTTP for a request naming `batch`: with the switch on (and
// the route on), the single-call shape is served as a batch and every other shape handed back under
// its reason; off, the request runs exactly as before. Either way its outcome is counted on
// feed_go_trpc_batch_total.
func (s *Server) serveModelGetAllBatch(w http.ResponseWriter, r *http.Request, off error, fn func(context.Context, *http.Request) (*computed, error)) {
	b := &batchCall{orig: r}
	r = r.WithContext(withBatchCall(r.Context(), b))
	b.orig = r
	if off == nil && s.TRPCServeSingleBatch {
		r, off = singleBatchRequest(r, b)
		if off != nil {
			// The request to hand back is the one as it came (its body replayable).
			b.orig = r
		}
	}
	s.serve(w, r, EndpointModelGetAll, ProcedureModelGetAll, off, fn)
	if s.Metrics != nil && s.Metrics.TRPCBatch != nil && b.outcome != "" {
		s.Metrics.TRPCBatch.WithLabelValues(EndpointModelGetAll, b.outcome, b.reason).Inc()
	}
}
