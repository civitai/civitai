package v1models

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT (Config.TrainingDataDriftOmit): on a public request whose
// fallback the route answers with the hand-back-off 503, a body with a Training Data candidate whose
// rules nothing vouches for is answered with every Training Data file left out, instead of the
// `v1-models-training-data-drift` fallback. This is the CSAM-restriction leg of the listing, so the
// property pinned here is that the omit path emits no Training Data file whatever the published rules
// read, and reads no row (it is decided by no rule). Red before the change: every drift case below
// fell back.

// driftOmitKey is the published rule sets' hash under the prefix the tests use.
const driftOmitKey = "t:" + KeyTrainingDataRulesLive

// anotherRules is a rule set id that is not this build's (a release that changed the statement).
const anotherRules = "0000000000000000000000000000000000000000000000000000000000000000;rules=1"

// rulesState is one state of the Node app's published Training Data rules
// (`feed-go:training-data-rules-live`) as TrainingDataRules reads it.
type rulesState struct {
	name   string
	fields map[string]string // the hash's fields (nil: no key)
	err    error             // the read fails
	nilRef bool              // no TrainingDataRules at all (nothing configured to read)
	vouch  bool              // TrainingDataRules.Vouched's answer: only exactly this build's rules
}

var driftRulesStates = []rulesState{
	{name: "matching (exactly this build's)", fields: map[string]string{TrainingDataSQLHash: "1"}, vouch: true},
	{name: "mismatched (another build's)", fields: map[string]string{anotherRules: "1"}},
	{name: "missing key (no build has published)"},
	{name: "multiple ids (a rollout: this build's and another)", fields: map[string]string{TrainingDataSQLHash: "1", anotherRules: "1"}},
	{name: "unreadable cache (the read fails)", fields: map[string]string{TrainingDataSQLHash: "1"}, err: errors.New("cache down")},
	{name: "no rules reader configured", nilRef: true},
}

// rules is s as a TrainingDataRules over its own cache, and that cache (nil with nilRef).
func (s rulesState) rules() (*TrainingDataRules, *testkit.Redis) {
	if s.nilRef {
		return nil, nil
	}
	cache := testkit.NewRedis()
	if s.fields != nil {
		cache.SetHash(driftOmitKey, s.fields)
	}
	cache.Err = s.err
	return &TrainingDataRules{Redis: cache, Prefix: "t:"}, cache
}

// The Training Data files of the omit world: both rows clean (restricted false, scan Success, rated
// PG, fully rated), so the rules list both on any host. A path that listed by the rules would show
// them; only leaving every Training Data file out shows none.
const (
	tdListableA = 7002
	tdListableB = 7003
)

// omitWorld is one model (5001), one version (6001) with a Model file (7001) and two Training Data
// files the rules would list (7002, 7003).
func omitWorld() *testWorld {
	w := newTestWorld()
	w.entries[KeyFilesForVersion+":6001"] = append(meta("modelVersionId", int64(6001), "files", []any{
		meta("id", int64(7001), "name", "a.safetensors", "type", "Model", "visibility", "Public", "modelVersionId", int64(6001),
			"hashes", []any{}, "metadata", meta("format", "SafeTensor")),
		meta("id", int64(tdListableA), "name", "dataset-a.zip", "type", trainingDataType, "visibility", "Public", "modelVersionId", int64(6001),
			"hashes", []any{}, "metadata", meta("nsfwLevel", float64(1), "fullyRated", true)),
		meta("id", int64(tdListableB), "name", "dataset-b.zip", "type", trainingDataType, "visibility", "Public", "modelVersionId", int64(6001),
			"hashes", []any{}, "metadata", meta("nsfwLevel", float64(1), "fullyRated", true)),
	}), superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)})
	w.tdRows = []map[string]any{tdRow(tdListableA, false), tdRow(tdListableB, false)}
	return w
}

// omitServe answers the public request (list or `[id]`) over w with the switch, the hand-back-off
// mark and the published rules given. Serving: a public request, so no statement-hash header is read.
func omitServe(t *testing.T, w *testWorld, list, omit, handBackOff, serving bool, rules *TrainingDataRules) (*Answer, error) {
	t.Helper()
	d := w.deps(t)
	d.Config.TrainingDataDriftOmit = omit
	if list {
		return ServeList(context.Background(), d, d.Sources, ListRequest{
			Query: "limit=5", Path: "/api/v1/models", Host: greenHost, Rules: rules, Serving: serving, HandBackOff: handBackOff,
		})
	}
	return ServeDetail(context.Background(), d, DetailRequest{ID: "5001", Host: greenHost, Rules: rules, Serving: serving, HandBackOff: handBackOff})
}

