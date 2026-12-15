package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_INFINITE_SERVE_BATCH (Server.InfiniteServeBatch, DESIGN.md §14.13): image.getInfinite's
// public route answers a tRPC batch of one call (`?batch=1`, its `input` an object whose `"0"` is the
// call's superjson envelope) as the app answers it, when the call is answered here: the unbatched
// call's result, as a one-element JSON array, never edge-cached. Everything else about such a request
// (any refusal, fixed answer, 503 or fallback) is handed back as the request came, so the app writes
// every answer but the served page; and a batch outside batchOfOneInput's shape is the
// `input-envelope` hand-back, as before.

// batchOfOneKey carries the batch request as it came (*http.Request) on the context of the unbatched
// request computed in its place.
type batchOfOneKey struct{}

// batchOriginal is the batch request r stands for (withBatchOriginal), or nil for any other request.
func batchOriginal(ctx context.Context) *http.Request {
	orig, _ := ctx.Value(batchOfOneKey{}).(*http.Request)
	return orig
}

// asReceived is the request as it reached the route: the batch r stands for (on r's context), or r.
func asReceived(r *http.Request) *http.Request {
	if b := batchOriginal(r.Context()); b != nil {
		return b.WithContext(r.Context())
	}
	return r
}

// batchOfOneInput is the one call's input of a batch the app reads as image.getInfinite's call 0 alone,
// exactly as an unbatched request with that input, and whose answer this service can write as the
// app does (writeBatchOfOne); ok false for anything else. tRPC v11's JSON handler
// (jsonContentTypeHandler, resolveResponse): a batch is `batch` exactly "1"; its `input` is
// JSON.parse'd and must be an object (else its BAD_REQUEST); call i's input is `inputs[i]`,
// deserialized on its own; one path is one call. Taken here only when:
//
//   - a GET with no body, and a Content-Type tRPC's JSON handler takes (bodyless, jsonHandlerRequest);
//   - the query is exactly one `batch=1` and one `input`, read by Go as URLSearchParams reads it
//     (queryReadAsNode): no `token` or any other pair, which the credential and policy steps read;
//   - not streamed: no `trpc-accept` header and no `application/jsonl` in Accept (getAcceptHeader),
//     which turn a batch into a jsonl stream;
//   - `input` a JSON object holding exactly the key "0" (other keys the app ignores; none is taken
//     here), whose value is the call's input, handed to the unbatched parser as it is.
//
// The path is the route's own (one procedure: the route is mounted by exact path).
func batchOfOneInput(r *http.Request) (string, bool) {
	if r.Method != http.MethodGet || !bodyless(r) || !jsonHandlerRequest(r.Header) ||
		!queryReadAsNode(r.URL.RawQuery) || batchStreamed(r.Header) {
		return "", false
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q) != 2 || len(q["batch"]) != 1 || q["batch"][0] != "1" || len(q["input"]) != 1 {
		return "", false
	}
	var inputs map[string]json.RawMessage
	if err := json.Unmarshal([]byte(q["input"][0]), &inputs); err != nil || len(inputs) != 1 {
		// Not an object (an array, a scalar, null) or not JSON: the app's BAD_REQUEST.
		return "", false
	}
	call, ok := inputs["0"]
	if !ok {
		return "", false
	}
	return string(call), true
}

// batchStreamed reports whether tRPC answers a batch with h as a jsonl stream, or whether that is not
// decided here: getAcceptHeader reads a `trpc-accept` header as it is (any one present: not decided
// here), else an Accept header listing `application/jsonl` (split on commas, each part JS-trimmed).
// An Accept holding any byte past ASCII is not decided here either: Node reads header bytes as latin1,
// and JS's trim() removes U+00A0 (a raw 0xA0 byte), which strings.TrimSpace keeps as invalid UTF-8,
// so `application/jsonl\xA0` is a stream to the app.
func batchStreamed(h http.Header) bool {
	if len(h.Values("trpc-accept")) > 0 {
		return true
	}
	for _, v := range h.Values("Accept") {
		for i := 0; i < len(v); i++ {
			if v[i] >= 0x80 {
				return true
			}
		}
		for _, t := range strings.Split(v, ",") {
			if strings.TrimSpace(t) == "application/jsonl" {
				return true
			}
		}
	}
	return false
}

// unbatched is the unbatched request the batch r stands for: its one call's input as the only query
// pair, everything else as it came, and r itself on its context (batchOriginal) for the hand-back.
func unbatched(r *http.Request, input string) *http.Request {
	u := *r.URL
	u.RawQuery = url.Values{"input": {input}}.Encode()
	out := r.WithContext(context.WithValue(r.Context(), batchOfOneKey{}, r))
	out.URL = &u
	out.RequestURI = u.RequestURI()
	return out
}

// writeBatchOfOne writes payload (the call's superjson envelope) as the app answers a batch of one
// served call: `[{"result":{"data":<envelope>}}]` (transformTRPCResponse over the one-element
// results array), 200, with createContext's private cache policy whatever the viewer (a batch is never
// cacheable: `!req.query?.batch`), tRPC's Vary, and the next.config.mjs headers the router sets on
// every route (v1models.ConfigHeaders). Measured (2026-12-02): the app's batch body is its unbatched
// body inside `[` `]`, with `cache-control: max-age=0, private, no-cache` for a signed-out caller.
func writeBatchOfOne(w http.ResponseWriter, payload []byte) {
	writeBatch(w, [][]byte{payload})
}

// writeBatch writes payloads (each call's envelope, in call order) as the app answers a batch whose
// every call it served: `[{"result":{"data":<p0>}},{"result":{"data":<p1>}},…]` (transformTRPCResponse
// over the results array, JSON.stringify'd: no whitespace), 200, with writeBatchOfOne's headers. Each
// payload is that call's own envelope, superjson or devalue (a JSON string), as the app writes each
// call of a batch on its own (trpc_batch.go; measured in testdata/trpc_batch_two_calls.json).
func writeBatch(w http.ResponseWriter, payloads [][]byte) {
	h := w.Header()
	for _, x := range v1models.ConfigHeaders() {
		h.Set(x.Name, x.Value)
	}
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", trpc.ResultCacheControl(nil))
	h.Set("Vary", trpc.Vary)
	w.WriteHeader(http.StatusOK)
	const frame = `{"result":{"data":}}`
	n := 2
	for _, p := range payloads {
		n += len(p) + len(frame) + 1
	}
	var b bytes.Buffer
	b.Grow(n)
	b.WriteByte('[')
	for i, p := range payloads {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"result":{"data":`)
		b.Write(p)
		b.WriteString(`}}`)
	}
	b.WriteByte(']')
	_, _ = w.Write(b.Bytes())
}
