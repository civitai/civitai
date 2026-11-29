package beacon

import (
	"context"
	"errors"
	"reflect"
	"sync/atomic"
	"testing"

	"github.com/civitai/civitai/apps/beacon-go/internal/auth"
	"github.com/civitai/civitai/apps/beacon-go/internal/fallback"
)

// hotLeadStub is a HotLeadReader that records what it was asked.
type hotLeadStub struct {
	on    bool
	err   error
	calls []hotLeadCall
}

type hotLeadCall struct {
	entityID string
	ctx      map[string]string
}

func (s *hotLeadStub) Enabled(_ context.Context, entityID string, evalCtx map[string]string) (bool, error) {
	s.calls = append(s.calls, hotLeadCall{entityID, evalCtx})
	return s.on, s.err
}

// sessionUser is a session user read the way the resolver reads one (auth.SessionUserFrom), so its
// Flipt target is the one a real request carries.
func sessionUser(t *testing.T, id int, m map[string]any) *auth.SessionUser {
	t.Helper()
	m["id"] = float64(id)
	u, err := auth.SessionUserFrom(id, m)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

const hotLeadBody = `[{"kind":"feed","data":{"event":"load","sessionKey":"s","feed":"models","page":"/models"}},` +
	`{"kind":"feed","data":{"event":"click","sessionKey":"s","feed":"models","page":"/models","entityId":12}}]`

// With the evaluation on, a signed-in viewer's sampled rows carry the viewer's id, tier and the
// flag's answer, written by hand from buildFeedEventRow: the flag is asked ONCE per batch (getViewer
// is memoized per batch), with entity id String(user.id) and buildFliptContext(user) as Node builds
// it, deploymentId included.
func TestTrackBatchFeedHotLeadRows(t *testing.T) {
	for _, on := range []bool{true, false} {
		calls := &atomic.Int32{}
		u := sessionUser(t, 4101, map[string]any{"tier": "gold", "isModerator": true, "onboarding": 17.0})
		e := feedRowsEngine(calls, u, true)
		stub := &hotLeadStub{on: on}
		e.FeedHotLead, e.FliptDeploymentID = stub, "dep-example"
		out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(hotLeadBody, nil))
		if err != nil {
			t.Fatalf("on=%v: %v", on, err)
		}
		lead := "false"
		if on {
			lead = "true"
		}
		want := []string{
			`{"time":"2026-05-28 07:07:03.987","event":"load","userId":4101,"memberType":"gold","sessionKey":"s","feed":"models","page":"/models","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":` + lead + `}`,
			`{"time":"2026-05-28 07:07:03.987","event":"click","userId":4101,"memberType":"gold","sessionKey":"s","feed":"models","page":"/models","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":12,"position":0,"seenIds":[],"personalHotLead":` + lead + `}`,
		}
		if got := feedRowsWrites(t, out.Writes); !reflect.DeepEqual(got, want) {
			t.Fatalf("on=%v rows\n got  %v\n want %v", on, got, want)
		}
		wantCall := hotLeadCall{"4101", map[string]string{"userId": "4101", "isModerator": "true", "tier": "gold", "isLoggedIn": "true",
			"isMember": "true", "isEarlyAdopter": "false", "appBuilderApproved": "false", "isInCreatorProgram": "true", "deploymentId": "dep-example"}}
		if !reflect.DeepEqual(stub.calls, []hotLeadCall{wantCall}) {
			t.Fatalf("on=%v: asked %+v, want once %+v", on, stub.calls, wantCall)
		}
		if out.Sinks != (Sinks{Feed: true, FeedRows: true, FeedRowsSignedIn: true}) || SinksLabel(out.Sinks) != "feed-rows" {
			t.Fatalf("sinks %+v", out.Sinks)
		}
	}
}

// A session user with no tier: memberType is the literal 'undefined' (`tier ?? 'undefined'`) while the
// Flipt context's tier is 'free' (`tier ?? 'free'`).
func TestTrackBatchFeedHotLeadNoTier(t *testing.T) {
	calls := &atomic.Int32{}
	e := feedRowsEngine(calls, sessionUser(t, 4102, map[string]any{}), true)
	stub := &hotLeadStub{on: true}
	e.FeedHotLead, e.FliptDeploymentID = stub, "dep-example"
	out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(`[{"kind":"feed","data":{"event":"load","sessionKey":"s","feed":"images","page":"/images"}}]`, nil))
	if err != nil {
		t.Fatal(err)
	}
	want := `{"time":"2026-05-28 07:07:03.987","event":"load","userId":4102,"memberType":"undefined","sessionKey":"s","feed":"images","page":"/images","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":true}`
	if got := feedRowsWrites(t, out.Writes); len(got) != 1 || got[0] != want {
		t.Fatalf("rows %v, want %s", got, want)
	}
	if len(stub.calls) != 1 || stub.calls[0].ctx["tier"] != "free" || stub.calls[0].ctx["isMember"] != "false" {
		t.Fatalf("asked %+v", stub.calls)
	}
}

