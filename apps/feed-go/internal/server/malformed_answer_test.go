package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_TRPC_ANSWER_MALFORMED (Server.TRPCAnswerMalformed). Each answer is the tRPC error envelope
// at the app's status and code with this service's message (an envelope whose `json` is a primitive
// differs in status, 400 where the app answers 500, by decision; DESIGN.md §6.3.1), written with the headers every fixed tRPC answer carries,
// counted fixed_answer, and never proxied. Off, or for a request the app does not certainly refuse,
// each is its fallback, proxied as before.

// malformedRoute is one public tRPC route as these tests drive it.
type malformedRoute struct {
	endpoint, procedure string
	serve               func(s *Server, w http.ResponseWriter, r *http.Request)
}

var malformedRoutes = []malformedRoute{
	{EndpointAsPosts, Procedure, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeHTTP(w, r) }},
	{EndpointInfinite, ProcedureInfinite, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeInfiniteHTTP(w, r) }},
	{EndpointModelGetAll, ProcedureModelGetAll, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeModelGetAllHTTP(w, r) }},
}

func malformedServer(reg *prometheus.Registry, on bool, up http.Handler) *Server {
	return &Server{
		Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
		ServeInfinite: true, ServeModelGetAll: true, TRPCAnswerMalformed: on, TRPCAnswerOrigin: true,
		InfiniteServeInputEnvelope: true,
		Infinite:                   &feed.InfiniteDeps{}, Models: &modelfeed.Deps{},
	}
}

// trpcErrorBody is the envelope trpc.WriteAppError writes for one unbatched superjson query.
func trpcErrorBody(message string, rpcCode int, code string, status int, path string) string {
	return `{"error":{"json":{"message":"` + message + `","code":` + strconv.Itoa(rpcCode) + `,"data":{"code":"` + code +
		`","httpStatus":` + strconv.Itoa(status) + `,"path":"` + path + `"}}}}`
}

var fixedTRPCHeaders = map[string]string{
	"content-type":    "application/json",
	"vary":            "trpc-accept, accept",
	"cache-control":   privateCC,
	"x-frame-options": "DENY",
}

func routeCount(t *testing.T, reg *prometheus.Registry, metric, endpoint, key, value string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, metric, map[string]string{"feed_endpoint": endpoint, "mode": "serve", key: value})
	return v
}

// checkHandedBack asserts the request was proxied as the `reason` fallback and nothing was answered here.
func checkHandedBack(t *testing.T, name string, reg *prometheus.Registry, rt malformedRoute, w *httptest.ResponseRecorder, up *proxyRecorder, reason string) {
	t.Helper()
	if w.Code != http.StatusTeapot || up.calls != 1 || routeCount(t, reg, "feed_go_fallback_total", rt.endpoint, "reason", reason) != 1 ||
		routeCount(t, reg, "feed_go_requests_total", rt.endpoint, "outcome", OutcomeFixedAnswer) != 0 {
		t.Errorf("%s %s: code=%d proxied=%d %s=%v, want 418, 1 and one %s fallback", rt.endpoint, name, w.Code, up.calls, reason,
			routeCount(t, reg, "feed_go_fallback_total", rt.endpoint, "reason", reason), reason)
	}
}

func checkFixed(t *testing.T, name string, reg *prometheus.Registry, rt malformedRoute, w *httptest.ResponseRecorder, up *proxyRecorder, status int, body string) {
	t.Helper()
	checkAnswer(t, rt.endpoint+" "+name, w, status, fixedTRPCHeaders, body)
	if up.calls != 0 || routeCount(t, reg, "feed_go_requests_total", rt.endpoint, "outcome", OutcomeFixedAnswer) != 1 {
		t.Errorf("%s %s: proxied=%d fixed=%v, want 0, 1", rt.endpoint, name, up.calls,
			routeCount(t, reg, "feed_go_requests_total", rt.endpoint, "outcome", OutcomeFixedAnswer))
	}
}

