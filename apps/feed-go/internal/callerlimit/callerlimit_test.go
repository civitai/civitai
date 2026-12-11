package callerlimit

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// fixture is testdata/trpc-caller-limit/cases.json: hand-written expectations both this package and the
// app (src/server/trpc/__tests__/caller-rate-limit.feed-go-parity.test.ts) are held to.
type fixture struct {
	Flag                  string                           `json:"flag"`
	Message               string                           `json:"message"`
	KeyPrefix             string                           `json:"keyPrefix"`
	ImageDetailProcedures []string                         `json:"imageDetailProcedures"`
	DefaultLimits         nodeLimits                       `json:"defaultLimits"`
	Script                string                           `json:"script"`
	Modes                 []struct{ Variant, Mode string } `json:"modes"`
	Subjects              []struct {
		Name string `json:"name"`
		Ctx  struct {
			UserID        int    `json:"userId"`
			APIKeyID      int    `json:"apiKeyId"`
			OAuthClientID string `json:"oauthClientId"`
		} `json:"ctx"`
		Subject struct {
			Kind          string `json:"kind"`
			UserID        int    `json:"userId"`
			Bucket        string `json:"bucket"`
			APIKeyID      int    `json:"apiKeyId"`
			OAuthClientID string `json:"oauthClientId"`
		} `json:"subject"`
	} `json:"subjects"`
	Counters []struct {
		Name       string `json:"name"`
		Subject    string `json:"subject"`
		Path       string `json:"path"`
		NowMs      int64  `json:"nowMs"`
		Attachment string `json:"attachment"`
		Counters   []struct {
			Key           string   `json:"key"`
			Group         string   `json:"group"`
			Scope         string   `json:"scope"`
			Max           int      `json:"max"`
			WindowSeconds int      `json:"windowSeconds"`
			WindowEndsAt  int64    `json:"windowEndsAt"`
			Args          []string `json:"args"`
		} `json:"counters"`
	} `json:"counters"`
	Attachments []struct {
		Raw    string      `json:"raw"`
		Limits *nodeLimits `json:"limits"`
	} `json:"attachments"`
}

type nodeWindow struct {
	Max           int `json:"max"`
	WindowSeconds int `json:"windowSeconds"`
}

type nodeLimits map[string]map[string][]nodeWindow

func (n nodeLimits) limits() Limits {
	conv := func(ws []nodeWindow) []Window {
		out := make([]Window, len(ws))
		for i, w := range ws {
			out[i] = Window(w)
		}
		return out
	}
	return Limits{
		General:     GroupLimits{Caller: conv(n["general"]["caller"]), Account: conv(n["general"]["account"])},
		ImageDetail: GroupLimits{Caller: conv(n["image_detail"]["caller"]), Account: conv(n["image_detail"]["account"])},
	}
}

func readFixture(t *testing.T) fixture {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "testdata", "trpc-caller-limit", "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f fixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	// A fixture that decoded to nothing would pass every loop below.
	if len(f.Modes) != 9 || len(f.Subjects) != 3 || len(f.Counters) != 5 || len(f.Attachments) != 25 {
		t.Fatalf("fixture has %d modes, %d subjects, %d counter cases, %d attachments; want 9, 3, 5, 25",
			len(f.Modes), len(f.Subjects), len(f.Counters), len(f.Attachments))
	}
	return f
}

// The flag, message, key prefix, image detail set, default limits and script are the app's.
func TestFixtureConstants(t *testing.T) {
	f := readFixture(t)
	if Flag != f.Flag || Message != f.Message || KeyPrefix != f.KeyPrefix {
		t.Fatalf("flag %q message %q prefix %q; want %q %q %q", Flag, Message, KeyPrefix, f.Flag, f.Message, f.KeyPrefix)
	}
	if Script != f.Script {
		t.Fatalf("Script differs from CALLER_LIMIT_SCRIPT:\n%q\nwant\n%q", Script, f.Script)
	}
	got := make([]string, 0, len(ImageDetailProcedures))
	for p := range ImageDetailProcedures {
		got = append(got, p)
	}
	sort.Strings(got)
	want := append([]string(nil), f.ImageDetailProcedures...)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("image detail procedures %v, want %v", got, want)
	}
	if !reflect.DeepEqual(DefaultLimits, f.DefaultLimits.limits()) {
		t.Fatalf("default limits %+v, want %+v", DefaultLimits, f.DefaultLimits.limits())
	}
}

