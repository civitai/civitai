package trpc

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

func TestParseInputSuperjson(t *testing.T) {
	// What the web client sends for a model gallery page with an undefined cursor.
	in := `{"json":{"modelId":7,"modelVersionId":9,"limit":50,"sort":"Newest","browsingLevel":31,"cursor":null},` +
		`"meta":{"values":{"cursor":["undefined"]},"v":1}}`
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getImagesAsPostsInfinite?input="+url.QueryEscape(in), nil)
	got, err := ParseInput(r, DecodeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["cursor"]; ok {
		t.Fatalf("an undefined-annotated key must be removed, got %v", got["cursor"])
	}
	if n, _ := got["modelId"].(json.Number).Int64(); n != 7 {
		t.Fatalf("modelId = %v", got["modelId"])
	}
	if got["sort"] != "Newest" {
		t.Fatalf("sort = %v", got["sort"])
	}
}

func TestParseInputRefusesBatchAndBadEnvelope(t *testing.T) {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/a,b?batch=1&input=%7B%7D", nil)
	if _, err := ParseInput(r, DecodeOptions{}); !errors.Is(err, ErrBatched) {
		t.Fatalf("batched: err = %v, want ErrBatched", err)
	}
	if _, err := DecodeEnvelope([]byte(`"devalue-string"`), DecodeOptions{}); err == nil {
		t.Fatal("a non-object envelope must be refused")
	}
	if _, err := DecodeEnvelope([]byte(`{"json":{"a":1},"meta":{"values":{"a":["Map"]}}}`), DecodeOptions{}); err == nil {
		t.Fatal("an unsupported annotation must be refused")
	}
}

// DecodeEnvelope's accept/refuse boundary is the app's: unionDeserialize reads an object as a superjson
// envelope only when it has an own, case-sensitive `json` key, and every procedure served here has a
// top-level z.object input. The app's answer to each envelope (sent to image.getInfinite as a batched
// GET, which this service never serves) was read off the app itself: the refused ones answer 400 (500
// for `{"json":5}` and `{"json":"x"}`), except the four marked as not modelled, which answer 200; the
// accepted ones answer 200 with the limit below.
func TestDecodeEnvelopeMatchesTheAppsBoundary(t *testing.T) {
	two := json.Number("2")
	for _, c := range []struct {
		name string
		raw  string
		want map[string]any // nil: refused
	}{
		// Refused: the app answers 400.
		{"no json key (devalue: Invalid input)", `{"limit":2}`, nil},
		{"json key in another case", `{"JSON":{}}`, nil},
		{"json key in another case, with a value", `{"JSON":{"limit":2}}`, nil},
		{"empty object", `{}`, nil},
		{"null (superjson cannot destructure it)", `null`, nil},
		{"json null (z.object: received null)", `{"json":null}`, nil},
		{"json null with meta", `{"json":null,"meta":{"v":1}}`, nil},
		{"json array", `{"json":[1]}`, nil},
		{"json number", `{"json":5}`, nil},
		{"json string", `{"json":"x"}`, nil},
		{"a string (devalue)", `"devalue"`, nil},
		{"a number", `5`, nil},
		{"an array", `[{"json":{}}]`, nil},
		{"true", `true`, nil},
		{"not JSON", `nope`, nil},
		{"empty", ``, nil},
		{"annotation as a string (the app overflows its stack)", `{"json":{"limit":2},"meta":{"values":{"limit":"undefined"}}}`, nil},
		{"__proto__ path (validatePath)", `{"json":{"limit":2},"meta":{"values":{"__proto__":["undefined"]}}}`, nil},
		{"constructor segment (validatePath)", `{"json":{"limit":2},"meta":{"values":{"a.constructor":["undefined"]}}}`, nil},
		{"prototype segment (validatePath)", `{"json":{"limit":2},"meta":{"values":{"prototype":["Date"]}}}`, nil},
		{"a bigint cursor (the app: Malformed cursor)", `{"json":{"limit":2,"cursor":"12"},"meta":{"values":{"cursor":["bigint"]},"v":1}}`, nil},
		{"a bigint on an absent key (Cannot convert undefined to a BigInt)", `{"json":{"limit":2},"meta":{"values":{"foo":["bigint"]},"v":1}}`, nil},
		{"a Date cursor (the app: Malformed cursor)", `{"json":{"limit":2,"cursor":"2024-01-01T00:00:00.000Z"},"meta":{"values":{"cursor":["Date"]},"v":1}}`, nil},
		{"a stray escape in a path (invalid path)", `{"json":{"limit":2},"meta":{"values":{"a\\x":["undefined"]},"v":1}}`, nil},
		{"referentialEqualities naming __proto__", `{"json":{"limit":2},"meta":{"referentialEqualities":{"__proto__":["a"]},"v":1}}`, nil},
		{"values a string (the app overflows its stack)", `{"json":{"limit":2},"meta":{"values":"x"}}`, nil},
		{"values an array (a root annotation)", `{"json":{"limit":2},"meta":{"values":[]}}`, nil},
		// Refused here though the app answers 200: shapes not modelled, handed to the app (parity-safe).
		{"annotation with three elements", `{"json":{"limit":2},"meta":{"values":{"limit":["undefined",null,1]}}}`, nil},
		{"meta a number", `{"json":{"limit":2},"meta":5}`, nil},
		{"annotation an empty array", `{"json":{"limit":2},"meta":{"values":{"limit":[]}}}`, nil},
		{"annotation with children", `{"json":{"limit":2},"meta":{"values":{"limit":["undefined",{"x":["Date"]}]}}}`, nil},
		// A nested undefined over a value that is not null depends on HandBackNestedUndefined:
		// TestDecodeEnvelopeNestedUndefinedSwitch.

		// Accepted.
		{"json with meta", `{"json":{"limit":2,"cursor":null},"meta":{"values":{"cursor":["undefined"]},"v":1}}`, map[string]any{"limit": two}},
		{"json empty object", `{"json":{}}`, map[string]any{}},
		{"an extra key next to json", `{"json":{"limit":2},"extra":1}`, map[string]any{"limit": two}},
		{"JSON next to json: only json is read", `{"json":{"limit":2},"JSON":{"limit":3}}`, map[string]any{"limit": two}},
		{"a repeated json key: the last wins", `{"json":{"limit":3},"json":{"limit":2}}`, map[string]any{"limit": two}},
		{"meta null", `{"json":{"limit":2},"meta":null}`, map[string]any{"limit": two}},
		{"meta without values", `{"json":{"limit":2},"meta":{"v":1}}`, map[string]any{"limit": two}},
		{"values null", `{"json":{"limit":2},"meta":{"values":null}}`, map[string]any{"limit": two}},
		{"an annotation null", `{"json":{"limit":2},"meta":{"values":{"cursor":null}}}`, map[string]any{"limit": two}},
		{"Meta in another case is not read", `{"json":{"limit":2},"Meta":{"values":{"limit":["undefined"]}}}`, map[string]any{"limit": two}},
		{"Values in another case is not read", `{"json":{"limit":2},"meta":{"Values":{"limit":["undefined"]}}}`, map[string]any{"limit": two}},
		{"an undefined annotation removes its key", `{"json":{"limit":2},"meta":{"values":{"limit":["undefined"]}}}`, map[string]any{}},
		// A nested undefined over the null superjson writes for it: read as before (the null kept).
		{"a nested undefined over its null", `{"json":{"tags":[1,null]},"meta":{"values":{"tags.1":["undefined"]}}}`, map[string]any{"tags": []any{json.Number("1"), nil}}},
		{"a nested undefined over a null member", `{"json":{"a":{"b":null}},"meta":{"values":{"a.b":["undefined"]}}}`, map[string]any{"a": map[string]any{"b": nil}}},
		{"a nested undefined whose path does not resolve", `{"json":{"limit":2},"meta":{"values":{"a.b":["undefined"]}}}`, map[string]any{"limit": two}},
		{"a nested undefined past a list's end", `{"json":{"tags":[1]},"meta":{"values":{"tags.3":["undefined"]}}}`, map[string]any{"tags": []any{json.Number("1")}}},
		{"a nested undefined through a scalar", `{"json":{"limit":2},"meta":{"values":{"limit.x":["undefined"]}}}`, map[string]any{"limit": two}},
		{"a top-level key holding a dot", `{"json":{"a.b":2},"meta":{"values":{"a.b":["undefined"]}}}`, map[string]any{}},
	} {
		// The same answer with FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED off and on: none of these has a
		// nested undefined over a value that is not null.
		for _, opt := range []DecodeOptions{{}, {HandBackNestedUndefined: true}} {
			got, err := DecodeEnvelope([]byte(c.raw), opt)
			if c.want == nil {
				if err == nil {
					t.Errorf("%s: DecodeEnvelope(%s, %+v) = %v, want refused", c.name, c.raw, opt, got)
				}
				continue
			}
			if err != nil || !reflect.DeepEqual(got, c.want) {
				t.Errorf("%s: DecodeEnvelope(%s, %+v) = %#v, %v; want %#v", c.name, c.raw, opt, got, err, c.want)
			}
		}
	}
}

// FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED (DecodeOptions.HandBackNestedUndefined). A nested superjson
// `undefined` annotation over a value that is not null: the app reads undefined there ([1, undefined],
// a 400 for a required entry). Off (the default), the annotation is not applied and the value is read
// as it is, as DecodeEnvelope read it before #11553 added the refusal. On, the input is refused: branch
// `annotation`, not one the app certainly refuses (the route hands it back as `input-envelope`).
func TestDecodeEnvelopeNestedUndefinedSwitch(t *testing.T) {
	for _, c := range []struct {
		name, raw string
		off       map[string]any // the decoded input with the switch off
		onErr     string         // the refusal's text with it on
	}{
		{"over a number", `{"json":{"tags":[1,2]},"meta":{"values":{"tags.1":["undefined"]}}}`,
			map[string]any{"tags": []any{json.Number("1"), json.Number("2")}},
			`superjson undefined annotation at "tags.1" over a value that is not null`},
		{"over an object member", `{"json":{"a":{"b":5},"limit":3},"meta":{"values":{"a.b":["undefined"]}}}`,
			map[string]any{"a": map[string]any{"b": json.Number("5")}, "limit": json.Number("3")},
			`superjson undefined annotation at "a.b" over a value that is not null`},
		{"over a list", `{"json":{"a":{"b":[]}},"meta":{"values":{"a.b":["undefined"]}}}`,
			map[string]any{"a": map[string]any{"b": []any{}}},
			`superjson undefined annotation at "a.b" over a value that is not null`},
		{"over a string, beside a top-level undefined", `{"json":{"a":["x","y"],"cursor":null},"meta":{"values":{"a.0":["undefined"],"cursor":["undefined"]}}}`,
			map[string]any{"a": []any{"x", "y"}},
			`superjson undefined annotation at "a.0" over a value that is not null`},
	} {
		got, err := DecodeEnvelope([]byte(c.raw), DecodeOptions{})
		if err != nil || !reflect.DeepEqual(got, c.off) {
			t.Errorf("%s, off: DecodeEnvelope(%s) = %#v, %v; want %#v, nil", c.name, c.raw, got, err, c.off)
		}
		got, err = DecodeEnvelope([]byte(c.raw), DecodeOptions{HandBackNestedUndefined: true})
		if err == nil {
			t.Errorf("%s, on: DecodeEnvelope(%s) = %#v, want refused", c.name, c.raw, got)
			continue
		}
		if branch, refuses := EnvelopeBranch(err); got != nil || branch != "annotation" || refuses || err.Error() != c.onErr {
			t.Errorf("%s, on: %#v, branch %q refuses %v, %q; want nil, annotation false, %q", c.name, got, branch, refuses, err.Error(), c.onErr)
		}
	}
	// ParseInput carries the option to DecodeEnvelope.
	const raw = `{"json":{"tags":[1,2]},"meta":{"values":{"tags.1":["undefined"]}}}`
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getInfinite?input="+url.QueryEscape(raw), nil)
	if got, err := ParseInput(r, DecodeOptions{}); err != nil || !reflect.DeepEqual(got, map[string]any{"tags": []any{json.Number("1"), json.Number("2")}}) {
		t.Errorf("ParseInput off: %#v, %v; want tags [1 2]", got, err)
	}
	if _, err := ParseInput(r, DecodeOptions{HandBackNestedUndefined: true}); err == nil {
		t.Error("ParseInput on: decoded, want refused")
	} else if branch, _ := EnvelopeBranch(err); branch != "annotation" {
		t.Errorf("ParseInput on: branch %q, want annotation", branch)
	}
}

// An absent or empty `input` is an undefined input to the app, which a z.object rejects (400): refused.
func TestParseInputRefusesAnAbsentInput(t *testing.T) {
	for _, target := range []string{
		"/api/trpc/image.getInfinite",
		"/api/trpc/image.getInfinite?input=",
		"/api/trpc/image.getInfinite?other=1",
	} {
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target, nil)
		if got, err := ParseInput(r, DecodeOptions{}); !errors.Is(err, ErrNoInput) {
			t.Errorf("%s: ParseInput = %v, %v; want ErrNoInput", target, got, err)
		}
	}
	// Positive control: the same request with an envelope is read.
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getInfinite?input="+url.QueryEscape(`{"json":{}}`), nil)
	if got, err := ParseInput(r, DecodeOptions{}); err != nil || got == nil || len(got) != 0 {
		t.Fatalf("envelope: ParseInput = %v, %v; want an empty map", got, err)
	}
}

