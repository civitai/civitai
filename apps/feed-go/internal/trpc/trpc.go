// Package trpc speaks the slice of the tRPC v11 HTTP protocol one non-batched query needs, as the main
// app's pages-router adapter serves it (`GET /api/trpc/<path>?input=<superjson envelope>`).
//
//	success: {"result":{"data":<superjson envelope>}}
//	error:   {"error":{"json":{"message":…,"code":-32xxx,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":…}}}}
//
// Batched requests (`?batch=1`, or a path naming several procedures) are refused: the procedure this
// service serves is never batched by the web client (NEVER_BATCH_PROCEDURES in src/utils/trpc.ts).
package trpc

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/devalue"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// ErrBatched is returned for a batched request.
var ErrBatched = errors.New("batched tRPC requests are not served here")

// ErrNoInput is returned for a request with no (or an empty) `input` parameter.
var ErrNoInput = errors.New("no tRPC input")

// ParseInput returns the decoded `json` part of a superjson-encoded `input` query parameter, with the
// one meta annotation this service models applied: an `undefined` is removed. A devalue-encoded (string)
// input is refused —
// the web client writes superjson inputs (clientTransformer in src/shared/utils/trpc-union-transformer.ts).
//
// An absent or empty `input` is refused (ErrNoInput): tRPC reads it as an undefined input
// (`if (queryInput)` in jsonContentTypeHandler), and every procedure this service serves has a
// top-level z.object input schema, which rejects undefined with a 400.
//
// opt is DecodeEnvelope's.
func ParseInput(r *http.Request, opt DecodeOptions) (map[string]any, error) {
	q := r.URL.Query()
	if q.Get("batch") != "" {
		return nil, ErrBatched
	}
	raw := q.Get("input")
	if raw == "" {
		return nil, ErrNoInput
	}
	return DecodeEnvelope([]byte(raw), opt)
}

// DecodeOptions are DecodeEnvelope's switches. The zero value is every switch off.
type DecodeOptions struct {
	// HandBackNestedUndefined is FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED (default off). On, a nested
	// superjson `undefined` annotation (`a.0`, `a.b`) over a value that is not null is refused (branch
	// `annotation`, AppRefuses false: the route hands the request back), as the app reads undefined
	// there. Off, a nested annotation is not applied: the value there is read as it is.
	HandBackNestedUndefined bool
}