const envelopeMessage = "Invalid input: the request input is not a readable tRPC input"

// An input the app's transformer or schema certainly refuses is answered 400 on every tRPC route,
// a credential beside it or not; an input the app may read (a string or an array may be devalue, a
// meta shape it applies), one Go's query parser reads otherwise, a batch, or the switch off is handed
// back. Red before the change: every one of these was handed back.
func TestMalformedEnvelopeAnswered(t *testing.T) {
	site := map[string]string{"Origin": "https://site.example"}
	withCookie := map[string]string{"Origin": "https://site.example", "Cookie": auth.SessionCookieBase + "=x"}
	q := func(input string) string { return "?input=" + url.QueryEscape(input) }
	for _, rt := range malformedRoutes {
		base := "/api/trpc/" + rt.procedure
		want := trpcErrorBody(envelopeMessage, -32600, "BAD_REQUEST", 400, rt.procedure)
		for _, c := range []struct {
			name    string
			target  string
			headers map[string]string
			on      bool
			answer  bool
		}{
			{"not JSON", base + q("x"), site, true, true},
			{"null", base + q("null"), site, true, true},
			{"a number", base + q("5"), site, true, true},
			{"an object without json", base + q(`{"limit":2}`), site, true, true},
			{"json not an object", base + q(`{"json":5}`), site, true, true},
			{"a proto annotation path", base + q(`{"json":{"a":1},"meta":{"values":{"a.__proto__":["undefined"]}}}`), site, true, true},
			{"not JSON, with a session cookie", base + q("x"), withCookie, true, true},
			{"a string (maybe devalue)", base + q(`"[{\"limit\":1},1]"`), site, true, false},
			{"an array (maybe devalue)", base + q(`[{"limit":1},1]`), site, true, false},
			{"a meta that is not an object", base + q(`{"json":{},"meta":"x"}`), site, true, false},
			{"json a number with a root annotation (maybe a Date)", base + q(`{"json":5,"meta":{"values":["Date"]}}`), site, true, false},
			{"a Date annotation", base + q(`{"json":{"a":1},"meta":{"values":{"a":["Date"]}}}`), site, true, false},
			{"a raw semicolon", base + "?input=x;y", site, true, false},
			{"a form-data GET", base + q("x"), map[string]string{"Origin": "https://site.example", "Content-Type": "multipart/form-data; boundary=x"}, true, false},
			{"switch off", base + q("x"), site, false, false},
		} {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s := malformedServer(reg, c.on, up)
			w := httptest.NewRecorder()
			rt.serve(s, w, methodRequest(http.MethodGet, c.target, nil, c.headers))
			if c.answer {
				checkFixed(t, c.name, reg, rt, w, up, 400, want)
			} else {
				checkHandedBack(t, c.name, reg, rt, w, up, "input-envelope")
			}
		}
	}
}

// The envelope fallback names its branch in the safe detail, answered or not.
func TestEnvelopeFallbackDetail(t *testing.T) {
	for input, want := range map[string]string{"x": "not-json", `"s"`: "string", `{"a":1}`: "no-json-key"} {
		r := methodRequest(http.MethodGet, "/api/trpc/"+ProcedureModelGetAll+"?input="+url.QueryEscape(input), nil, nil)
		_, _, err := (&Server{Models: &modelfeed.Deps{}}).prepareModelGetAllViewer(context.Background(), r)
		if fallback.Reason(err) != "input-envelope" || fallback.SafeDetail(err) != want {
			t.Errorf("%s: %q / %q, want input-envelope / %q", input, fallback.Reason(err), fallback.SafeDetail(err), want)
		}
	}
}

const noInputMessage = `[\n  {\n    \"expected\": \"object\",\n    \"code\": \"invalid_type\",\n    \"path\": [],\n    \"message\": \"Invalid input: expected object, received undefined\"\n  }\n]`