func TestWriteResultEnvelopeAndCacheHeaders(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteResult(rec, []byte(`{"json":{"items":[]}}`), &SignedOutTTL)
	if got := rec.Body.String(); got != `{"result":{"data":{"json":{"items":[]}}}}` {
		t.Fatalf("body = %s", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "public, max-age=60, s-maxage=60, stale-while-revalidate=30" {
		t.Fatalf("signed-out Cache-Control = %q", got)
	}
	rec = httptest.NewRecorder()
	WriteResult(rec, []byte(`{"json":null}`), nil)
	if got := rec.Header().Get("Cache-Control"); got != "max-age=0, private, no-cache" {
		t.Fatalf("signed-in Cache-Control = %q", got)
	}
}

func TestWriteErrorShape(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, "image.getImagesAsPostsInfinite", &Error{Code: "BAD_REQUEST", HTTPStatus: 400, Message: "bad"})
	if rec.Code != 400 {
		t.Fatalf("status = %d", rec.Code)
	}
	want := `{"error":{"json":{"message":"bad","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":"image.getImagesAsPostsInfinite"}}}}`
	if got := rec.Body.String(); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// A pooled payload released right after WriteResult (what the server does) is never read again: each
// response, read back after every owner has released and the pool has been reused, is its own. One
// run writes to recorders, the other through a real net/http server (whose ResponseWriter is what must
// not keep the slice). Both run under -race in CI.
func TestWriteResultThenReleaseConcurrent(t *testing.T) {
	payload := func(n int) superjson.Object {
		return superjson.Object{{Key: "n", Val: n}, {Key: "pad", Val: strings.Repeat("p", (n*53)%4096)}}
	}
	want := func(n int) string {
		return `{"result":{"data":{"json":{"n":` + strconv.Itoa(n) + `,"pad":"` + strings.Repeat("p", (n*53)%4096) + `"}}}}`
	}
	write := func(w http.ResponseWriter, n int) {
		buf, err := superjson.SerializeBuffer(payload(n))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		WriteResult(w, buf.Bytes(), nil)
		buf.Release()
	}

	const owners = 200
	recs := make([]*httptest.ResponseRecorder, owners)
	var wg sync.WaitGroup
	for n := range owners {
		recs[n] = httptest.NewRecorder()
		wg.Add(1)
		go func() {
			defer wg.Done()
			write(recs[n], n)
		}()
	}
	wg.Wait()
	for n, rec := range recs {
		if got := rec.Body.String(); got != want(n) {
			t.Fatalf("recorder %d after release: %.80s…", n, got)
		}
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := strconv.Atoi(r.URL.Query().Get("n"))
		write(w, n)
	}))
	defer srv.Close()
	bodies := make([]string, owners)
	errs := make([]error, owners)
	for n := range owners {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL+"/?n="+strconv.Itoa(n), nil)
			if err != nil {
				errs[n] = err
				return
			}
			resp, err := srv.Client().Do(req)
			if err != nil {
				errs[n] = err
				return
			}
			defer func() { _ = resp.Body.Close() }()
			b, err := io.ReadAll(resp.Body)
			bodies[n], errs[n] = string(b), err
		}()
	}
	wg.Wait()
	for n := range owners {
		if errs[n] != nil {
			t.Fatalf("request %d: %v", n, errs[n])
		}
		if bodies[n] != want(n) {
			t.Fatalf("response %d: %.80s…", n, bodies[n])
		}
	}
}