// Every way the evaluation could differ from Node's falls back with its own reason, and none of them
// writes a row: the switch off (as before it existed), a doubtful session property, a user not read
// from a session, no deployment id here, and each failed read.
func TestTrackBatchFeedHotLeadFallbacks(t *testing.T) {
	good := func() *auth.SessionUser { return sessionUser(t, 4103, map[string]any{"tier": "gold"}) }
	cases := []struct {
		name   string
		user   *auth.SessionUser
		reader *hotLeadStub
		dep    string
		reason string
		asked  int
	}{
		{"switch off", good(), nil, "dep-example", ReasonTrackFeedHotLead, 0},
		{"a string isModerator", sessionUser(t, 4104, map[string]any{"isModerator": "false"}), &hotLeadStub{on: true}, "dep-example", ReasonTrackFeedHotLeadContext, 0},
		{"a numeric appBuilderApproved", sessionUser(t, 4105, map[string]any{"appBuilderApproved": 1.0}), &hotLeadStub{on: true}, "dep-example", ReasonTrackFeedHotLeadContext, 0},
		{"a user not read from a session", &auth.SessionUser{ID: 4106, Tier: "gold", TierSet: true}, &hotLeadStub{on: true}, "dep-example", ReasonTrackFeedHotLeadContext, 0},
		{"no deployment id", good(), &hotLeadStub{on: true}, "", ReasonTrackFeedHotLeadDeployment, 0},
		{"flipt failed", good(), &hotLeadStub{err: errors.New("flipt: personal-hot-lead: http 503")}, "dep-example", ReasonTrackFeedHotLeadUnknown, 1},
	}
	for _, c := range cases {
		calls := &atomic.Int32{}
		e := feedRowsEngine(calls, c.user, true)
		if c.reader != nil {
			e.FeedHotLead = c.reader
		}
		e.FliptDeploymentID = c.dep
		out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(hotLeadBody, nil))
		if got := fallback.Reason(err); got != c.reason || len(out.Writes) != 0 {
			t.Errorf("%s: reason %q (%v), %d writes; want %q and none", c.name, got, err, len(out.Writes), c.reason)
		}
		asked := 0
		if c.reader != nil {
			asked = len(c.reader.calls)
		}
		if asked != c.asked {
			t.Errorf("%s: asked %d times, want %d", c.name, asked, c.asked)
		}
	}
}

// The evaluation never runs for a batch that does not need it: a signed-out viewer's rows stay null
// without a read, and an unsampled session's feed events never reach the viewer.
func TestTrackBatchFeedHotLeadNotAsked(t *testing.T) {
	calls := &atomic.Int32{}
	e := feedRowsEngine(calls, nil, false)
	stub := &hotLeadStub{on: true}
	e.FeedHotLead, e.FliptDeploymentID = stub, "dep-example"
	out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(hotLeadBody, nil))
	if err != nil || len(feedRowsWrites(t, out.Writes)) != 2 || len(stub.calls) != 0 {
		t.Fatalf("signed out: %v, %d rows, asked %d", err, len(out.Writes), len(stub.calls))
	}
	e = feedRowsEngine(calls, sessionUser(t, 4107, map[string]any{}), true)
	e.FeedHotLead, e.FliptDeploymentID = stub, "dep-example"
	e.FeedSampleRate = rate(0)
	if out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(hotLeadBody, nil)); err != nil || len(out.Writes) != 0 || len(stub.calls) != 0 {
		t.Fatalf("unsampled: %v, %d writes, asked %d", err, len(out.Writes), len(stub.calls))
	}
}