// A GET with no input is every route's z.object 400 once the viewer resolves (the app's middlewares,
// token scope included, run first): answered for a credentialed caller once Resolve answers, with the
// ZodError message the schema gives undefined. A viewer Resolve does not decide is handed back, as is
// the switch off.
func TestNoInputAnsweredAfterViewer(t *testing.T) {
	headers := map[string]string{"Origin": "https://site.example", "Cookie": auth.SessionCookieBase + "=x"}
	for _, rt := range malformedRoutes {
		base := "/api/trpc/" + rt.procedure
		for _, c := range []struct {
			name    string
			on      bool
			user    *auth.SessionUser
			resolve error
			answer  bool
		}{
			{"a resolved viewer", true, &auth.SessionUser{ID: 5}, nil, true},
			{"a session resolving to nobody", true, nil, nil, true},
			{"a session not decided here", true, nil, fallback.New("session-cache-miss"), false},
			{"switch off", false, &auth.SessionUser{ID: 5}, nil, false},
		} {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s := malformedServer(reg, c.on, up)
			s.Resolver = &auth.Resolver{}
			r := methodRequest(http.MethodGet, base, nil, headers)
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, c.resolve))
			w := httptest.NewRecorder()
			rt.serve(s, w, r)
			if c.answer {
				checkFixed(t, c.name, reg, rt, w, up, 400, trpcErrorBody(noInputMessage, -32600, "BAD_REQUEST", 400, rt.procedure))
			} else {
				checkHandedBack(t, c.name, reg, rt, w, up, "input-envelope")
			}
		}
	}
}

const originMessage = "Please use the public API instead: https://developer.civitai.com/"

// A session-cookie caller from an origin the app does not accept gets the app's origin 401 (the app
// resolves the session first; isBearerAuth is false): answered on every route. A `?token=` or an
// Authorization beside it (an API key would be accepted), a Referer Go reads otherwise, or the switch
// off is handed back as `origin`.
func TestOriginCookieAnswered(t *testing.T) {
	cookie := auth.SessionCookieBase + "=x"
	for _, rt := range malformedRoutes {
		base := "/api/trpc/" + rt.procedure + "?input=" + url.QueryEscape(`{"json":{}}`)
		for _, c := range []struct {
			name    string
			target  string
			headers map[string]string
			on      bool
			answer  bool
		}{
			{"a session cookie", base, map[string]string{"Origin": "https://foreign.example", "Cookie": cookie}, true, true},
			{"a session cookie and a query token", base + "&token=k", map[string]string{"Origin": "https://foreign.example", "Cookie": cookie}, true, false},
			{"a session cookie and an Authorization", base, map[string]string{"Origin": "https://foreign.example", "Cookie": cookie, "Authorization": "Basic a"}, true, false},
			{"a session cookie, a Referer Go reads otherwise", base, map[string]string{"Origin": "https://foreign.example", "Referer": "https://foreign.example/tag/100%", "Cookie": cookie}, true, false},
			{"switch off", base, map[string]string{"Origin": "https://foreign.example", "Cookie": cookie}, false, false},
		} {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s := malformedServer(reg, c.on, up)
			w := httptest.NewRecorder()
			rt.serve(s, w, methodRequest(http.MethodGet, c.target, nil, c.headers))
			if c.answer {
				checkFixed(t, c.name, reg, rt, w, up, 401, trpcErrorBody(originMessage, -32001, "UNAUTHORIZED", 401, rt.procedure))
			} else {
				checkHandedBack(t, c.name, reg, rt, w, up, "origin")
			}
		}
	}
}