// DecodeEnvelope decodes a superjson `{json, meta}` input envelope into a plain map.
//
// It accepts only what the app's input transformer (unionDeserialize in
// src/shared/utils/trpc-union-transformer.ts) reads as a superjson envelope whose value a top-level
// z.object accepts, and refuses everything else, so the request goes to the app, which answers it:
//
//   - the input must be a JSON object with an own `json` key, matched case-sensitively (`'json' in
//     object`). Any other object (`{"limit":2}`, `{"JSON":{…}}`, `{}`) is handed to devalue.parse,
//     which throws "Invalid input"; `null` makes superjson.deserialize throw; a string or a number is
//     devalue's. Extra keys next to `json` are ignored, as superjson ignores them.
//   - `json` must be an object: superjson hands `null`, an array or a scalar to the input schema
//     as it is, and a z.object rejects it.
//   - `meta` and its `values` are matched case-sensitively too (superjson reads `meta?.values`); a
//     `meta` or `values` that is null or absent carries no annotation.
//   - the only annotation applied is a top-level `undefined`. A nested one (`a.0`, `a.b`) is not
//     applied: the value there is read as it is. With opt.HandBackNestedUndefined on, a nested one over
//     a value that is not null is refused (the app reads undefined there); over the null superjson
//     writes for it, it is read as before. A `bigint` or `Date` is refused: the app
//     converts the value before its schema reads it (a BigInt or a Date, or a throw: 400), which a
//     string here cannot stand for, and the parsers mean to fall back on one (feed `cursor`, modelfeed
//     `model-cursor`). A path with a backslash is refused (superjson's parsePath throws on a stray
//     escape), as is any `referentialEqualities` (not applied here; its paths are validated too).
//
// Refusing is always parity-safe (the app answers the request itself); accepting is the only way to
// diverge, so a shape this does not model is refused rather than guessed at.
func DecodeEnvelope(raw []byte, opt DecodeOptions) (map[string]any, error) {
	var env map[string]json.RawMessage
	if err := json.Unmarshal(raw, &env); err != nil || env == nil {
		return nil, topLevelBranch(raw, fmt.Errorf("input is not a superjson envelope: %w", errNotObject(err)))
	}
	body, ok := env["json"]
	if !ok {
		// devalue.parse of an object's JSON throws 'Invalid input'.
		return nil, envErr("no-json-key", true, errors.New("input is not a superjson envelope: no \"json\" key"))
	}
	var out map[string]any
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil || out == nil {
		// Refused only when no meta can retype the root: an array-form `values` (a root annotation)
		// turns a primitive into a Date, RegExp, URL, Set or Map, which a z.object accepts.
		return nil, envErr("json-not-object", rootUnannotated(env["meta"]), fmt.Errorf("input json is not an object: %w", errNotObject(err)))
	}
	values, err := metaValues(env["meta"])
	if err != nil {
		return nil, envErr("meta", false, err)
	}
	// A `[name]` leaf at a path setDeep's validatePath refuses is refused by the app whatever the other
	// annotations hold, so it is decided before the loop below, whose map order would otherwise let
	// another annotation's refusal name the branch first.
	for path, ann := range values {
		var typ []any
		// A path with a backslash is left to the loop: parsePath reads `\.` as a literal dot, so its
		// segments are not the ones a split on "." gives.
		if string(ann) == "null" || strings.Contains(path, `\`) || json.Unmarshal(ann, &typ) != nil ||
			len(typ) == 0 || len(typ) > 2 || (len(typ) == 2 && typ[1] != nil) {
			continue
		}
		for _, seg := range strings.Split(path, ".") {
			if seg == "__proto__" || seg == "prototype" || seg == "constructor" {
				return nil, envErr("annotation-proto", true, fmt.Errorf("superjson annotation path %q names %q", path, seg))
			}
		}
	}
	for path, ann := range values {
		if string(ann) == "null" {
			continue // superjson's traverse returns on a falsy subtree
		}
		// A `[name]` leaf (superjson's traverse reads `[nodeValue, children]`). Any other shape is
		// refused rather than skipped: a string overflows the app's stack (400), while an empty array
		// (read as `undefined`), an annotation with children or a bare object is applied by the app in
		// ways not modelled here.
		var typ []any
		if json.Unmarshal(ann, &typ) != nil || len(typ) == 0 || len(typ) > 2 || (len(typ) == 2 && typ[1] != nil) {
			return nil, envErr("annotation", false, fmt.Errorf("unsupported superjson annotation %s at %q", ann, path))
		}
		if strings.Contains(path, `\`) {
			return nil, envErr("annotation-path", false, fmt.Errorf("superjson annotation path %q has an escape", path))
		}
		// A path naming __proto__ / prototype / constructor was refused before this loop.
		name, _ := typ[0].(string)
		// Only top-level keys are meaningful for this procedure's flat input.
		switch name {
		case "undefined":
			// A nested path (superjson's parsePath splits on "."): the app sets that member to undefined.
			// superjson writes the member as null, which the readers here read as the app reads its
			// undefined (a required entry refused, an optional one absent); any other value there is not
			// what the app reads. With HandBackNestedUndefined on, such an input is refused (handed to
			// the app); off, the value is read as it is. The top-level delete below leaves a nested path
			// untouched.
			if opt.HandBackNestedUndefined {
				if v, found := atPath(out, path); found && v != nil {
					return nil, envErr("annotation", false, fmt.Errorf("superjson undefined annotation at %q over a value that is not null", path))
				}
			}
			delete(out, path)
		default:
			return nil, envErr("annotation-type", false, fmt.Errorf("unsupported superjson annotation %q at %q", name, path))
		}
	}
	return out, nil
}

// atPath is the value at a nested superjson path (two or more "."-separated segments: an object key, or
// a list index) in out, and whether every segment resolved. A top-level path is not looked up (false):
// DecodeEnvelope deletes that key itself.
func atPath(out map[string]any, path string) (any, bool) {
	segs := strings.Split(path, ".")
	if len(segs) < 2 {
		return nil, false
	}
	var cur any = out
	for _, seg := range segs {
		switch c := cur.(type) {
		case map[string]any:
			v, ok := c[seg]
			if !ok {
				return nil, false
			}
			cur = v
		case []any:
			i, err := strconv.Atoi(seg)
			if err != nil || i < 0 || i >= len(c) {
				return nil, false
			}
			cur = c[i]
		default:
			return nil, false
		}
	}
	return cur, true
}

// metaValues is a superjson meta's `values` (read case-sensitively, as `meta?.values` is), nil when
// `meta` or `values` is absent or null. A `meta` that is not an object, a `values` that is not one, or
// a non-null `referentialEqualities` is refused (not modelled here).
func metaValues(meta json.RawMessage) (map[string]json.RawMessage, error) {
	if len(meta) == 0 || string(meta) == "null" {
		return nil, nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(meta, &m); err != nil {
		return nil, fmt.Errorf("superjson meta is not an object: %w", err)
	}
	if re, ok := m["referentialEqualities"]; ok && string(re) != "null" {
		return nil, errors.New("superjson referentialEqualities are not applied here")
	}
	raw, ok := m["values"]
	if !ok || string(raw) == "null" {
		return nil, nil
	}
	var values map[string]json.RawMessage
	if err := json.Unmarshal(raw, &values); err != nil {
		return nil, fmt.Errorf("superjson meta values is not an object: %w", err)
	}
	return values, nil
}

// errNotObject is err, or a "null" error for a JSON null that decoded without one.
func errNotObject(err error) error {
	if err != nil {
		return err
	}
	return errors.New("null")
}

// Error is a tRPC error response.
type Error struct {
	Code       string // TRPC_ERROR_CODE_KEY, e.g. BAD_REQUEST
	HTTPStatus int
	Message    string
	// RateLimit is the refusal's retry metadata (the app's `cause.rateLimit`, rateLimitMetaFor), which
	// its errorFormatter lifts into `data.rateLimit`; nil for an error carrying none.
	RateLimit *RateLimitMeta
}

// RateLimitMeta is rateLimitMetaFor's RateLimitMeta (src/server/utils/rate-limit-error.ts):
// `retryAfterSeconds`, and `retryAt`, Date.toISOString of now plus that many seconds.
type RateLimitMeta struct {
	RetryAfterSeconds int64
	RetryAt           string
}

// RateLimitMetaFor is rateLimitMetaFor(secs) at now: retryAt in UTC with milliseconds.
func RateLimitMetaFor(secs int64, now time.Time) *RateLimitMeta {
	return &RateLimitMeta{RetryAfterSeconds: secs,
		RetryAt: now.Add(time.Duration(secs) * time.Second).UTC().Format("2006-01-02T15:04:05.000Z")}
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// jsonRPCCode maps the tRPC error key to its JSON-RPC number (TRPC_ERROR_CODES_BY_KEY).
var jsonRPCCode = map[string]int{
	"PARSE_ERROR":           -32700,
	"BAD_REQUEST":           -32600,
	"INTERNAL_SERVER_ERROR": -32603,
	"UNAUTHORIZED":          -32001,
	"FORBIDDEN":             -32003,
	"NOT_FOUND":             -32004,
	"METHOD_NOT_SUPPORTED":  -32005,
	"TOO_MANY_REQUESTS":     -32029,
	"SERVICE_UNAVAILABLE":   -32603,
}

// errorShape is getErrorShape's default shape (@trpc/server) for e on path, in a production build:
// `{message, code, data: {code, httpStatus, path}}`, no `data.stack` (isDev is off).
//
// With e.RateLimit, errorFormatter's `{ ...formatted, data: { ...formatted.data, rateLimit } }`: the
// meta last in `data`.
func errorShape(path string, e *Error) superjson.Object {
	data := superjson.Object{
		{Key: "code", Val: e.Code},
		{Key: "httpStatus", Val: e.HTTPStatus},
		{Key: "path", Val: path},
	}
	if e.RateLimit != nil {
		data = append(data, superjson.Field{Key: "rateLimit", Val: superjson.Object{
			{Key: "retryAfterSeconds", Val: e.RateLimit.RetryAfterSeconds},
			{Key: "retryAt", Val: e.RateLimit.RetryAt},
		}})
	}
	return superjson.Object{
		{Key: "message", Val: e.Message},
		{Key: "code", Val: jsonRPCCode[e.Code]},
		{Key: "data", Val: data},
	}
}

// GenericServerErrorMessage is GENERIC_SERVER_ERROR_MESSAGE (src/server/utils/rest-error-envelope.ts).
const GenericServerErrorMessage = "An unexpected error occurred"

// newErrorRef is getClientSafeError's errorRef: `randomBytes(6).toString('hex')`.
func newErrorRef() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// clientSafe is formatShape's rewrite of a 5xx other than 503 (src/server/trpc/error-formatter.ts):
// `{ ...shape, message: "<generic> (ref: <ref>)", data: { ...shape.data, errorRef: <ref> } }`.
func clientSafe(shape superjson.Object, ref string) superjson.Object {
	out := make(superjson.Object, 0, len(shape))
	for _, f := range shape {
		switch f.Key {
		case "message":
			f.Val = GenericServerErrorMessage + " (ref: " + ref + ")"
		case "data":
			if d, ok := f.Val.(superjson.Object); ok {
				f.Val = append(append(superjson.Object(nil), d...), superjson.Field{Key: "errorRef", Val: ref})
			}
		}
		out = append(out, f)
	}
	return out
}

// WriteAppError writes e as the main app's tRPC route answers one unbatched query whose procedure
// threw it, in a production build:
//
//   - the status is e.HTTPStatus (getHTTPStatusCode of the one call);
//   - the body is `{"error":<shape>}`, the shape errorShape's, through the app's errorFormatter
//     (src/server/trpc/error-formatter.ts): a 4xx or a 503 unchanged (getClientSafeError keeps a 503's
//     message), every other 5xx client-safe (clientSafe: the generic message and a fresh errorRef, e's
//     own message never sent); for an error carrying no cause flag and no rate-limit meta;
//   - the shape is serialized by the response transformer (responseWriteSerialize): devalue when
//     asDevalue (DevalueWrite: an error is never edge-cacheable, so never pinned to superjson), as a
//     JSON string, superjson's `{"json":…}` otherwise, and superjson when devalue refuses the value
//     (writeSerializeWithFallback);
//   - Content-Type application/json and Vary (resolveResponse), and Cache-Control the API policy's
//     private default (applyApiRequestPolicy: responseMeta sets no Cache-Control on an error, and on a
//     devalue answer sets that same value).
//
// The route's per-caller and per-pod headers are not written, as on WriteResult (DESIGN.md §7).
//
// It returns the errorRef it wrote ("" for none), which the app's onError logs beside the error.
func WriteAppError(w http.ResponseWriter, path string, e *Error, asDevalue bool) (errorRef string) {
	shape := errorShape(path, e)
	if e.HTTPStatus >= 500 && e.HTTPStatus != http.StatusServiceUnavailable {
		errorRef = newErrorRef()
		shape = clientSafe(shape, errorRef)
	}
	var (
		enc []byte
		err error
	)
	if asDevalue {
		enc, err = devalue.Payload(shape)
	}
	if !asDevalue || err != nil {
		enc, err = superjson.Serialize(shape)
	}
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return ""
	}
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", apipolicy.PrivateCacheControl())
	h.Set("Vary", Vary)
	w.WriteHeader(e.HTTPStatus)
	_, _ = w.Write([]byte(`{"error":`))
	_, _ = w.Write(enc)
	_, _ = w.Write([]byte(`}`))
	return errorRef
}

// WriteBatchAppError writes e as the app's tRPC route answers a batch of one call whose procedure threw
// it (tRPC v11's JSON batch, resolveResponse): the body is the one call's error element in an array,
// `[{"error":<shape>}]`, the shape errorShape's in superjson (the batch-of-one path is never devalue);
// the status is the call's own (getHTTPStatusCode of a batch whose every call has one status); and the
// headers are WriteAppError's. Only an error the app sends to the client unchanged (a 4xx) is written.
func WriteBatchAppError(w http.ResponseWriter, path string, e *Error) {
	WriteBatchAppErrors(w, []string{path}, e)
}

// WriteBatchAppErrors is WriteBatchAppError for a batch of len(paths) calls each refused with e: one
// error element per call, in order, each naming its own path (tRPC's batch answers a call's error in
// that call's slot; every call failing with one code is that code's status).
func WriteBatchAppErrors(w http.ResponseWriter, paths []string, e *Error) {
	encs := make([][]byte, len(paths))
	for i, path := range paths {
		enc, err := superjson.Serialize(errorShape(path, e))
		if err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		encs[i] = enc
	}
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", apipolicy.PrivateCacheControl())
	h.Set("Vary", Vary)
	w.WriteHeader(e.HTTPStatus)
	_, _ = w.Write([]byte(`[`))
	for i, enc := range encs {
		if i > 0 {
			_, _ = w.Write([]byte(`,`))
		}
		_, _ = w.Write([]byte(`{"error":`))
		_, _ = w.Write(enc)
		_, _ = w.Write([]byte(`}`))
	}
	_, _ = w.Write([]byte(`]`))
}

// WriteError writes a tRPC error envelope (superjson-wrapped, as the app's error formatter output is).
func WriteError(w http.ResponseWriter, path string, e *Error) {
	body := errorShape(path, e)
	// A plain (owned) Serialize: an error body is tiny and rare, so it does not hold a pooled buffer.
	enc, err := superjson.Serialize(body)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Vary", Vary)
	w.WriteHeader(e.HTTPStatus)
	_, _ = w.Write([]byte(`{"error":`))
	_, _ = w.Write(enc)
	_, _ = w.Write([]byte(`}`))
}

// CacheTTL is the edge-cache policy createContext gives a request: cacheable (60/60/30) only when signed out.
type CacheTTL struct {
	Browser, Edge, StaleWhileRevalidate int
}

// SignedOutTTL is createContext's cacheable policy.
var SignedOutTTL = CacheTTL{Browser: 60, Edge: 60, StaleWhileRevalidate: 30}

// ResultCacheControl is the Cache-Control WriteResult sends: edge-cache-headers.ts's
// `public, max-age=<browser>, s-maxage=<edge>, stale-while-revalidate=<swr>` for a cacheable answer,
// else the app's private default (PRIVATE_CACHE_CONTROL).
func ResultCacheControl(ttl *CacheTTL) string {
	if EdgeCached(ttl) {
		return "public, max-age=" + strconv.Itoa(ttl.Browser) + ", s-maxage=" + strconv.Itoa(ttl.Edge) +
			", stale-while-revalidate=" + strconv.Itoa(ttl.StaleWhileRevalidate)
	}
	return apipolicy.PrivateCacheControl() // PRIVATE_CACHE_CONTROL
}

// Vary is the Vary every tRPC answer carries: tRPC v11's resolveResponse starts each response's headers
// from `vary: trpc-accept, accept`, on a result and on an error alike. WriteResult and WriteError both
// send it.
const Vary = "trpc-accept, accept"

// ResultHeaders are the headers of shadow.ComparedHeaders WriteResult sends (Cache-Control and Vary: it
// sets no Cache-Tag, Set-Cookie or x-update-required), for the shadow comparison.
func ResultHeaders(ttl *CacheTTL) map[string]string {
	return map[string]string{"cache-control": ResultCacheControl(ttl), "vary": Vary}
}

// WriteResult writes a success envelope around an already-serialized superjson payload. It does not
// keep payload once it returns (an http.ResponseWriter's Write copies or sends it before returning), so
// the caller may release a pooled payload (superjson.Buffer) right after.
func WriteResult(w http.ResponseWriter, payload []byte, ttl *CacheTTL) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", ResultCacheControl(ttl))
	h.Set("Vary", Vary)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"result":{"data":`))
	_, _ = w.Write(payload)
	_, _ = w.Write([]byte(`}}`))
}