func TestFixtureModes(t *testing.T) {
	for _, c := range readFixture(t).Modes {
		if got := ModeOfVariant(c.Variant); got != c.Mode {
			t.Errorf("variant %q: %q, want %q", c.Variant, got, c.Mode)
		}
	}
}

func subjectOf(t *testing.T, f fixture, name string) Subject {
	t.Helper()
	for _, s := range f.Subjects {
		if s.Name != name {
			continue
		}
		switch {
		case s.Ctx.OAuthClientID != "":
			return OAuthSubject(s.Ctx.UserID, s.Ctx.APIKeyID, s.Ctx.OAuthClientID)
		case s.Ctx.APIKeyID != 0:
			return APIKeySubject(s.Ctx.UserID, s.Ctx.APIKeyID)
		}
		return SessionSubject(s.Ctx.UserID)
	}
	t.Fatalf("no subject %q", name)
	return Subject{}
}

func TestFixtureSubjects(t *testing.T) {
	f := readFixture(t)
	for _, c := range f.Subjects {
		got := subjectOf(t, f, c.Name)
		want := Subject{Kind: c.Subject.Kind, UserID: c.Subject.UserID, Bucket: c.Subject.Bucket,
			APIKeyID: c.Subject.APIKeyID, OAuthClientID: c.Subject.OAuthClientID}
		if got != want {
			t.Errorf("%s: %+v, want %+v", c.Name, got, want)
		}
	}
}

// Each call's counters (keys, windows, limits, window ends) and script arguments are the app's.
func TestFixtureCounters(t *testing.T) {
	f := readFixture(t)
	for _, c := range f.Counters {
		t.Run(c.Name, func(t *testing.T) {
			limits, ok := ParseAttachment(c.Attachment)
			if !ok {
				t.Fatalf("attachment %q malformed", c.Attachment)
			}
			got := Counters(subjectOf(t, f, c.Subject), c.Path, time.UnixMilli(c.NowMs), limits)
			if len(got) != len(c.Counters) {
				t.Fatalf("%d counters, want %d: %+v", len(got), len(c.Counters), got)
			}
			args := ScriptArgs(got)
			for i, w := range c.Counters {
				g := got[i]
				if g.Key != w.Key || g.Group != w.Group || g.Scope != w.Scope || g.Max != w.Max ||
					g.WindowSeconds != w.WindowSeconds || g.WindowEndsAt != w.WindowEndsAt {
					t.Errorf("counter %d: %+v, want %+v", i, g, w)
				}
				for j, a := range w.Args {
					if args[3*i+j] != a {
						t.Errorf("counter %d arg %d: %v, want %q", i, j, args[3*i+j], a)
					}
				}
			}
		})
	}
}

// An attachment's limits are the app's; a malformed one in any part is ignored whole.
func TestFixtureAttachments(t *testing.T) {
	for _, c := range readFixture(t).Attachments {
		got, ok := ParseAttachment(c.Raw)
		if c.Limits == nil {
			if ok || !reflect.DeepEqual(got, DefaultLimits) {
				t.Errorf("%s: read (%v) as %+v, want malformed and the defaults", c.Raw, ok, got)
			}
			continue
		}
		if !ok || !reflect.DeepEqual(got, c.Limits.limits()) {
			t.Errorf("%s: %v %+v, want %+v", c.Raw, ok, got, c.Limits.limits())
		}
	}
}