// trainingDataFilesIn walks a served body as the routes write it (`[id]`: the model; the list:
// `items`) and returns every file entry of every version whose `type` is "Training Data", and every
// file id seen. It reads the structure, not the text, so a file under another key order or spelling
// of the rest of the body is still found.
func trainingDataFilesIn(t *testing.T, body []byte) (td []map[string]any, ids []float64) {
	t.Helper()
	var root map[string]any
	if err := json.Unmarshal(body, &root); err != nil {
		t.Fatalf("body is not JSON: %v\n%s", err, body)
	}
	models := []any{root}
	if items, ok := root["items"].([]any); ok {
		models = items
	}
	for _, m := range models {
		mo, _ := m.(map[string]any)
		versions, _ := mo["modelVersions"].([]any)
		for _, v := range versions {
			vo, _ := v.(map[string]any)
			files, _ := vo["files"].([]any)
			for _, f := range files {
				fo, _ := f.(map[string]any)
				id, _ := fo["id"].(float64)
				ids = append(ids, id)
				if fo["type"] == trainingDataType {
					td = append(td, fo)
				}
			}
		}
	}
	return td, ids
}

// assertNoTrainingData fails unless body lists no Training Data file: none by structure, none of the
// world's dataset ids, and not the type's text anywhere; the Model file is still listed (the rest of
// the answer was served).
func assertNoTrainingData(t *testing.T, what string, body []byte) {
	t.Helper()
	td, ids := trainingDataFilesIn(t, body)
	if len(td) != 0 {
		t.Errorf("%s: %d Training Data file(s) listed: %v", what, len(td), td)
	}
	for _, id := range ids {
		if id == tdListableA || id == tdListableB {
			t.Errorf("%s: dataset file %v listed", what, id)
		}
	}
	if strings.Contains(string(body), trainingDataType) || strings.Contains(string(body), "dataset-") {
		t.Errorf("%s: the body names a Training Data file: %s", what, body)
	}
	if !slices.Contains(ids, 7001) {
		t.Errorf("%s: files listed %v, want the Model file 7001 among them", what, ids)
	}
}

// Every rules state, both routes, the switch on, a hand-back-off public request: the omit path emits
// no Training Data file in any state it is taken in, and reads no row. Exactly this build's rules
// (the matching state) is not a drift: the listing runs by those rules, which list both clean
// datasets here (the positive control: the walk does see a Training Data file when one is served).
func TestTrainingDataDriftOmitEveryRulesState(t *testing.T) {
	for _, list := range []bool{false, true} {
		for _, s := range driftRulesStates {
			w := omitWorld()
			rules, cache := s.rules()
			ans, err := omitServe(t, w, list, true, true, true, rules)
			if err != nil {
				t.Fatalf("list %v, %s: %v (%s)", list, s.name, err, fallback.Reason(err))
			}
			body, err := superjson.Plain(ans.Body)
			if err != nil {
				t.Fatal(err)
			}
			if cache != nil && cache.Calls != 1 {
				t.Errorf("list %v, %s: %d reads of the published rules, want 1", list, s.name, cache.Calls)
			}
			if s.vouch {
				td, _ := trainingDataFilesIn(t, body)
				if ans.TrainingDataOmitted || len(td) != 2 || len(w.tdCandidates) != 1 {
					t.Errorf("list %v, %s: omitted=%v, %d datasets listed, reads %v; want the rules' listing (2 datasets, 1 read)",
						list, s.name, ans.TrainingDataOmitted, len(td), w.tdCandidates)
				}
				continue
			}
			if !ans.TrainingDataOmitted {
				t.Errorf("list %v, %s: not marked TrainingDataOmitted", list, s.name)
			}
			if len(w.tdCandidates) != 0 {
				t.Errorf("list %v, %s: the Training Data rows were read (%v): the omit path is decided by no rule", list, s.name, w.tdCandidates)
			}
			assertNoTrainingData(t, s.name, body)
		}
	}
}

