package sitechrome

import (
	"context"
	"errors"
	"math"
	"testing"

	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

const nowMS = int64(1_798_038_000_000) // 2026-12-23T15:00:00Z

func packed(t *testing.T, v any) []byte {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func reason(err error) string {
	var fe *fallback.Error
	if errors.As(err, &fe) {
		return fe.Reason
	}
	return ""
}

// The keys are the app's (REDIS_KEYS.LIVE_NOW, REDIS_KEYS.SITE_STATUS), read under the prefix.
func TestKeys(t *testing.T) {
	if LiveNowKey != "live-now" || SiteStatusKey != "site-status" || SiteStatusStaleMS != 600_000 {
		t.Fatalf("keys %q %q, stale %d", LiveNowKey, SiteStatusKey, SiteStatusStaleMS)
	}
	rdb := testkit.NewRedis()
	rdb.SetString("preview:live-now", []byte("true"))
	rdb.SetString("live-now", []byte("false"))
	d := &Deps{Redis: rdb, Prefix: "preview:"}
	if v, err := LiveNow(context.Background(), d); err != nil || !v {
		t.Fatalf("prefixed live-now = %v, %v; want true (the prefixed key)", v, err)
	}
}

// getLiveNow is `=== 'true'`: only that exact string is true; a missing key is false.
func TestLiveNow(t *testing.T) {
	for _, c := range []struct {
		val  *string
		want bool
	}{
		{ptr("true"), true}, {ptr("false"), false}, {ptr("TRUE"), false}, {ptr(" true"), false}, {ptr(""), false}, {nil, false},
	} {
		rdb := testkit.NewRedis()
		if c.val != nil {
			rdb.SetString(LiveNowKey, []byte(*c.val))
		}
		got, err := LiveNow(context.Background(), &Deps{Redis: rdb})
		if err != nil || got != c.want {
			t.Errorf("%v: %v, %v; want %v", c.val, got, err, c.want)
		}
	}
	rdb := testkit.NewRedis()
	rdb.Err = errors.New("down")
	if _, err := LiveNow(context.Background(), &Deps{Redis: rdb}); reason(err) != ReasonLiveNowRead {
		t.Errorf("a failed read: %v, want %s", err, ReasonLiveNowRead)
	}
}

func ptr(s string) *string { return &s }

// currentDot over each value shape the writer writes, and each it does not (handed back).
func TestCurrentDot(t *testing.T) {
	fresh := float64(nowMS - 1000)
	cases := []struct {
		name   string
		value  any
		want   any
		reason string // "" = answered
	}{
		{"red, fresh", map[string]any{"dot": "red", "checkedAt": fresh}, "red", ""},
		{"yellow, fresh, int stamp", map[string]any{"dot": "yellow", "checkedAt": nowMS - 1000}, "yellow", ""},
		{"yellow, uint stamp", map[string]any{"dot": "yellow", "checkedAt": uint64(nowMS - 1000)}, "yellow", ""},
		{"null dot", map[string]any{"dot": nil, "checkedAt": fresh}, nil, ""},
		{"at the edge", map[string]any{"dot": "red", "checkedAt": nowMS - SiteStatusStaleMS}, "red", ""},
		{"a millisecond past", map[string]any{"dot": "red", "checkedAt": nowMS - SiteStatusStaleMS - 1}, nil, ""},
		{"a stamp in the future", map[string]any{"dot": "red", "checkedAt": nowMS + 60_000}, "red", ""},
		{"an unknown dot, stale: checked before staleness", map[string]any{"dot": "green", "checkedAt": 0}, nil, ReasonSiteStatusValue},
		{"no dot", map[string]any{"checkedAt": fresh}, nil, ReasonSiteStatusValue},
		{"an unknown dot", map[string]any{"dot": "green", "checkedAt": fresh}, nil, ReasonSiteStatusValue},
		{"a dot that is a number", map[string]any{"dot": 1, "checkedAt": fresh}, nil, ReasonSiteStatusValue},
		{"no checkedAt", map[string]any{"dot": "red"}, nil, ReasonSiteStatusValue},
		{"a string checkedAt", map[string]any{"dot": "red", "checkedAt": "1798037999000"}, nil, ReasonSiteStatusValue},
		{"a NaN checkedAt", map[string]any{"dot": "red", "checkedAt": math.NaN()}, nil, ReasonSiteStatusValue},
		{"an infinite checkedAt", map[string]any{"dot": "red", "checkedAt": math.Inf(-1)}, nil, ReasonSiteStatusValue},
		{"not a map", []any{"red"}, nil, ReasonSiteStatusValue},
		{"a bare null", nil, nil, ReasonSiteStatusValue},
	}
	for _, c := range cases {
		got, err := CurrentDot(packed(t, c.value), nowMS)
		if c.reason != "" {
			if reason(err) != c.reason {
				t.Errorf("%s: %v, %v; want handed back %s", c.name, got, err, c.reason)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Errorf("%s: %v, %v; want %v", c.name, got, err, c.want)
		}
	}
	if _, err := CurrentDot([]byte{0xc1}, nowMS); reason(err) != ReasonSiteStatusValue {
		t.Errorf("not msgpack: %v, want %s", err, ReasonSiteStatusValue)
	}
}

// SiteStatus: a missing key is `{ dot: null }`; a failed read is handed back; the answer is `{ dot }`.
func TestSiteStatus(t *testing.T) {
	rdb := testkit.NewRedis()
	got, err := SiteStatus(context.Background(), &Deps{Redis: rdb}, nowMS)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := superjson.Serialize(got); string(b) != `{"json":{"dot":null}}` {
		t.Errorf("missing key: %s", b)
	}
	rdb.SetString(SiteStatusKey, packed(t, map[string]any{"dot": "yellow", "checkedAt": nowMS}))
	got, err = SiteStatus(context.Background(), &Deps{Redis: rdb}, nowMS)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := superjson.Serialize(got); string(b) != `{"json":{"dot":"yellow"}}` {
		t.Errorf("yellow: %s", b)
	}
	if rdb.Calls != 2 {
		t.Errorf("%d round trips, want one per call", rdb.Calls)
	}
	rdb.Err = errors.New("down")
	if _, err := SiteStatus(context.Background(), &Deps{Redis: rdb}, nowMS); reason(err) != ReasonSiteStatusRead {
		t.Errorf("a failed read: %v, want %s", err, ReasonSiteStatusRead)
	}
}

// Reasons is every reason the package returns.
func TestReasons(t *testing.T) {
	if len(Reasons) != 3 {
		t.Errorf("Reasons %v", Reasons)
	}
}