// fakeScripts registers the fake store's implementation of Script and RefundScript: the Lua's steps,
// over the fake's strings. (The Lua itself runs against a real Redis Cluster in the integration tier.)
func fakeScripts() {
	testkit.Scripts[Script] = func(r *testkit.Redis, keys []string, args []any) (any, error) { //nolint:unparam // testkit.Scripts' signature
		out := make([]any, len(keys))
		incr := func(i int) int64 {
			v, _ := r.String(keys[i])
			n, _ := strconv.ParseInt(string(v), 10, 64)
			n++
			ttl := r.Expiry(keys[i])
			if n == 1 {
				secs, _ := strconv.Atoi(args[3*i].(string))
				ttl = time.Duration(secs) * time.Second
			}
			r.SetStringTTL(keys[i], []byte(strconv.FormatInt(n, 10)), ttl)
			return n
		}
		over := false
		for i := range keys {
			if args[3*i+2] == "c" {
				n := incr(i)
				limit, _ := strconv.ParseInt(args[3*i+1].(string), 10, 64)
				if n > limit {
					over = true
				}
				out[i] = n
			}
		}
		for i := range keys {
			if args[3*i+2] == "a" {
				if over {
					out[i] = int64(0)
				} else {
					out[i] = incr(i)
				}
			}
		}
		return out, nil
	}
	testkit.Scripts[RefundScript] = func(r *testkit.Redis, keys []string, _ []any) (any, error) { //nolint:unparam // testkit.Scripts' signature
		for _, k := range keys {
			if v, ok := r.String(k); ok {
				n, _ := strconv.ParseInt(string(v), 10, 64)
				r.SetStringTTL(k, []byte(strconv.FormatInt(n-1, 10)), r.Expiry(k))
			}
		}
		return int64(0), nil
	}
}

// 1_800_000_037 s: 37 s into a 60 s window (ends in 23 s), 7 s into a 10 s window (ends in 3 s).
var now = time.UnixMilli(1_800_000_037_000)

func count(r *testkit.Redis, key string) int64 {
	v, _ := r.String(key)
	n, _ := strconv.ParseInt(string(v), 10, 64)
	return n
}

// Limits pairwise distinct and distinct from every default, and windows that cannot coincide.
var small = Limits{
	General:     GroupLimits{Caller: []Window{{Max: 3, WindowSeconds: 60}}, Account: []Window{{Max: 5, WindowSeconds: 60}}},
	ImageDetail: GroupLimits{Caller: []Window{{Max: 2, WindowSeconds: 10}}, Account: []Window{{Max: 4, WindowSeconds: 10}}},
}

// The call at the limit is admitted; the one after it is over, retries when its window ends, and leaves
// the account counter alone. Keys carry the store's prefix.
func TestCountThreshold(t *testing.T) {
	fakeScripts()
	rd := testkit.NewRedis()
	l := &Limiter{Redis: rd, Prefix: "ns:", Now: func() time.Time { return now }}
	s := SessionSubject(41)
	ctx := context.Background()
	const caller = "ns:trpc:caller-limit:{u:41}:session:general:60:30000000"
	const account = "ns:trpc:caller-limit:{u:41}:account:general:60:30000000"
	for i := 1; i <= 3; i++ {
		if v := l.Count(ctx, s, "user.getCreator", ModeEnforce, small); !v.Counted || v.Limited {
			t.Fatalf("call %d: %+v, want counted, not limited", i, v)
		}
	}
	v := l.Count(ctx, s, "user.getCreator", ModeEnforce, small)
	if !v.Counted || !v.Limited || v.RetryAfterSeconds != 23 {
		t.Fatalf("call 4: %+v, want limited, retry 23", v)
	}
	if count(rd, caller) != 4 || count(rd, account) != 3 {
		t.Fatalf("caller %d account %d; want 4 and 3 (the refused call leaves the account alone)", count(rd, caller), count(rd, account))
	}
	if rd.Expiry(caller) != 70*time.Second {
		t.Fatalf("caller TTL %v, want 70s", rd.Expiry(caller))
	}
}