// Under the matching rules the listing is the rules', never the omit path: a dataset they refuse is
// left out by them (and the answer is not marked omitted), the one they list is listed.
func TestTrainingDataDriftOmitMatchingRulesListByTheRules(t *testing.T) {
	for _, list := range []bool{false, true} {
		w := omitWorld()
		w.tdRows = []map[string]any{tdRow(tdListableA, true), tdRow(tdListableB, false)}
		rules, _ := driftRulesStates[0].rules()
		ans, err := omitServe(t, w, list, true, true, true, rules)
		if err != nil {
			t.Fatalf("list %v: %v", list, err)
		}
		body, _ := superjson.Plain(ans.Body)
		td, _ := trainingDataFilesIn(t, body)
		if ans.TrainingDataOmitted || len(td) != 1 || td[0]["id"] != float64(tdListableB) {
			t.Errorf("list %v: omitted=%v datasets %v, want 7003 alone by the rules", list, ans.TrainingDataOmitted, td)
		}
	}
}

// The switch, the hand-back-off mark and a public request are each required: without any one of them
// a drift still falls back (`v1-models-training-data-drift`), before any row is read, exactly as
// before the switch existed. A route that hands back to the Node app (no hand-back-off) keeps the
// fallback, so Node answers by its own rules.
func TestTrainingDataDriftOmitOnlyWithTheSwitchOnAHandBackOffPublicRequest(t *testing.T) {
	mismatched, _ := driftRulesStates[1].rules()
	for _, list := range []bool{false, true} {
		for _, c := range []struct {
			name                       string
			omit, handBackOff, serving bool
			omitted                    bool
		}{
			{"all three", true, true, true, true},
			{"switch off", false, true, true, false},
			{"a route that hands back to the app", true, false, true, false},
			{"a shadow sample", true, true, false, false},
			{"none", false, false, false, false},
		} {
			w := omitWorld()
			ans, err := omitServe(t, w, list, c.omit, c.handBackOff, c.serving, mismatched)
			if len(w.tdCandidates) != 0 {
				t.Errorf("list %v, %s: Training Data rows read %v", list, c.name, w.tdCandidates)
			}
			if !c.omitted {
				if fallback.Reason(err) != "v1-models-training-data-drift" {
					t.Errorf("list %v, %s: %v (%s), want the drift fallback", list, c.name, err, fallback.Reason(err))
				}
				continue
			}
			if err != nil || !ans.TrainingDataOmitted {
				t.Fatalf("list %v, %s: %v, want an omitted answer", list, c.name, err)
			}
			body, _ := superjson.Plain(ans.Body)
			assertNoTrainingData(t, c.name, body)
		}
	}
}

// Everything but the Training Data files is the answer Go gives with those files absent: the omitted
// body is byte-identical to the one the same world answers when the rules are vouched and refuse every
// dataset (Node's refused shape, held to Node's bytes by the golden detail-training-data-all-refused),
// on both routes. A body with no Training Data candidate is unchanged by the switch and reads nothing.
func TestTrainingDataDriftOmitIsTheAllRefusedAnswer(t *testing.T) {
	for _, list := range []bool{false, true} {
		mismatched, _ := driftRulesStates[1].rules()
		omitted, err := omitServe(t, omitWorld(), list, true, true, true, mismatched)
		if err != nil {
			t.Fatal(err)
		}
		w := omitWorld()
		w.tdRows = []map[string]any{tdRow(tdListableA, true), tdRow(tdListableB, nil)}
		vouched, _ := driftRulesStates[0].rules()
		refused, err := omitServe(t, w, list, true, true, true, vouched)
		if err != nil {
			t.Fatal(err)
		}
		got, _ := superjson.Plain(omitted.Body)
		want, _ := superjson.Plain(refused.Body)
		if string(got) != string(want) {
			t.Errorf("list %v: the omitted body is not the all-refused one:\n omitted %s\n refused %s", list, got, want)
		}
		if refused.TrainingDataOmitted || !omitted.TrainingDataOmitted {
			t.Errorf("list %v: marks omitted=%v refused=%v", list, omitted.TrainingDataOmitted, refused.TrainingDataOmitted)
		}

		// No candidate: nothing to decide, the body as the switch off answers it, the rules unread.
		plain := newTestWorld()
		r, cache := driftRulesStates[1].rules()
		on, err := omitServe(t, plain, list, true, true, true, r)
		if err != nil {
			t.Fatal(err)
		}
		off, err := omitServe(t, newTestWorld(), list, false, false, true, nil)
		if err != nil {
			t.Fatal(err)
		}
		a, _ := superjson.Plain(on.Body)
		b, _ := superjson.Plain(off.Body)
		if string(a) != string(b) || on.TrainingDataOmitted || cache.Calls != 0 {
			t.Errorf("list %v, no candidate: omitted=%v rules reads %d, body differs %v", list, on.TrainingDataOmitted, cache.Calls, string(a) != string(b))
		}
	}
}