// A bearer that resolves to no session from a foreign origin carries the app's 401 (TRPCMalformed)
// when the app's answer is certain: an allow-list, a GET, unbatched, no `?token=`, Origin/Referer read
// as the app does. Otherwise the plain `origin` fallback.
func TestBearerNoSessionMarked(t *testing.T) {
	resolver, _ := bearerResolver(t)
	for _, c := range []struct {
		name    string
		allowed map[string]bool
		target  string
		referer string
		marked  bool
	}{
		{"certain", allowed, "/api/trpc/" + Procedure + "?input=%7B%7D", "", true},
		{"no allow-list", nil, "/api/trpc/" + Procedure + "?input=%7B%7D", "", false},
		{"a query token", allowed, "/api/trpc/" + Procedure + "?input=%7B%7D&token=k", "", false},
		{"a batch", allowed, "/api/trpc/" + Procedure + "?input=%7B%7D&batch=1", "", false},
		{"a Referer Go reads otherwise", allowed, "/api/trpc/" + Procedure + "?input=%7B%7D", "https://x.example/100%", false},
	} {
		s := &Server{Resolver: resolver, AllowedOrigins: c.allowed}
		fn := s.bearerOrigin(EndpointAsPosts, func(context.Context, *http.Request) (*computed, error) { return &computed{}, nil })
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, c.target, nil)
		r.Header.Set("Authorization", "Bearer github:secret") // a download token: no session
		if c.referer != "" {
			r.Header.Set("Referer", c.referer)
		}
		_, err := fn(context.Background(), r)
		a, ok := nodeanswer.From(err)
		got := ok && a.Kind == nodeanswer.TRPCMalformed && a.Status == 401 && a.TRPCCode == "UNAUTHORIZED" && a.TRPCMessage == originMessage
		if fallback.Reason(err) != "origin" || fallback.SafeDetail(err) != "bearer-no-session" || got != c.marked {
			t.Errorf("%s: %q / %q marked %v, want origin / bearer-no-session / %v", c.name, fallback.Reason(err), fallback.SafeDetail(err), got, c.marked)
		}
	}
}

// model.getAll: a value the schema itself refuses is its validator's 400 once the viewer resolves, with
// a message naming the key; a value only this parser refuses (a `limit` string zod's Number() reads, a
// browsingLevel applyDomainFeature rewrites) is handed back as before, as is the switch off or a viewer
// Resolve does not decide.
func TestGetAllSchemaRefusalAnswered(t *testing.T) {
	rt := malformedRoutes[2]
	site := map[string]string{"Origin": "https://site.example"}
	for _, c := range []struct {
		name    string
		input   string
		on      bool
		resolve error
		message string // "" = handed back as reason
		reason  string
	}{
		{"an unknown sort", `{"json":{"sort":"Nope"}}`, true, nil, "Invalid input: sort", ""},
		{"a number tag", `{"json":{"tag":5}}`, true, nil, "Invalid input: tag", ""},
		{"an unknown type", `{"json":{"types":["Nope"]}}`, true, nil, "Invalid input: types", ""},
		{"a string isFeatured", `{"json":{"isFeatured":"true"}}`, true, nil, "", "input-isFeatured"},
		{"a page (port off)", `{"json":{"page":2}}`, true, nil, "Invalid input: page", ""},
		{"a string limit", `{"json":{"limit":"5"}}`, true, nil, "", "input-invalid"},
		{"a string browsingLevel", `{"json":{"browsingLevel":"x"}}`, true, nil, "", "input-invalid"},
		{"an unknown sort, viewer not decided", `{"json":{"sort":"Nope"}}`, true, fallback.New("session-cache-miss"), "", "input-invalid"},
		{"an unknown sort, switch off", `{"json":{"sort":"Nope"}}`, false, nil, "", "input-invalid"},
	} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := malformedServer(reg, c.on, up)
		r := methodRequest(http.MethodGet, "/api/trpc/"+rt.procedure+"?input="+url.QueryEscape(c.input), nil, site)
		r = r.WithContext(auth.WithResolved(r.Context(), nil, c.resolve))
		w := httptest.NewRecorder()
		rt.serve(s, w, r)
		if c.message != "" {
			checkFixed(t, c.name, reg, rt, w, up, 400, trpcErrorBody(c.message, -32600, "BAD_REQUEST", 400, rt.procedure))
		} else {
			checkHandedBack(t, c.name, reg, rt, w, up, c.reason)
		}
	}
}