// The account limit is shared by a caller's key and its session: their calls together go over it.
func TestCountAccountShared(t *testing.T) {
	fakeScripts()
	rd := testkit.NewRedis()
	l := &Limiter{Redis: rd, Now: func() time.Time { return now }}
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		l.Count(ctx, APIKeySubject(41, 977), "model.getAll", ModeLog, small)
	}
	l.Count(ctx, SessionSubject(41), "model.getAll", ModeLog, small)
	l.Count(ctx, SessionSubject(41), "model.getAll", ModeLog, small)
	v := l.Count(ctx, SessionSubject(41), "model.getAll", ModeLog, small)
	if !v.Limited || v.RetryAfterSeconds != 23 {
		t.Fatalf("sixth call on the account: %+v, want over the account limit", v)
	}
	if got := count(rd, "trpc:caller-limit:{u:41}:account:general:60:30000000"); got != 6 {
		t.Fatalf("account %d, want 6", got)
	}
}

// An image detail procedure also counts against its own group; its 10 s window's retry is the shorter.
func TestCountImageDetail(t *testing.T) {
	fakeScripts()
	rd := testkit.NewRedis()
	l := &Limiter{Redis: rd, Now: func() time.Time { return now }}
	ctx := context.Background()
	s := APIKeySubject(41, 977)
	l.Count(ctx, s, "image.getGenerationData", ModeEnforce, small)
	l.Count(ctx, s, "image.getGenerationData", ModeEnforce, small)
	v := l.Count(ctx, s, "image.getGenerationData", ModeEnforce, small)
	if !v.Limited || v.RetryAfterSeconds != 3 {
		t.Fatalf("third detail call: %+v, want limited, retry 3", v)
	}
	if got := count(rd, "trpc:caller-limit:{u:41}:key:977:image_detail:10:180000003"); got != 3 {
		t.Fatalf("detail caller %d, want 3", got)
	}
	// A general procedure does not add to the detail group: its 4th general call is over the general
	// caller limit (3) alone, retrying when the 60 s window ends.
	v = l.Count(ctx, s, "image.getInfinite", ModeEnforce, small)
	if !v.Limited || v.RetryAfterSeconds != 23 || count(rd, "trpc:caller-limit:{u:41}:key:977:image_detail:10:180000003") != 3 {
		t.Fatalf("general call after the detail limit: %+v, want over the general limit only", v)
	}
}

// A refund takes back exactly what the count added (the account too when it was added to), and never
// re-creates an expired key.
func TestRefund(t *testing.T) {
	fakeScripts()
	rd := testkit.NewRedis()
	l := &Limiter{Redis: rd, Now: func() time.Time { return now }}
	ctx := context.Background()
	s := SessionSubject(41)
	const caller = "trpc:caller-limit:{u:41}:session:general:60:30000000"
	const account = "trpc:caller-limit:{u:41}:account:general:60:30000000"
	l.Count(ctx, s, "model.getAll", ModeLog, small)
	v := l.Count(ctx, s, "model.getAll", ModeLog, small)
	if err := l.Refund(ctx, v); err != nil {
		t.Fatal(err)
	}
	if count(rd, caller) != 1 || count(rd, account) != 1 {
		t.Fatalf("after a refund: caller %d account %d, want 1 and 1", count(rd, caller), count(rd, account))
	}
	// Over the caller limit: the account was not added to, so it is not taken from.
	for i := 0; i < 3; i++ {
		v = l.Count(ctx, s, "model.getAll", ModeLog, small)
	}
	if !v.Limited {
		t.Fatalf("4th call %+v, want over", v)
	}
	if err := l.Refund(ctx, v); err != nil {
		t.Fatal(err)
	}
	if count(rd, caller) != 3 || count(rd, account) != 3 {
		t.Fatalf("after refunding an over call: caller %d account %d, want 3 and 3", count(rd, caller), count(rd, account))
	}
	rd.DelKey(caller)
	if err := l.Refund(ctx, v); err != nil {
		t.Fatal(err)
	}
	if rd.Has(caller) {
		t.Fatal("a refund re-created an expired key")
	}
	if err := l.Refund(ctx, Verdict{}); err != nil {
		t.Fatalf("refund of nothing: %v", err)
	}
}

