package searchkey

import (
	"bytes"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"testing"
)

const invalidKey = `{"message":"The provided API key is invalid.","code":"invalid_api_key","type":"auth"}`

// Only a 401/403 `invalid_api_key` refusal of one of the pair's keys is resent, and with the other key.
func TestRetryKey(t *testing.T) {
	p := New("test", "old", "new", nil)
	for _, tc := range []struct {
		name   string
		used   string
		status int
		body   string
		want   string
		ok     bool
	}{
		{"403 invalid_api_key on current", "old", 403, invalidKey, "new", true},
		{"401 invalid_api_key on next", "new", 401, invalidKey, "old", true},
		{"500", "old", 500, `{"code":"internal"}`, "", false},
		{"404", "old", 404, `{"code":"index_not_found"}`, "", false},
		{"403 another code", "old", 403, `{"code":"invalid_search_filter"}`, "", false},
		{"401 missing header", "old", 401, `{"code":"missing_authorization_header"}`, "", false},
		{"403 not JSON", "old", 403, `forbidden`, "", false},
		{"a key not in the pair", "other", 403, invalidKey, "", false},
	} {
		got, ok := p.retryKey(tc.used, tc.status, []byte(tc.body))
		if got != tc.want || ok != tc.ok {
			t.Errorf("%s: retryKey = (%q, %v), want (%q, %v)", tc.name, got, ok, tc.want, tc.ok)
		}
	}

	if _, ok := New("test", "only", "", nil).retryKey("only", 403, []byte(invalidKey)); ok {
		t.Error("with no next key a refusal must not be resent")
	}
}

// The pair switches to a resent key the backend accepts, holds it, and goes back the same way; a
// resent key refused as unknown too leaves it where it was.
func TestResentSwitches(t *testing.T) {
	p := New("test", "old", "new", nil)
	if p.Key() != "old" || p.Active() != "current" {
		t.Fatalf("a new pair starts on the current key, got %q (%s)", p.Key(), p.Active())
	}
	p.resent("new", 403, []byte(invalidKey))
	if p.Key() != "old" {
		t.Fatalf("both keys refused: the pair must stay on current, got %q", p.Key())
	}
	p.resent("new", 500, []byte(`{"code":"internal"}`))
	if p.Key() != "old" {
		t.Fatalf("a 5xx on the resend says nothing about the key: the pair must stay on current, got %q", p.Key())
	}
	p.resent("new", 200, []byte(`{"hits":[]}`))
	if p.Key() != "new" || p.Active() != "next" {
		t.Fatalf("accepted next key: want next, got %q (%s)", p.Key(), p.Active())
	}
	p.resent("old", 404, []byte(`{"code":"index_not_found"}`))
	if p.Key() != "old" {
		t.Fatalf("a rollback: an old key the backend accepts (any non-refusal) switches back, got %q", p.Key())
	}

	single := New("test", "only", "", nil)
	single.resent("", 200, nil)
	if single.Key() != "only" {
		t.Fatalf("with no next key Key is the one key, got %q", single.Key())
	}
}

// answer is one scripted reply of a fake backend to Send's send.
type answer struct {
	status int
	body   string
	err    error
}

// sendScript is a send func that records the keys it was called with and replies with answers in order.
func sendScript(t *testing.T, answers ...answer) (func(string) (int, []byte, error), *[]string) {
	t.Helper()
	var keys []string
	return func(key string) (int, []byte, error) {
		if len(keys) == len(answers) {
			t.Fatalf("send called %d times, scripted %d", len(keys)+1, len(answers))
		}
		a := answers[len(keys)]
		keys = append(keys, key)
		return a.status, []byte(a.body), a.err
	}, &keys
}

