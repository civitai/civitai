package usercreator

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// raw is an input as trpc.ParseInput hands it over (numbers as json.Number).
func raw(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

// The inputs answered (an id, with the web client's `authed` and a string `leaderboardId` ignored, and
// the system user), and every other one handed back by name, with the username switch off (any
// username key is ReasonUsername, whatever its value).
func TestParseLookupID(t *testing.T) {
	for in, want := range map[string]int{
		`{"id":5}`:                           5,
		`{"id":5,"authed":true}`:             5,
		`{"id":5.0}`:                         5,
		`{"id":2147483647}`:                  math.MaxInt32,
		`{"id":7,"leaderboardId":"overall"}`: 7,
		`{"id":-1}`:                          SystemUserID,
		`{"id":-1,"authed":true,"leaderboardId":""}`: SystemUserID,
	} {
		got, err := ParseLookup(raw(t, in), false)
		if err != nil || got != (Request{ID: want}) {
			t.Errorf("%s: %+v, %v; want id %d", in, got, err, want)
		}
	}
	for in, reason := range map[string]string{
		`{"username":"someone"}`:         ReasonUsername,
		`{"username":"someone","id":5}`:  ReasonUsername,
		`{"username":null,"id":5}`:       ReasonUsername,
		`{}`:                             ReasonNoID,
		`{"authed":true}`:                ReasonNoID,
		`{"id":0}`:                       ReasonID,
		`{"id":-2}`:                      ReasonID,
		`{"id":1.5}`:                     ReasonID,
		`{"id":2147483648}`:              ReasonID,
		`{"id":"5"}`:                     "input-invalid",
		`{"id":null}`:                    "input-invalid",
		`{"id":true}`:                    "input-invalid",
		`{"id":5,"leaderboardId":3}`:     "input-invalid",
		`{"id":5,"leaderboardId":null}`:  "input-invalid",
		`{"id":5,"x":1}`:                 "input-unknown-key",
		`{"id":5,"direction":"forward"}`: "input-unknown-key",
	} {
		_, err := ParseLookup(raw(t, in), false)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
	}
}

// entry packs a record as the cache's writer does.
func entry(kv ...any) []byte { return jspack.Pack(jspack.O(kv...)) }

func deps(r *testkit.Redis) *Deps { return &Deps{Cache: r, Prefix: "ns:"} }

var created = time.Date(2023, 4, 5, 6, 7, 8, 123e6, time.UTC)

// An entry's record in its own key order, `cachedAt` removed, then `showcaseHat` appended and the two
// moderator-only fields set to false in place; read under the deployment prefix.
func TestServeHit(t *testing.T) {
	r := testkit.NewRedis()
	r.SetString("ns:packed:caches:user-creator:42", entry(
		"id", float64(42),
		"username", "someone",
		"createdAt", created,
		"excludeFromLeaderboards", true,
		"excludeFromEventPoints", true,
		"stats", nil,
		"_count", jspack.O("models", float64(3)),
		"cachedAt", time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC),
	))
	v, err := Serve(context.Background(), deps(r), Request{ID: 42})
	if err != nil {
		t.Fatal(err)
	}
	got, err := superjson.Serialize(v)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"json":{"id":42,"username":"someone","createdAt":"2023-04-05T06:07:08.123Z",` +
		`"excludeFromLeaderboards":false,"excludeFromEventPoints":false,"stats":null,"_count":{"models":3},` +
		`"showcaseHat":null},"meta":{"values":{"createdAt":["Date"]},"v":1}}`
	if string(got) != want {
		t.Errorf("answer\n got %s\nwant %s", got, want)
	}
}

// A record without the masked fields gets them appended after `showcaseHat`, in the handler's order (JS
// assignment of a new own key); a record holding `showcaseHat` keeps its position.
func TestServeAppendsMissingMaskedFields(t *testing.T) {
	r := testkit.NewRedis()
	r.SetString("ns:packed:caches:user-creator:42", entry(
		"id", float64(42),
		"showcaseHat", "x",
		"excludeFromEventPoints", true,
	))
	v, err := Serve(context.Background(), deps(r), Request{ID: 42})
	if err != nil {
		t.Fatal(err)
	}
	obj := v.(superjson.Object)
	keys := make([]string, 0, len(obj))
	for _, f := range obj {
		keys = append(keys, f.Key)
	}
	if got := strings.Join(keys, ","); got != "id,showcaseHat,excludeFromEventPoints,excludeFromLeaderboards" {
		t.Errorf("keys %s", got)
	}
	if hat, _ := v.(superjson.Object).Get("showcaseHat"); hat != nil {
		t.Errorf("showcaseHat %v, want null", hat)
	}
}

// The system user is null before anything is read, whatever the cache holds or the window says.
func TestServeSystemUser(t *testing.T) {
	r := testkit.NewRedis()
	r.Err = errors.New("must not be read")
	v, err := Serve(context.Background(), deps(r), Request{ID: SystemUserID, ShowcaseMayBeLive: true})
	if err != nil || v != nil {
		t.Fatalf("%v, %v; want nil, nil", v, err)
	}
	if r.Calls != 0 {
		t.Errorf("%d reads, want 0", r.Calls)
	}
}

// Every state of the entry but a hit is handed back by name; inside the showcase window nothing is
// read.
func TestServeHandBacks(t *testing.T) {
	good := entry("id", float64(42), "username", "someone")
	for _, c := range []struct {
		name   string
		value  []byte // nil: no key
		err    error
		window bool
		reason string
	}{
		{"showcase window", good, nil, true, ReasonShowcaseWindow},
		{"no entry", nil, nil, false, ReasonCacheMiss},
		{"read failed", good, errors.New("down"), false, ReasonCacheFailed},
		{"not msgpack", []byte{0xc1}, nil, false, ReasonCacheDecode},
		{"a compressed value", []byte{0x01, 0x02, 0x03}, nil, false, ReasonCacheDecode},
		{"an array", jspack.Pack([]any{float64(1)}), nil, false, ReasonCacheDecode},
		{"empty", []byte{}, nil, false, ReasonCacheDecode},
		{"notFound marker", entry("id", float64(42), "notFound", true, "cachedAt", created), nil, false, ReasonCacheNotFound},
		{"debounce marker", entry("id", float64(42), "debounce", true), nil, false, ReasonCacheDebounce},
		{"another id", entry("id", float64(43), "username", "someone"), nil, false, ReasonCacheID},
		{"a string id", entry("id", "42", "username", "someone"), nil, false, ReasonCacheID},
		{"no id", entry("username", "someone"), nil, false, ReasonCacheID},
		{"NaN", entry("id", float64(42), "x", math.NaN()), nil, false, ReasonValue},
		// {id: 42, x: <timestamp 1000 ns past the epoch>} (timestamp 96: msgpackr writes milliseconds only).
		{"a sub-millisecond Date", []byte{0x82, 0xa2, 'i', 'd', 0x2a, 0xa1, 'x', 0xc7, 0x0c, 0xff, 0, 0, 0x03, 0xe8, 0, 0, 0, 0, 0, 0, 0, 0}, nil, false, ReasonValue},
		{"a __proto__ member", entry("id", float64(42), "x", jspack.O("__proto__", float64(1))), nil, false, ReasonValue},
		// {id: 42, x: <int64 5>}: msgpackr reads an int64 as a BigInt.
		{"a BigInt", []byte{0x82, 0xa2, 'i', 'd', 0x2a, 0xa1, 'x', 0xd3, 0, 0, 0, 0, 0, 0, 0, 5}, nil, false, ReasonValue},
	} {
		r := testkit.NewRedis()
		if c.value != nil {
			r.SetString("ns:packed:caches:user-creator:42", c.value)
		}
		r.Err = c.err
		_, err := Serve(context.Background(), deps(r), Request{ID: 42, ShowcaseMayBeLive: c.window})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if c.window && r.Calls != 0 {
			t.Errorf("%s: %d reads, want 0", c.name, r.Calls)
		}
	}
}

// Falsy markers are data: `notFound: false` and `debounce: 0` do not hand back (JS truthiness).
func TestServeFalsyMarkersAreData(t *testing.T) {
	r := testkit.NewRedis()
	r.SetString("ns:packed:caches:user-creator:42", entry("id", float64(42), "notFound", false, "debounce", float64(0)))
	if _, err := Serve(context.Background(), deps(r), Request{ID: 42}); err != nil {
		t.Fatalf("%v, want an answer", err)
	}
}