// ResultHeaders is what WriteResult sends, for each cache policy (the shadow comparison's Go side).
func TestResultHeadersMatchWriteResult(t *testing.T) {
	for _, c := range []struct {
		ttl  *CacheTTL
		want string
	}{
		{nil, "max-age=0, private, no-cache"},
		{&CacheTTL{Browser: 60}, "max-age=0, private, no-cache"},
		{&SignedOutTTL, "public, max-age=60, s-maxage=60, stale-while-revalidate=30"},
	} {
		w := httptest.NewRecorder()
		WriteResult(w, []byte(`{}`), c.ttl)
		got := ResultHeaders(c.ttl)
		if got["cache-control"] != c.want || w.Header().Get("Cache-Control") != c.want || len(got) != 2 {
			t.Errorf("ttl %+v: ResultHeaders %v, WriteResult %q, want %q", c.ttl, got, w.Header().Get("Cache-Control"), c.want)
		}
		if got["vary"] != "trpc-accept, accept" || w.Header().Get("Vary") != "trpc-accept, accept" {
			t.Errorf("ttl %+v: ResultHeaders vary %q, WriteResult Vary %q, want %q", c.ttl, got["vary"], w.Header().Get("Vary"), "trpc-accept, accept")
		}
	}
}

// tRPC v11's resolveResponse starts every response's headers from `vary: trpc-accept, accept`, on a
// result and on an error alike, so every answer written here carries the same value, whatever its
// status or cache policy.
func TestResponsesCarryTRPCVary(t *testing.T) {
	const want = "trpc-accept, accept"
	for _, ttl := range []*CacheTTL{nil, &SignedOutTTL} {
		w := httptest.NewRecorder()
		WriteResult(w, []byte(`{}`), ttl)
		if got := w.Header().Values("Vary"); len(got) != 1 || got[0] != want {
			t.Errorf("WriteResult ttl %+v: Vary = %q, want [%q]", ttl, got, want)
		}
	}
	for _, status := range []int{400, 503} {
		w := httptest.NewRecorder()
		WriteError(w, "image.getImagesAsPostsInfinite", &Error{Code: "INTERNAL_SERVER_ERROR", HTTPStatus: status, Message: "x"})
		if got := w.Header().Values("Vary"); len(got) != 1 || got[0] != want {
			t.Errorf("WriteError %d: Vary = %q, want [%q]", status, got, want)
		}
	}
}