// Send sends with the active key, resends a refused key once with the other one, returns the last
// answer, and switches the pair (logging the switch) only when the backend accepts the resent key.
func TestSend(t *testing.T) {
	errDial := errors.New("dial failed")
	for _, tc := range []struct {
		name       string
		next       string
		answers    []answer
		wantKeys   []string
		wantStatus int
		wantBody   string
		wantErr    error
		wantKey    string
		wantLog    bool
	}{
		{"accepted first", "new", []answer{{status: 200, body: `{"hits":[1]}`}},
			[]string{"old"}, 200, `{"hits":[1]}`, nil, "old", false},
		{"another refusal is not resent", "new", []answer{{status: 403, body: `{"code":"invalid_search_filter"}`}},
			[]string{"old"}, 403, `{"code":"invalid_search_filter"}`, nil, "old", false},
		{"refused, next accepted", "new", []answer{{status: 403, body: invalidKey}, {status: 200, body: `{"hits":[2]}`}},
			[]string{"old", "new"}, 200, `{"hits":[2]}`, nil, "new", true},
		{"both refused", "new", []answer{{status: 401, body: invalidKey}, {status: 403, body: invalidKey}},
			[]string{"old", "new"}, 403, invalidKey, nil, "old", false},
		{"resend 5xx", "new", []answer{{status: 403, body: invalidKey}, {status: 503, body: `{"code":"internal"}`}},
			[]string{"old", "new"}, 503, `{"code":"internal"}`, nil, "old", false},
		{"first call fails", "new", []answer{{err: errDial}},
			[]string{"old"}, 0, "", errDial, "old", false},
		{"resend fails", "new", []answer{{status: 403, body: invalidKey}, {err: errDial}},
			[]string{"old", "new"}, 0, "", errDial, "old", false},
		{"no next key", "", []answer{{status: 403, body: invalidKey}},
			[]string{"old"}, 403, invalidKey, nil, "old", false},
	} {
		var logs bytes.Buffer
		p := New("test", "old", tc.next, slog.New(slog.NewTextHandler(&logs, nil)))
		send, keys := sendScript(t, tc.answers...)
		status, body, err := p.Send(send)
		if !errors.Is(err, tc.wantErr) || (tc.wantErr == nil && err != nil) {
			t.Errorf("%s: err = %v, want %v", tc.name, err, tc.wantErr)
		}
		if status != tc.wantStatus || string(body) != tc.wantBody {
			t.Errorf("%s: answer = (%d, %q), want (%d, %q)", tc.name, status, body, tc.wantStatus, tc.wantBody)
		}
		if !slices.Equal(*keys, tc.wantKeys) {
			t.Errorf("%s: sent with %q, want %q", tc.name, *keys, tc.wantKeys)
		}
		if p.Key() != tc.wantKey {
			t.Errorf("%s: Key after = %q, want %q", tc.name, p.Key(), tc.wantKey)
		}
		logged := strings.Contains(logs.String(), `msg="search key switched" pair=test active=next`)
		if logged != tc.wantLog {
			t.Errorf("%s: switch logged = %v, want %v (log %q)", tc.name, logged, tc.wantLog, logs.String())
		}
	}
}

// A switch holds: the next Send starts on the accepted key, and a refusal of it goes back.
func TestSendSticky(t *testing.T) {
	var logs bytes.Buffer
	p := New("test", "old", "new", slog.New(slog.NewTextHandler(&logs, nil)))
	send, keys := sendScript(t,
		// Refused, the next key accepted: switch to next.
		answer{status: 403, body: invalidKey}, answer{status: 200, body: `{}`},
		// Stays on next.
		answer{status: 200, body: `{}`},
		// Next refused, current accepted: back to current.
		answer{status: 403, body: invalidKey}, answer{status: 404, body: `{"code":"index_not_found"}`},
	)
	for range 3 {
		if _, _, err := p.Send(send); err != nil {
			t.Fatal(err)
		}
	}
	if want := []string{"old", "new", "new", "new", "old"}; !slices.Equal(*keys, want) {
		t.Fatalf("sent with %q, want %q", *keys, want)
	}
	if p.Key() != "old" {
		t.Fatalf("Key = %q, want old", p.Key())
	}
	if n := strings.Count(logs.String(), `msg="search key switched"`); n != 2 {
		t.Fatalf("logged %d switches, want 2: %q", n, logs.String())
	}
}
