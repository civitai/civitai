package modelfeed

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func TestMergeLegsBucket(t *testing.T) {
	for _, c := range []struct {
		n    int
		want string
	}{{2, "2-3"}, {3, "2-3"}, {4, "4-10"}, {10, "4-10"}, {11, "11-50"}, {50, "11-50"}} {
		if got := mergeLegsBucket(c.n); got != c.want {
			t.Errorf("mergeLegsBucket(%d) = %q, want %q", c.n, got, c.want)
		}
	}
}

type mergeLine struct {
	outcome, legs string
	attrs         map[string]any
}

type mergeLines struct{ got []mergeLine }

func (l *mergeLines) log(_ context.Context, outcome, legs string, attrs func() []slog.Attr) {
	m := map[string]any{}
	for _, a := range attrs() {
		m[a.Key] = a.Value.Any()
	}
	l.got = append(l.got, mergeLine{outcome, legs, m})
}

// Distinctive values the line must never carry, in any key.
const (
	logViewerID     = 7346291
	logExcludedUser = 8812734
	logExcludedTag  = 9921357
	logCursor       = "97.25|4412"
	logCursorID     = 4412
)

// mergeLogEnv serves one marked-cursor page whose shape-5 statement fails with fail, as a signed-in
// viewer who hides a user and a tag, and returns the lines written and the statement's args.
func mergeLogEnv(t *testing.T, fail error, viewer *Viewer, baseModels ...string) (*mergeLines, []any) {
	t.Helper()
	e, _, _ := mergeEnv([]any{fail})
	lines := &mergeLines{}
	e.deps.LogMultiBaseMerge = lines.log
	var args []any
	inner := e.db.Routes[0].Rows
	e.db.Routes[0].Rows = func(a []any) (*testkit.Rows, error) {
		args = a
		return inner(a)
	}
	in := mergeInput("s5:" + logCursor)
	if len(baseModels) > 0 {
		in.BaseModels = baseModels
	}
	in.ExcludedUserIDs, in.ExcludedTagIDs = []int{logExcludedUser}, []int{logExcludedTag}
	in.Types, in.CheckpointType, in.Period, in.PeriodMode = []string{"Checkpoint"}, "Trained", "Week", "stats"
	level := browsing.AllLevels | browsing.Blocked
	in.BrowsingLevel = &level
	if viewer == nil {
		viewer = &Viewer{ID: logViewerID}
	}
	if _, err := Serve(t.Context(), e.deps, Request{Input: in, Viewer: viewer}); err != nil {
		t.Fatal(err)
	}
	return lines, args
}

// mergeLineKeys is the whole of a run-failure line: nothing outside it is ever written. Pinned on
// purpose (the lead's rule: no user id, no cursor, no IP); a key added here needs the same review.
var mergeLineKeys = []string{
	"outcome", "phase", "errClass", "pgCode", "elapsedMs", "legs", "baseModels", "types", "checkpointType",
	"browsingLevel", "sort", "period", "periodMode", "inputs", "signedIn",
}

