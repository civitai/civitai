package checknotifications

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// recorder is a fake notification service: it answers each request with the next of answers (the
// last one repeated) and records the method and path of every request it gets, whatever the path.
type recorder struct {
	mu      sync.Mutex
	paths   []string
	bodies  []string
	auths   []string
	types   []string
	answers []func(w http.ResponseWriter, r *http.Request)
	// base is the number of requests before the current answers were set: each outcome's answers
	// are indexed from its own first request.
	base int
}

func (rc *recorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	rc.mu.Lock()
	i := len(rc.paths)
	rc.paths = append(rc.paths, r.Method+" "+r.URL.Path)
	rc.bodies = append(rc.bodies, string(b))
	rc.auths = append(rc.auths, r.Header.Get("Authorization"))
	rc.types = append(rc.types, r.Header.Get("Content-Type"))
	rc.mu.Unlock()
	rc.answers[min(i-rc.base, len(rc.answers)-1)](w, r)
}

func (rc *recorder) seen() []string {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]string(nil), rc.paths...)
}

func status(code int, body string) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
	}
}

// newTestClient is a client of srv with no backoff jitter and a short retry base.
func newTestClient(t *testing.T, srv *httptest.Server) *CountClient {
	t.Helper()
	c, err := NewCountClient(srv.URL, "tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	c.retryBase = time.Millisecond
	c.jitter = func() float64 { return 0 }
	return c
}

// THE PIN: the notification service's shared producer token can write, so the client may only ever
// call POST /notifications/count. A fake service records every request it receives, over every
// outcome the client handles (an answer, each retryable and final failure, a redirect towards the
// service's write path, a malformed answer); the set of method and path is exactly that one, and the
// redirect's target is never requested.
func TestCountClientCallsOnlyCountPath(t *testing.T) {
	rc := &recorder{}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	outcomes := [][]func(http.ResponseWriter, *http.Request){
		{status(200, `[{"category":"Comment","count":1}]`)},
		{status(503, "down"), status(200, `[]`)},
		{status(429, "slow down"), status(429, "slow down")},
		{status(401, "no")},
		{status(200, "not json"), status(200, `[]`)},
		{status(200, `{}`)},
		{status(200, ``)},
		{func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "/notifications", http.StatusTemporaryRedirect)
		}},
		{func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "/notifications/mark-read", http.StatusMovedPermanently)
		}},
	}
	c := newTestClient(t, srv)
	for _, answers := range outcomes {
		rc.mu.Lock()
		rc.answers, rc.base = answers, len(rc.paths)
		rc.mu.Unlock()
		_, _ = c.Count(context.Background(), 7)
	}
	got := map[string]bool{}
	for _, p := range rc.seen() {
		got[p] = true
	}
	if want := map[string]bool{http.MethodPost + " " + CountPath: true}; !reflect.DeepEqual(got, want) {
		t.Fatalf("the service received %v, want exactly %v", got, want)
	}
	// Positive control: the recorder sees requests at all (one per attempt, retries included).
	if n := len(rc.seen()); n != 12 {
		t.Errorf("the service received %d requests, want 12 (one per attempt)", n)
	}
}

// The client's API is Count alone: no other exported method, and no other notification-service path
// written anywhere in this package's code.
func TestCountClientAPISurface(t *testing.T) {
	typ := reflect.TypeOf(&CountClient{})
	methods := make([]string, 0, typ.NumMethod())
	for i := range typ.NumMethod() {
		methods = append(methods, typ.Method(i).Name)
	}
	if !slices.Equal(methods, []string{"Count"}) {
		t.Errorf("*CountClient methods %v, want [Count]", methods)
	}
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	var literals []string
	read := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f) //nolint:gosec // G304: a source file of this package
		if err != nil {
			t.Fatal(err)
		}
		file, err := parser.ParseFile(fset, f, b, 0)
		if err != nil {
			t.Fatal(err)
		}
		read++
		ast.Inspect(file, func(n ast.Node) bool {
			if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
				if s, err := strconv.Unquote(lit.Value); err == nil && strings.Contains(s, "/notifications") {
					literals = append(literals, s)
				}
			}
			return true
		})
	}
	// Positive control: the scan read the package and found CountPath's own literal.
	if read < 3 || !slices.Equal(literals, []string{CountPath}) {
		t.Errorf("read %d files; literals naming a notifications path %v, want exactly [%q]", read, literals, CountPath)
	}
}