// The two switches are split: BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD (Engine.FeedHotLead) only
// evaluates, and serve mode writes a signed-in viewer's rows only with the signed-in feed rows sink
// on (Sinks.FeedRowsSignedIn, BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS_SIGNED_IN). Every combination,
// in serve (Compute with the serve sinks) and in the shadow comparison (ComputeShadow, AllSinks):
//   - serve, signed-in sink off: falls back (track-feed-signed-in) whatever the evaluation, and never
//     reads the flag;
//   - serve, signed-in sink on, evaluation on: writes the rows, flag read once;
//   - shadow, evaluation on: computes the rows (for the comparison), flag read once, whatever the
//     serve sinks;
//   - shadow, evaluation off: falls back (track-feed-hot-lead), as before the switch existed.
func TestTrackBatchFeedSignedInSwitchSplit(t *testing.T) {
	const wantTrue = `{"time":"2026-05-28 07:07:03.987","event":"load","userId":4108,"memberType":"silver","sessionKey":"s","feed":"models","page":"/models","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":true}`
	const body = `[{"kind":"feed","data":{"event":"load","sessionKey":"s","feed":"models","page":"/models"}}]`
	serveRows := Sinks{Feed: true, FeedRows: true}
	serveSignedIn := Sinks{Feed: true, FeedRows: true, FeedRowsSignedIn: true}
	cases := []struct {
		name      string
		shadow    bool
		sinks     Sinks
		evaluate  bool
		reason    string
		asked     int
		rows      []string
		wantSinks Sinks
	}{
		{"serve, rows sink only, evaluation off", false, serveRows, false, ReasonTrackFeedSignedIn, 0, nil, Sinks{}},
		{"serve, rows sink only, evaluation on", false, serveRows, true, ReasonTrackFeedSignedIn, 0, nil, Sinks{}},
		{"serve, signed-in sink on, evaluation on", false, serveSignedIn, true, "", 1, []string{wantTrue}, serveSignedIn},
		{"shadow, serve sinks off, evaluation on", true, Sinks{}, true, "", 1, []string{wantTrue}, serveSignedIn},
		{"shadow, rows sink only, evaluation on", true, serveRows, true, "", 1, []string{wantTrue}, serveSignedIn},
		{"shadow, evaluation off", true, serveSignedIn, false, ReasonTrackFeedHotLead, 0, nil, Sinks{}},
	}
	for _, c := range cases {
		calls := &atomic.Int32{}
		e := feedRowsEngine(calls, sessionUser(t, 4108, map[string]any{"tier": "silver"}), true)
		e.TrackBatchSinks, e.FliptDeploymentID = c.sinks, "dep-example"
		stub := &hotLeadStub{on: true}
		if c.evaluate {
			e.FeedHotLead = stub
		}
		compute := e.Compute
		if c.shadow {
			compute = e.ComputeShadow
		}
		out, err := compute(context.Background(), EndpointTrackBatch, batchReq(body, nil))
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		if got := feedRowsWrites(t, out.Writes); !reflect.DeepEqual(got, c.rows) || len(out.Writes) != len(c.rows) {
			t.Errorf("%s: rows %v, want %v", c.name, got, c.rows)
		}
		if len(stub.calls) != c.asked {
			t.Errorf("%s: flag read %d times, want %d", c.name, len(stub.calls), c.asked)
		}
		if out.Sinks != c.wantSinks {
			t.Errorf("%s: sinks %+v, want %+v", c.name, out.Sinks, c.wantSinks)
		}
	}
}

// The signed-in sink never changes a signed-out viewer's batch: with it off, the rows sink alone
// still writes that viewer's rows (personalHotLead null) and never reads the flag.
func TestTrackBatchFeedSignedInSinkSignedOut(t *testing.T) {
	calls := &atomic.Int32{}
	e := feedRowsEngine(calls, nil, false)
	e.TrackBatchSinks = Sinks{Feed: true, FeedRows: true}
	stub := &hotLeadStub{on: true}
	e.FeedHotLead, e.FliptDeploymentID = stub, "dep-example"
	out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(`[{"kind":"feed","data":{"event":"load","sessionKey":"s","feed":"models","page":"/models"}}]`, nil))
	want := `{"time":"2026-05-28 07:07:03.987","event":"load","userId":0,"memberType":"undefined","sessionKey":"s","feed":"models","page":"/models","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`
	if got := feedRowsWrites(t, out.Writes); err != nil || len(got) != 1 || got[0] != want || len(stub.calls) != 0 {
		t.Fatalf("%v rows %v asked %d", err, got, len(stub.calls))
	}
	if out.Sinks != (Sinks{Feed: true, FeedRows: true}) {
		t.Fatalf("sinks %+v", out.Sinks)
	}
}