// A store failure, a timeout and a reply that is not one total per counter admit the call uncounted.
func TestCountFailsOpen(t *testing.T) {
	fakeScripts()
	ctx := context.Background()
	rd := testkit.NewRedis()
	rd.Err = testkit.ErrDown
	if v := (&Limiter{Redis: rd}).Count(ctx, SessionSubject(41), "model.getAll", ModeEnforce, small); v.Counted || v.Limited || v.Failure != FailureError {
		t.Fatalf("down: %+v, want an error, not limited", v)
	}
	rd = testkit.NewRedis()
	rd.Delay = time.Second
	start := time.Now()
	v := (&Limiter{Redis: rd, EnforceDeadline: 20 * time.Millisecond}).Count(ctx, SessionSubject(41), "model.getAll", ModeEnforce, small)
	if v.Counted || v.Limited || v.Failure != FailureTimeout || time.Since(start) > 500*time.Millisecond {
		t.Fatalf("slow: %+v after %v, want a timeout at the deadline", v, time.Since(start))
	}
	saved := testkit.Scripts[Script]
	testkit.Scripts[Script] = func(*testkit.Redis, []string, []any) (any, error) { return []any{int64(1)}, nil }
	t.Cleanup(func() { testkit.Scripts[Script] = saved })
	if v := (&Limiter{Redis: testkit.NewRedis()}).Count(ctx, SessionSubject(41), "model.getAll", ModeEnforce, small); v.Counted || v.Failure != FailureBadReply {
		t.Fatalf("short reply: %+v, want bad_reply", v)
	}
	testkit.Scripts[Script] = func(*testkit.Redis, []string, []any) (any, error) { return nil, errors.New("NOSCRIPT") }
	if v := (&Limiter{Redis: testkit.NewRedis()}).Count(ctx, SessionSubject(41), "model.getAll", ModeEnforce, small); v.Counted || v.Failure != FailureError {
		t.Fatalf("script error: %+v, want error", v)
	}
}

// Settings: no match is log-only at the defaults; a match reads its key's mode and its attachment's
// limits; a malformed attachment is the defaults, logged once.
func TestSettingsOf(t *testing.T) {
	var buf strings.Builder
	l := &Limiter{Log: slog.New(slog.NewTextHandler(&buf, nil))}
	if got := l.SettingsOf(false, "enforce", `{"limits":{"general":{"caller":[{"max":7,"windowSeconds":30}]}}}`); !reflect.DeepEqual(got, DefaultSettings) {
		t.Fatalf("no match: %+v", got)
	}
	got := l.SettingsOf(true, "enforce-red", `{"limits":{"general":{"caller":[{"max":7,"windowSeconds":30}]}}}`)
	if got.Mode != ModeEnforce || !reflect.DeepEqual(got.Limits.General.Caller, []Window{{Max: 7, WindowSeconds: 30}}) {
		t.Fatalf("enforce-red: %+v", got)
	}
	for i := 0; i < 2; i++ {
		if got := l.SettingsOf(true, "off", "{bad"); got.Mode != ModeOff || !reflect.DeepEqual(got.Limits, DefaultLimits) {
			t.Fatalf("off with a bad attachment: %+v", got)
		}
	}
	if n := strings.Count(buf.String(), "Malformed trpc-caller-rate-limit variant attachment"); n != 1 {
		t.Fatalf("malformed attachment logged %d times, want once:\n%s", n, buf.String())
	}
}

// The first call over a limit in a window logs once, with ids only.
func TestCountLogsTheCrossingOnce(t *testing.T) {
	fakeScripts()
	var buf strings.Builder
	l := &Limiter{Redis: testkit.NewRedis(), Now: func() time.Time { return now }, Log: slog.New(slog.NewTextHandler(&buf, nil))}
	s := OAuthSubject(41, 978, "client-x9")
	for i := 0; i < 6; i++ {
		l.Count(context.Background(), s, "model.getAll", ModeLog, small)
	}
	out := buf.String()
	if n := strings.Count(out, "oauth over the general caller limit (log)"); n != 1 {
		t.Fatalf("logged %d crossings, want 1:\n%s", n, out)
	}
	for _, want := range []string{"userId=41", "apiKeyId=978", "oauthClientId=client-x9", "limit=3", "windowSeconds=60", "path=model.getAll"} {
		if !strings.Contains(out, want) {
			t.Errorf("log line lacks %s:\n%s", want, out)
		}
	}
}