// One attempt: POST of Node's body (JSON.stringify drops the undefined category) with the content type
// and the token as a Bearer; the rows as countNotifications maps them.
func TestCountRequestAndRows(t *testing.T) {
	rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){
		status(200, `[{"category":"Comment","count":"12","extra":true},{"category":"Buzz","count":3,"floor":true},{"category":"System","count":0,"floor":0}]`),
	}}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	rows, err := newTestClient(t, srv).Count(context.Background(), 4140901)
	if err != nil {
		t.Fatal(err)
	}
	want := []Row{{"Comment", 12, false}, {"Buzz", 3, true}, {"System", 0, false}}
	if !reflect.DeepEqual(rows, want) {
		t.Errorf("rows %+v, want %+v", rows, want)
	}
	if rc.bodies[0] != `{"userId":4140901,"unread":true}` || rc.auths[0] != "Bearer tok" || rc.types[0] != "application/json" {
		t.Errorf("request body %q, auth %q, type %q", rc.bodies[0], rc.auths[0], rc.types[0])
	}
}

// postAttempt's retry rule with countConfig's one retry: a 429, a 5xx and an answer that is not JSON
// are retried once; a 4xx is not; a second failure is ErrCountFailed.
func TestCountRetries(t *testing.T) {
	for _, k := range []struct {
		name     string
		answers  []func(http.ResponseWriter, *http.Request)
		attempts int
		failed   bool
	}{
		{"503 then answer", []func(http.ResponseWriter, *http.Request){status(503, ""), status(200, `[]`)}, 2, false},
		{"429 twice", []func(http.ResponseWriter, *http.Request){status(429, "")}, 2, true},
		{"500 twice", []func(http.ResponseWriter, *http.Request){status(500, "")}, 2, true},
		{"not json twice", []func(http.ResponseWriter, *http.Request){status(200, "nope")}, 2, true},
		{"trailing content", []func(http.ResponseWriter, *http.Request){status(200, `[] []`), status(200, `[]`)}, 2, false},
		{"400 once", []func(http.ResponseWriter, *http.Request){status(400, ""), status(200, `[]`)}, 1, true},
		{"404 once", []func(http.ResponseWriter, *http.Request){status(404, "")}, 1, true},
	} {
		rc := &recorder{answers: k.answers}
		srv := httptest.NewServer(rc)
		_, err := newTestClient(t, srv).Count(context.Background(), 1)
		srv.Close()
		if n := len(rc.seen()); n != k.attempts {
			t.Errorf("%s: %d attempts, want %d", k.name, n, k.attempts)
		}
		if got := errors.Is(err, ErrCountFailed); got != k.failed || (!k.failed && err != nil) {
			t.Errorf("%s: err %v, want failed %v", k.name, err, k.failed)
		}
	}
}

// An attempt that outlives CountAttemptTimeout is retried once, then fails: about two attempt
// timeouts, never the request's own.
func TestCountAttemptTimeout(t *testing.T) {
	rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}}}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	start := time.Now()
	_, err := newTestClient(t, srv).Count(context.Background(), 1)
	took := time.Since(start)
	if !errors.Is(err, ErrCountFailed) || len(rc.seen()) != 2 {
		t.Errorf("err %v after %d attempts, want ErrCountFailed after 2", err, len(rc.seen()))
	}
	if took < 2*CountAttemptTimeout || took > 2*CountAttemptTimeout+time.Second {
		t.Errorf("took %v, want about %v", took, 2*CountAttemptTimeout)
	}
}

// The backoff before the retry is `min(base * 2^0, 2 s) + random * base`.
func TestCountBackoff(t *testing.T) {
	rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){status(503, "")}}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	c := newTestClient(t, srv)
	c.retryBase = 150 * time.Millisecond
	c.jitter = func() float64 { return 0.5 }
	start := time.Now()
	_, _ = c.Count(context.Background(), 1)
	if took := time.Since(start); took < 225*time.Millisecond || took > 225*time.Millisecond+500*time.Millisecond {
		t.Errorf("took %v with one backoff of 225ms", took)
	}
}

// The request's own end is ctx's error, never ErrCountFailed (which would degrade to zero).
func TestCountContextEnds(t *testing.T) {
	rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){status(503, "")}}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	c := newTestClient(t, srv)
	c.retryBase = time.Second
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	_, err := c.Count(ctx, 1)
	if !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrCountFailed) {
		t.Errorf("err %v, want the context's deadline", err)
	}
}

