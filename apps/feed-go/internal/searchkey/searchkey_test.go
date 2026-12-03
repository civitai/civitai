package searchkey

import "testing"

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
		got, ok := p.RetryKey(tc.used, tc.status, []byte(tc.body))
		if got != tc.want || ok != tc.ok {
			t.Errorf("%s: RetryKey = (%q, %v), want (%q, %v)", tc.name, got, ok, tc.want, tc.ok)
		}
	}

	if _, ok := New("test", "only", "", nil).RetryKey("only", 403, []byte(invalidKey)); ok {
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
	p.Resent("new", 403, []byte(invalidKey))
	if p.Key() != "old" {
		t.Fatalf("both keys refused: the pair must stay on current, got %q", p.Key())
	}
	p.Resent("new", 500, []byte(`{"code":"internal"}`))
	if p.Key() != "old" {
		t.Fatalf("a 5xx on the resend says nothing about the key: the pair must stay on current, got %q", p.Key())
	}
	p.Resent("new", 200, []byte(`{"hits":[]}`))
	if p.Key() != "new" || p.Active() != "next" {
		t.Fatalf("accepted next key: want next, got %q (%s)", p.Key(), p.Active())
	}
	p.Resent("old", 404, []byte(`{"code":"index_not_found"}`))
	if p.Key() != "old" {
		t.Fatalf("a rollback: an old key the backend accepts (any non-refusal) switches back, got %q", p.Key())
	}

	single := New("test", "only", "", nil)
	single.Resent("", 200, nil)
	if single.Key() != "only" {
		t.Fatalf("with no next key Key is the one key, got %q", single.Key())
	}
}