// A statement_timeout writes one line naming the pick and nothing that identifies the viewer.
func TestServeMultiBaseMergeTimeoutLogs(t *testing.T) {
	lines, args := mergeLogEnv(t, timeout57014, nil)
	// Control: the ids reached the statement, so their absence from the line means something.
	for _, want := range []any{logViewerID, logExcludedUser, logExcludedTag, logCursorID} {
		if !strings.Contains(fmt.Sprint(args), fmt.Sprint(want)) {
			t.Fatalf("control: %v never reached the shape-5 statement (args %v)", want, args)
		}
	}
	if len(lines.got) != 1 {
		t.Fatalf("%d lines, want 1", len(lines.got))
	}
	l := lines.got[0]
	keys := make([]string, 0, len(l.attrs))
	for k := range l.attrs {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	want := slices.Sorted(slices.Values(mergeLineKeys))
	if !slices.Equal(keys, want) {
		t.Fatalf("keys %v, want exactly %v", keys, want)
	}
	for k, v := range map[string]any{"outcome": "timeout", "phase": "query", "pgCode": "57014", "legs": int64(2),
		"sort": SortHot, "signedIn": true, "checkpointType": "Trained", "period": "Week", "periodMode": "stats"} {
		if l.attrs[k] != v {
			t.Errorf("%s = %#v, want %#v", k, l.attrs[k], v)
		}
	}
	if !reflect.DeepEqual(l.attrs["types"], []string{"Checkpoint"}) {
		t.Errorf("types %v", l.attrs["types"])
	}
	if !reflect.DeepEqual(l.attrs["baseModels"], []string{"Pony", "SDXL 1.0"}) {
		t.Errorf("baseModels %v", l.attrs["baseModels"])
	}
	if l.outcome != "timeout" || l.legs != "2-3" {
		t.Errorf("limiter key %q/%q, want timeout/2-3", l.outcome, l.legs)
	}
	inputs, _ := l.attrs["inputs"].([]string)
	if !slices.Contains(inputs, "ExcludedUserIDs") || slices.Contains(inputs, "ViewerID") || slices.Contains(inputs, "Cursor") {
		t.Errorf("inputs %v: want ExcludedUserIDs named, never ViewerID or Cursor", inputs)
	}
	text := fmt.Sprintf("%v", l.attrs)
	for _, leak := range []string{strconv.Itoa(logViewerID), strconv.Itoa(logExcludedUser), strconv.Itoa(logExcludedTag), logCursor, strconv.Itoa(logCursorID), "97.25", "s5:"} {
		if strings.Contains(text, leak) {
			t.Errorf("line carries %q: %s", leak, text)
		}
	}
}

// The lead's rule: the line never says a viewer is a moderator, not by name in inputs and not by the
// Blocked bit a moderator's level keeps.
func TestServeMultiBaseMergeLogHidesModerator(t *testing.T) {
	lines, args := mergeLogEnv(t, timeout57014, &Viewer{ID: logViewerID, IsModerator: true, KeyUser: true})
	if !strings.Contains(fmt.Sprint(args), strconv.Itoa(browsing.AllLevels|browsing.Blocked)) {
		t.Fatalf("control: the moderator's Blocked level never reached the statement (args %v)", args)
	}
	if len(lines.got) != 1 {
		t.Fatalf("%d lines, want 1", len(lines.got))
	}
	l := lines.got[0]
	if l.attrs["browsingLevel"] != int64(browsing.AllLevels) {
		t.Errorf("browsingLevel %v, want %d (Blocked masked)", l.attrs["browsingLevel"], browsing.AllLevels)
	}
	inputs, _ := l.attrs["inputs"].([]string)
	for _, f := range []string{"IsModerator", "KeyUser", "MergeCursor"} {
		if slices.Contains(inputs, f) {
			t.Errorf("inputs %v names %s", inputs, f)
		}
	}
	if _, ok := l.attrs["isModerator"]; ok {
		t.Errorf("line carries isModerator: %v", l.attrs)
	}
}

// A pick outside the base-model table (the input takes any string) is never written as typed.
func TestServeMultiBaseMergeLogsOnlyKnownBaseModels(t *testing.T) {
	lines, _ := mergeLogEnv(t, timeout57014, nil, "Pony", "me@example.com")
	if len(lines.got) != 1 {
		t.Fatalf("%d lines, want 1", len(lines.got))
	}
	if got := lines.got[0].attrs["baseModels"]; !reflect.DeepEqual(got, []string{"Pony", "(other)"}) {
		t.Fatalf("baseModels %v, want [Pony (other)]", got)
	}
}

// Any other error logs its class, never its text; a client that left logs nothing.
func TestServeMultiBaseMergeErrorLogs(t *testing.T) {
	lines, _ := mergeLogEnv(t, errors.New("secret detail 4412"), nil)
	if len(lines.got) != 1 || lines.got[0].attrs["outcome"] != "error" || lines.got[0].attrs["errClass"] == "" {
		t.Fatalf("lines %+v, want one error line with a class", lines.got)
	}
	if text := fmt.Sprint(lines.got[0].attrs); strings.Contains(text, "secret detail") {
		t.Fatalf("line carries the error text: %s", text)
	}

	e, obs, _ := mergeEnv([]any{context.Canceled})
	canceled := &mergeLines{}
	e.deps.LogMultiBaseMerge = canceled.log
	ctx, cancel := context.WithCancel(t.Context())
	inner := e.db.Routes[0].Rows
	e.db.Routes[0].Rows = func(a []any) (*testkit.Rows, error) {
		cancel()
		return inner(a)
	}
	_, _ = Serve(ctx, e.deps, Request{Input: mergeInput("s5:99|3")})
	if len(canceled.got) != 0 {
		t.Fatalf("a canceled request wrote %+v", canceled.got)
	}
	if len(obs.got) == 0 || obs.got[len(obs.got)-1] != "error" {
		t.Fatalf("a canceled request observed %v, want error last", obs.got)
	}
}

// The legs label: n/a before legs exist, the bucket after, and every observed pair is one the metric
// seeds (MultiBaseMergeWithLegs).
func TestServeMultiBaseMergeLegsLabel(t *testing.T) {
	row := []testRow{{id: 10, owner: 9, cursor: "7|10"}}
	for _, c := range []struct {
		name, outcome, legs string
		shape5              []any
		in                  *Input
	}{
		{"rare type", "skipped_rare", "2-3", nil, mergeInput("", "Poses")},
		{"timeout", "timeout", "2-3", []any{timeout57014}, mergeInput("")},
		{"error", "error", "2-3", []any{errors.New("boom")}, mergeInput("")},
	} {
		e, obs, _ := mergeEnv(c.shape5, row, row, row)
		_, _ = Serve(t.Context(), e.deps, Request{Input: c.in})
		// Page 1's pin page (onlyModelIds) observes skipped_input first; the main page is last.
		last := len(obs.got) - 1
		if last < 0 || obs.got[last] != c.outcome || obs.legs[last] != c.legs {
			t.Fatalf("%s: outcomes %v legs %v, want %s/%s last", c.name, obs.got, obs.legs, c.outcome, c.legs)
		}
		for i, o := range obs.got {
			if (obs.legs[i] != MultiBaseMergeLegsNone) != MultiBaseMergeWithLegs(o) {
				t.Fatalf("%s: observed %s/%s, which the metric does not seed", c.name, o, obs.legs[i])
			}
		}
	}
	e, obs, _ := mergeEnv(nil)
	e.deps.MultiBaseMerge = nil
	_, _ = Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
	if !reflect.DeepEqual(obs.legs, []string{"n/a"}) {
		t.Fatalf("flag off: legs %v, want [n/a]", obs.legs)
	}
	e, obs, _ = mergeEnv([]any{[]testRow{{id: 10, owner: 9, cursor: "97|10"}, {id: 11, owner: 9, cursor: "95|11"}, {id: 12, owner: 9, cursor: "90|12"}}})
	_, _ = Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
	if !reflect.DeepEqual(obs.got, []string{"served"}) || !reflect.DeepEqual(obs.legs, []string{"2-3"}) {
		t.Fatalf("served: outcomes %v legs %v, want [served] [2-3]", obs.got, obs.legs)
	}
}

// Every way shape 5 is classed a timeout writes a line: the timeout count and the lines agree.
func TestServeMultiBaseMergeEveryTimeoutLogs(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
	}{
		{"statement_timeout", timeout57014},
		{"backstop deadline", context.DeadlineExceeded},
		{"wrapped deadline", fmt.Errorf("scan: %w", context.DeadlineExceeded)},
	} {
		e, obs, _ := mergeEnv([]any{c.err})
		lines := &mergeLines{}
		e.deps.LogMultiBaseMerge = lines.log
		_, _ = Serve(t.Context(), e.deps, Request{Input: mergeInput("s5:99|3")})
		timeouts := 0
		for _, o := range obs.got {
			if o == "timeout" {
				timeouts++
			}
		}
		if timeouts != 1 || len(lines.got) != 1 || lines.got[0].outcome != "timeout" {
			t.Errorf("%s: %d timeout(s) observed, lines %+v; want 1 and one timeout line", c.name, timeouts, lines.got)
		}
	}
}
