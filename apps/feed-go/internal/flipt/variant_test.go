package flipt

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Variant asks /evaluate/v1/variant exactly as Boolean asks its endpoint (the global entity, an empty
// context, the default namespace, the environment and token headers), and reads Node's
// getFliptVariantDetailSync answer: the variant key when matched, "" when not; a 404 is
// ErrFlagNotFound, a body without `match` an error.
func TestVariant(t *testing.T) {
	answers := map[string]string{
		"matched":   `{"match":true,"variantKey":"shadow","reason":"MATCH_EVALUATION_REASON"}`,
		"unmatched": `{"match":false,"variantKey":"","reason":"DEFAULT_EVALUATION_REASON"}`,
		"shapeless": `{"variantKey":"enforce"}`,
	}
	var seen []map[string]any
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seen = append(seen, body)
		paths = append(paths, r.URL.Path+" "+r.Header.Get("X-Flipt-Environment")+" "+r.Header.Get("Authorization"))
		a, ok := answers[body["flagKey"].(string)]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(a))
	}))
	t.Cleanup(srv.Close)
	c, err := New(Config{URL: srv.URL + "/", ClientToken: "tok", Environment: "env-x"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if v, err := c.Variant(ctx, "matched"); err != nil || v != "shadow" {
		t.Fatalf("matched: %q %v, want shadow", v, err)
	}
	if v, err := c.Variant(ctx, "unmatched"); err != nil || v != "" {
		t.Fatalf("unmatched: %q %v, want empty", v, err)
	}
	if _, err := c.Variant(ctx, "shapeless"); err == nil {
		t.Fatal("a body without match read as an answer")
	}
	if _, err := c.Variant(ctx, "missing"); !errors.Is(err, ErrFlagNotFound) {
		t.Fatalf("missing: %v, want ErrFlagNotFound", err)
	}
	if paths[0] != "/evaluate/v1/variant env-x Bearer tok" {
		t.Fatalf("request %q", paths[0])
	}
	b, _ := json.Marshal(seen[0])
	if string(b) != `{"context":{},"entityId":"global","flagKey":"matched","namespaceKey":"default"}` {
		t.Fatalf("body %s", b)
	}
}

// VariantSwitch follows Switch's rules: "" before a good read; the value read; a flag Flipt does not
// know reads ""; a failed read keeps the last good value until MaxStale, then "".
func TestVariantSwitch(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var v string
	var err error
	s := NewVariantSwitch(func(context.Context) (string, error) { return v, err })
	s.Now = func() time.Time { return now }
	s.MaxStale = time.Minute
	ctx := context.Background()
	err = errors.New("down")
	s.Refresh(ctx)
	if s.Value() != "" {
		t.Fatalf("never read: %q", s.Value())
	}
	v, err = "enforce", nil
	s.Refresh(ctx)
	if s.Value() != "enforce" {
		t.Fatalf("read: %q", s.Value())
	}
	err = errors.New("down")
	now = now.Add(time.Minute)
	s.Refresh(ctx)
	if s.Value() != "enforce" {
		t.Fatalf("within MaxStale: %q, want the last good value", s.Value())
	}
	now = now.Add(time.Second)
	s.Refresh(ctx)
	if s.Value() != "" {
		t.Fatalf("past MaxStale: %q, want empty", s.Value())
	}
	v, err = "shadow", nil
	s.Refresh(ctx)
	err = ErrFlagNotFound
	s.Refresh(ctx)
	if s.Value() != "" {
		t.Fatalf("unknown flag: %q, want empty", s.Value())
	}
	var nilSwitch *VariantSwitch
	if nilSwitch.Value() != "" {
		t.Fatal("nil switch")
	}
}