// omitTrainingData's predicate leaves out every file whose type is the text "Training Data" (the test
// trainingDataListing picks its candidates by), whatever its id, a missing or non-numeric one included
// (which the rules' predicate lists), and lists every other file.
func TestOmitTrainingDataListsNoTrainingDataFile(t *testing.T) {
	f := omitTrainingData()
	rules := &trainingDataFilter{refused: map[float64]bool{}}
	for _, file := range []superjson.Object{
		meta("id", int64(1), "type", trainingDataType),
		meta("id", "x", "type", trainingDataType),
		meta("type", trainingDataType),
		meta("id", float64(2.5), "type", trainingDataType, "visibility", "Private"),
	} {
		if f.listed(file) {
			t.Errorf("listed %v", file)
		}
		// Control: the rules' predicate, no row refused, lists each of these, so it is omitAll that
		// leaves them out.
		if !rules.listed(file) {
			t.Errorf("control: the rules' predicate does not list %v", file)
		}
	}
	for _, file := range []superjson.Object{
		meta("id", int64(1), "type", "Model"),
		meta("id", int64(1), "type", "training data"),
		meta("id", int64(1)),
		meta("id", int64(1), "type", int64(3)),
	} {
		if !f.listed(file) {
			t.Errorf("not listed: %v", file)
		}
	}
	if !f.omitted() || (&trainingDataFilter{}).omitted() || (*trainingDataFilter)(nil).omitted() {
		t.Error("omitted() is not omitTrainingData's alone")
	}
}

// The drift-omitted answer over the Node golden worlds that carry Training Data files: Node's recorded
// body with every Training Data file entry cut out (testdata/golden/v1-models-training-data-omit.json),
// byte for byte, with no Training Data statement sent, under each rules state that is not exactly
// this build's. The rest of each body (the other files, their names and download URLs, the version's
// downloadUrl and primary file, an emptied `files: []`) is Node's own bytes.
func TestGoldenV1ModelsTrainingDataDriftOmit(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(goldenDir, "..", "v1-models-training-data-omit.json"))
	if err != nil {
		t.Fatal(err)
	}
	var want struct {
		Bodies map[string]string `json:"bodies"`
	}
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	if len(want.Bodies) != 5 {
		t.Fatalf("%d expected bodies, want 5", len(want.Bodies))
	}
	for name, body := range want.Bodies {
		fx := goldenLoad(t, filepath.Join(goldenDir, name))
		if fx.Expect.Body == nil || fx.Expect.TrainingDataSQL == nil {
			t.Fatalf("%s: not a Node answer that listed Training Data", name)
		}
		if strings.Contains(body, trainingDataType) {
			t.Fatalf("%s: the expected body lists a Training Data file", name)
		}
		for _, s := range driftRulesStates[1:] {
			t.Run(fx.Name+"/"+s.name, func(t *testing.T) {
				env := goldenSetup(t, fx)
				env.deps.Config.TrainingDataDriftOmit = true
				rules, _ := s.rules()
				var ans *Answer
				var err error
				if id, ok := strings.CutPrefix(fx.Request.Path, "/api/v1/models/"); ok {
					ans, err = ServeDetail(context.Background(), env.deps, DetailRequest{
						ID: id, RegionRestricted: fx.Config.RegionRestricted, Host: fx.Request.Headers["host"],
						Rules: rules, Serving: true, HandBackOff: true,
					})
				} else {
					ans, err = ServeList(context.Background(), env.deps, env.users, ListRequest{
						Query: fx.Request.Query, Path: fx.Request.Path, Host: fx.Request.Headers["host"],
						RegionRestricted: fx.Config.RegionRestricted, Rules: rules, Serving: true, HandBackOff: true,
					})
				}
				if err != nil {
					t.Fatalf("%v (%s)", err, fallback.Reason(err))
				}
				if !ans.TrainingDataOmitted {
					t.Error("not marked TrainingDataOmitted")
				}
				if env.tdStmts != 0 {
					t.Errorf("%d Training Data statements sent, want none", env.tdStmts)
				}
				got, err := superjson.Plain(ans.Body)
				if err != nil {
					t.Fatal(err)
				}
				if string(got) != body {
					t.Errorf("not Node's body with the Training Data files cut out:\n go:   %s\n want: %s", got, body)
				}
			})
		}
	}
}