// The answers Node's client reads with a TypeError, a coercion or a key this port does not model are
// handed back by name; a redirect is never followed.
func TestCountHandBacks(t *testing.T) {
	for _, k := range []struct {
		name, body string
		code       int
		reason     string
	}{
		{"redirect", "", http.StatusFound, ReasonCountRedirect},
		{"empty", "", 200, ReasonCountAnswer},
		{"object", `{"category":"Comment"}`, 200, ReasonCountAnswer},
		{"null", `null`, 200, ReasonCountAnswer},
		{"null element", `[null]`, 200, ReasonCountAnswer},
		{"number element", `[1]`, 200, ReasonCountAnswer},
		{"too large", `[` + strings.Repeat(" ", countBodyLimit) + `]`, 200, ReasonCountAnswer},
		{"no category", `[{"count":1}]`, 200, ReasonCountCategory},
		{"category number", `[{"category":1,"count":1}]`, 200, ReasonCountCategory},
		{"category all", `[{"category":"ALL","count":1}]`, 200, ReasonCountCategory},
		{"category proto", `[{"category":"__proto__","count":1}]`, 200, ReasonCountCategory},
		{"category index", `[{"category":"12","count":1}]`, 200, ReasonCountCategory},
		{"category unicode", `[{"category":"Ünread","count":1}]`, 200, ReasonCountCategory},
		{"count fraction", `[{"category":"A","count":1.5}]`, 200, ReasonCountValue},
		{"count negative", `[{"category":"A","count":-1}]`, 200, ReasonCountValue},
		{"count minus zero", `[{"category":"A","count":-0}]`, 200, ReasonCountValue},
		{"count null", `[{"category":"A","count":null}]`, 200, ReasonCountValue},
		{"count absent", `[{"category":"A"}]`, 200, ReasonCountValue},
		{"count bool", `[{"category":"A","count":true}]`, 200, ReasonCountValue},
		{"count spaced string", `[{"category":"A","count":" 1"}]`, 200, ReasonCountValue},
		{"count empty string", `[{"category":"A","count":""}]`, 200, ReasonCountValue},
		{"count past safe", `[{"category":"A","count":9007199254740993}]`, 200, ReasonCountValue},
	} {
		rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){func(w http.ResponseWriter, r *http.Request) {
			if k.code == http.StatusFound {
				http.Redirect(w, r, "/elsewhere", k.code)
				return
			}
			status(k.code, k.body)(w, r)
		}}}
		srv := httptest.NewServer(rc)
		_, err := newTestClient(t, srv).Count(context.Background(), 1)
		srv.Close()
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: %q (%v), want %q", k.name, got, err, k.reason)
		}
		if n := len(rc.seen()); n != 1 {
			t.Errorf("%s: %d requests, want 1 (no retry, no redirect followed)", k.name, n)
		}
	}
}

// The values the port does read: an integer in exponent form, a digit string with leading zeros, the
// largest safe integer; JS truthiness of `floor`.
func TestCountValuesRead(t *testing.T) {
	rows, err := parseCount(mustJSON(t, `[{"category":"a","count":1e2},{"category":"b","count":"007"},{"category":"c","count":9007199254740991},`+
		`{"category":"d","count":1,"floor":"x"},{"category":"e","count":1,"floor":""},{"category":"f","count":1,"floor":[]},{"category":"g","count":1,"floor":-0},{"category":"","count":1}]`))
	if err != nil {
		t.Fatal(err)
	}
	want := []Row{{"a", 100, false}, {"b", 7, false}, {"c", maxSafe, false}, {"d", 1, true}, {"e", 1, false}, {"f", 1, true}, {"g", 1, false}, {"", 1, false}}
	if !reflect.DeepEqual(rows, want) {
		t.Errorf("rows %+v\nwant %+v", rows, want)
	}
}

// NewCountClient: both values required, an absolute http(s) URL, one trailing slash dropped (Node's
// `replace(/\/$/, ”)`); the error never carries a value.
func TestNewCountClient(t *testing.T) {
	for _, k := range []struct {
		endpoint, token, url string
	}{
		{"", "secret-tok", ""},
		{"http://svc.test", "", ""},
		{"svc.test", "secret-tok", ""},
		{"ftp://svc.test", "secret-tok", ""},
		{"http://svc.test?x=1", "secret-tok", ""},
		{"http://svc.test", "secret-tok", "http://svc.test/notifications/count"},
		{"http://svc.test/", "secret-tok", "http://svc.test/notifications/count"},
		{"https://svc.test/base//", "secret-tok", "https://svc.test/base//notifications/count"},
	} {
		c, err := NewCountClient(k.endpoint, k.token, nil)
		if k.url == "" {
			if c != nil || err == nil || strings.Contains(err.Error(), "secret-tok") || (k.endpoint != "" && strings.Contains(err.Error(), k.endpoint)) {
				t.Errorf("%q: %v, %v; want nil and an error naming no value", k.endpoint, c, err)
			}
			continue
		}
		if err != nil || c.url != k.url || c.token != k.token {
			t.Errorf("%q: %v; url %q, want %q", k.endpoint, err, c.url, k.url)
		}
	}
}

// The pin by construction: the client's own transport refuses every request that is not a POST to
// exactly its count URL, before anything is sent, with an error that names no URL. Through it: the
// count request passes; a GET of it, a POST to the service's write paths (and to the count path with a
// query or another host) are refused, and the service receives none of them.
func TestCountTransportRefusesAllButCount(t *testing.T) {
	rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){status(200, `[]`)}}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	c := newTestClient(t, srv)
	send := func(method, target string) (int, error) {
		req, err := http.NewRequestWithContext(context.Background(), method, target, strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		res, err := c.http.Transport.RoundTrip(req)
		if err != nil {
			return 0, err
		}
		_ = res.Body.Close()
		return res.StatusCode, nil
	}
	if code, err := send(http.MethodPost, srv.URL+CountPath); err != nil || code != 200 {
		t.Fatalf("the count request: %d, %v; want it sent", code, err)
	}
	for _, k := range []struct{ method, target string }{
		{http.MethodGet, srv.URL + CountPath},
		{http.MethodPut, srv.URL + CountPath},
		{http.MethodPost, srv.URL + "/notifications"},
		{http.MethodPost, srv.URL + "/notifications/bulk"},
		{http.MethodPost, srv.URL + "/notifications/mark-read"},
		{http.MethodPost, srv.URL + "/notifications/cleanup"},
		{http.MethodPost, srv.URL + CountPath + "?x=1"},
		{http.MethodPost, srv.URL + CountPath + "/"},
		{http.MethodPost, "http://elsewhere.test" + CountPath},
	} {
		_, err := send(k.method, k.target)
		if !errors.Is(err, errNotCount) {
			t.Errorf("%s %s: %v, want refused", k.method, k.target, err)
		}
		if err != nil && strings.Contains(err.Error(), srv.URL) {
			t.Errorf("%s %s: the refusal names the URL: %v", k.method, k.target, err)
		}
	}
	// Positive control: the one sent request reached the service, the refused ones did not.
	if got := rc.seen(); !slices.Equal(got, []string{http.MethodPost + " " + CountPath}) {
		t.Errorf("the service received %v, want only the count request", got)
	}
}

// A client whose code builds any other request (the shape of a URL rewritten towards a write path)
// sends nothing: Count hands it back as ReasonCountRefused, with no URL in the error.
func TestCountRefusedRequestIsHandedBack(t *testing.T) {
	rc := &recorder{answers: []func(http.ResponseWriter, *http.Request){status(200, `[]`)}}
	srv := httptest.NewServer(rc)
	defer srv.Close()
	c := newTestClient(t, srv)
	c.url = strings.Replace(c.url, CountPath, "/notifications/mark-read", 1)
	_, err := c.Count(context.Background(), 1)
	if fallback.Reason(err) != ReasonCountRefused || strings.Contains(err.Error(), srv.URL) {
		t.Errorf("err %v, want %s naming no URL", err, ReasonCountRefused)
	}
	if n := len(rc.seen()); n != 0 {
		t.Errorf("the service received %d requests, want none", n)
	}
}

// With no transport given, the client's is a clone of the default with countIdleConns idle
// connections per host (the default's 2 would re-dial under load), under the guard.
func TestCountTransportPooled(t *testing.T) {
	c, err := NewCountClient("http://svc.test", "tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	guard, ok := c.http.Transport.(countOnly)
	if !ok {
		t.Fatalf("transport %T, want countOnly", c.http.Transport)
	}
	tr, ok := guard.next.(*http.Transport)
	if !ok {
		t.Fatalf("inner transport %T, want *http.Transport", guard.next)
	}
	if tr == http.DefaultTransport || tr.MaxIdleConnsPerHost != countIdleConns {
		t.Errorf("inner transport is the default: %v, idle per host %d; want a clone with %d", tr == http.DefaultTransport, tr.MaxIdleConnsPerHost, countIdleConns)
	}
}
