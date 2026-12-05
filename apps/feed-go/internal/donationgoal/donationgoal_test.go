package donationgoal

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// Pairwise distinct: the version, its model's owner, the viewer, the goal, the goal's own user.
const (
	versionID = 501
	ownerID   = 9101
	viewerID  = 7001
	goalID    = 801
	goalUser  = 9111
)

var (
	now       = time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	createdAt = time.Date(2026, 11, 21, 8, 30, 0, 0, time.UTC)
)

func parse(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestParseInput(t *testing.T) {
	for in, want := range map[string]int{
		`{"id":501}`:                 501,
		`{"id":501,"authed":true}`:   501,
		`{"authed":false,"id":1}`:    1,
		`{"id":2147483647}`:          2147483647,
		`{"id":5.0}`:                 5,
		`{"id":5e2,"authed":"what"}`: 500,
	} {
		got, err := ParseInput(parse(t, in))
		if err != nil || got != want {
			t.Errorf("%s: %d, %v; want %d", in, got, err, want)
		}
	}
	for in, reason := range map[string]string{
		`{}`:                   "input-invalid",
		`{"id":null}`:          "input-invalid",
		`{"id":"501"}`:         "input-invalid",
		`{"id":true}`:          "input-invalid",
		`{"id":[501]}`:         "input-invalid",
		`{"id":1e400}`:         "input-invalid",
		`{"id":1,"ids":[1]}`:   "input-unknown-key",
		`{"id":0}`:             ReasonID,
		`{"id":-1}`:            ReasonID,
		`{"id":1.5}`:           ReasonID,
		`{"id":2147483648}`:    ReasonID,
		`{"authed":true}`:      "input-invalid",
		`{"id":501,"limit":1}`: "input-unknown-key",
	} {
		_, err := ParseInput(parse(t, in))
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: %q (%v), want %q", in, got, err, reason)
		}
	}
}

// world is what the replica holds for one test.
type world struct {
	// version is the visibility row (status, publishedAt, availability, owner, model status, model
	// availability, poi); nil: no row.
	version []any
	// exists: the lookup's existence read finds the version.
	exists bool
	goals  [][]any
	totals [][]any
	// paid is the PaidAccess row's endsAt (a time.Time or nil), when there is a row.
	paid []any
	// settings are the goal owner's settings by user id (nil: SQL NULL); a user absent has no row.
	settings map[int][]byte
	// fail makes every statement fail.
	fail bool
}

// published is a visible version's row.
func published() []any {
	at := now.Add(-24 * time.Hour)
	return []any{"Published", at, "Public", ownerID, "Published", "Public", false}
}

func (w *world) db() *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		if w.fail {
			return nil, errors.New("replica down")
		}
		switch {
		case sql == VisibilitySQL:
			rows := testkit.NewRows([]string{"status", "publishedAt", "availability", "userId", "modelStatus", "modelAvailability", "poi"})
			if w.version != nil {
				rows.Data = append(rows.Data, w.version)
			}
			return rows, nil
		case strings.HasPrefix(sql, `select "ModelVersion"."id"`):
			rows := testkit.NewRows([]string{"id"})
			if w.exists {
				rows.Data = append(rows.Data, []any{args[0]})
			}
			return rows, nil
		case strings.HasPrefix(sql, `select "DonationGoal"`):
			return testkit.NewRows([]string{"id", "goalAmount", "title", "active", "userId", "createdAt", "description", "entityId"}, w.goals...), nil
		case strings.Contains(sql, `FROM "Donation"`):
			return testkit.NewRows([]string{"donationGoalId", "total"}, w.totals...), nil
		case sql == PaidAccessSQL:
			rows := testkit.NewRows([]string{"endsAt"})
			if w.paid != nil {
				rows.Data = append(rows.Data, w.paid)
			}
			return rows, nil
		case sql == SettingsSQL:
			rows := testkit.NewRows([]string{"settings"})
			if s, ok := w.settings[args[0].(int)]; ok {
				var v any
				if s != nil {
					v = s
				}
				rows.Data = append(rows.Data, []any{v})
			}
			return rows, nil
		}
		return nil, errors.New("unexpected statement: " + sql)
	}}}}
}

// goal is a cached goal: the lookup's row less entityId, then total.
func goal(kv ...any) jspack.Obj {
	g := jspack.O("id", float64(goalID), "goalAmount", 5000.0, "title", "Train v2", "active", true,
		"userId", float64(goalUser), "createdAt", createdAt, "description", "GPU hours", "total", 1250.0)
	for i := 0; i < len(kv); i += 2 {
		for j := range g {
			if g[j].K == kv[i] {
				g[j].V = kv[i+1]
			}
		}
	}
	return g
}

func goalEntry(g any) []byte {
	return jspack.Pack(jspack.O("modelVersionId", float64(versionID), "goal", g, "cachedAt", now))
}

func paidEntry(endsAtMs any) []byte {
	return jspack.Pack(jspack.O("entityId", float64(versionID), "ownerId", float64(ownerID), "endsAtMs", endsAtMs,
		"timeframeDays", 7.0, "terms", jspack.O(), "sales", []any{}, "cachedAt", now))
}

// live is a paid-access end a week out.
var live = float64(now.Add(7 * 24 * time.Hour).UnixMilli())

// shown is a cache holding the goal and a live gate.
func shown() *testkit.Redis {
	rdb := testkit.NewRedis()
	rdb.SetString(KeyGoals+":501", goalEntry(goal()))
	rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
	return rdb
}

const shownBody = `{"json":{"id":801,"goalAmount":5000,"title":"Train v2","active":true,"userId":9111,` +
	`"createdAt":"2026-11-21T08:30:00.000Z","description":"GPU hours","total":1250},"meta":{"values":{"createdAt":["Date"]},"v":1}}`

func serve(t *testing.T, rdb *testkit.Redis, w *world) (string, error) {
	t.Helper()
	v, err := Serve(context.Background(), &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: w.db()}, versionID, viewerID, now)
	if err != nil {
		return "", err
	}
	b, err := superjson.SerializeBuffer(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b.Bytes()), nil
}

// A cached goal under a live timed gate whose owner has not opted out is the answer; the goal entry,
// the gate entry and the lag flag are one round trip.
func TestServeCachedGoal(t *testing.T) {
	rdb := shown()
	w := &world{version: published(), settings: map[int][]byte{goalUser: []byte(`{}`)}}
	got, err := serve(t, rdb, w)
	if err != nil || got != shownBody {
		t.Fatalf("answer %s, %v\nwant %s", got, err, shownBody)
	}
	if rdb.Calls != 1 {
		t.Errorf("%d cache round trips, want 1", rdb.Calls)
	}
}

// No goal is null, read from the entry alone: nothing behind a goal is read.
func TestServeNoGoal(t *testing.T) {
	for name, g := range map[string][]byte{
		"goal null":   goalEntry(nil),
		"goal absent": jspack.Pack(jspack.O("modelVersionId", float64(versionID), "cachedAt", now)),
	} {
		rdb := testkit.NewRedis()
		rdb.SetString(KeyGoals+":501", g)
		db := (&world{version: published()}).db()
		v, err := Serve(context.Background(), &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: db}, versionID, viewerID, now)
		if err != nil || v != nil {
			t.Errorf("%s: %v, %v; want nil", name, v, err)
		}
		if len(db.Calls) != 1 {
			t.Errorf("%s: %d statements, want the visibility read only", name, len(db.Calls))
		}
	}
}

// The gate decides as isTimedGateActive does: an end after now (to the millisecond, a fraction
// truncated) is live; an end at now, no end, a notFound marker or no row is not.
func TestServeGateWindow(t *testing.T) {
	ms := float64(now.UnixMilli())
	for name, c := range map[string]struct {
		entry []byte
		row   []any
		want  bool
	}{
		"a millisecond out":          {paidEntry(ms + 1), nil, true},
		"ends now":                   {paidEntry(ms), nil, false},
		"half a millisecond out":     {paidEntry(ms + 0.5), nil, false},
		"ended":                      {paidEntry(ms - 1), nil, false},
		"no end (permanent)":         {paidEntry(nil), nil, false},
		"no gate (notFound marker)":  {jspack.Pack(jspack.O("entityId", float64(versionID), "notFound", true)), nil, false},
		"row: a millisecond out":     {nil, []any{endsAt(now.Add(time.Millisecond))}, true},
		"row: ends now":              {nil, []any{endsAt(now)}, false},
		"row: no end":                {nil, []any{nil}, false},
		"no row (free)":              {nil, nil, false},
		"a debounce marker: the row": {jspack.Pack(jspack.O("entityId", float64(versionID), "debounce", true)), []any{endsAt(now.Add(time.Hour))}, true},
	} {
		rdb := testkit.NewRedis()
		rdb.SetString(KeyGoals+":501", goalEntry(goal()))
		if c.entry != nil {
			rdb.SetString(KeyPaidAccess+":501", c.entry)
		}
		got, err := serve(t, rdb, &world{version: published(), paid: c.row, settings: map[int][]byte{}})
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if shownGot := got == shownBody; shownGot != c.want {
			t.Errorf("%s: shown %v (%s), want %v", name, shownGot, got, c.want)
		}
	}
}

// endsAt is a PaidAccess endsAt value as the row holds it: testkit scans a time.Time into the *time.Time
// destination, as pgx does a timestamp.
func endsAt(t time.Time) any { return t }

// The creator opt-out reads the GOAL's user (not the model's owner): hidden only while their settings
// hold a truthy hideDonationGoals (as JS reads it) and their membership entry is true.
func TestServeOptOut(t *testing.T) {
	member := jspack.Pack(true)
	notMember := jspack.Pack(false)
	for name, c := range map[string]struct {
		settings []byte
		absent   bool
		entry    []byte
		hidden   bool
	}{
		"no user row":               {absent: true},
		"settings null":             {settings: nil},
		"no key":                    {settings: []byte(`{}`), entry: member},
		"false":                     {settings: []byte(`{"hideDonationGoals":false}`), entry: member},
		"0":                         {settings: []byte(`{"hideDonationGoals":0}`), entry: member},
		"empty string":              {settings: []byte(`{"hideDonationGoals":""}`), entry: member},
		"not an object":             {settings: []byte(`["hideDonationGoals"]`), entry: member},
		"true, a member":            {settings: []byte(`{"hideDonationGoals":true}`), entry: member, hidden: true},
		"a truthy string, a member": {settings: []byte(`{"hideDonationGoals":"yes"}`), entry: member, hidden: true},
		"1, a member":               {settings: []byte(`{"hideDonationGoals":1}`), entry: member, hidden: true},
		"true, not a member":        {settings: []byte(`{"hideDonationGoals":true}`), entry: notMember},
	} {
		rdb := shown()
		if c.entry != nil {
			rdb.SetString(KeyMembership+":9111", c.entry)
		}
		// The model's owner opted out and is a member: never read.
		rdb.SetString(KeyMembership+":9101", member)
		settings := map[int][]byte{ownerID: []byte(`{"hideDonationGoals":true}`)}
		if !c.absent {
			settings[goalUser] = c.settings
		}
		got, err := serve(t, rdb, &world{version: published(), settings: settings})
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if hidden := got == `{"json":null}`; hidden != c.hidden {
			t.Errorf("%s: hidden %v (%s), want %v", name, hidden, got, c.hidden)
		}
	}
}

// A miss is the cache's lookup on the replica: the existence read, the active goals, the SUM of the one
// goal; nothing is written back. A debounce marker, an undecodable value and no key are each a miss.
func TestServeLooksUpAMiss(t *testing.T) {
	for name, value := range map[string][]byte{
		"no key":          nil,
		"debounce marker": jspack.Pack(jspack.O("modelVersionId", float64(versionID), "debounce", true)),
		"undecodable":     {0xc1},
		"not an object":   jspack.Pack(7.0),
	} {
		rdb := testkit.NewRedis()
		if value != nil {
			rdb.SetString(KeyGoals+":501", value)
		}
		rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
		keys := len(rdb.AllKeys())
		w := &world{version: published(), exists: true, settings: map[int][]byte{},
			goals: [][]any{{goalID, 2000, "Dataset", true, goalUser, createdAt, nil, versionID}},
			// Node's SUM answers per goal id; another goal's total is not this one's.
			totals: [][]any{{goalID + 1, 9}, {goalID, 640}}}
		db := w.db()
		v, err := Serve(context.Background(), &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: db}, versionID, viewerID, now)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		b, _ := superjson.SerializeBuffer(v)
		want := `{"json":{"id":801,"goalAmount":2000,"title":"Dataset","active":true,"userId":9111,` +
			`"createdAt":"2026-11-21T08:30:00.000Z","description":null,"total":640},"meta":{"values":{"createdAt":["Date"]},"v":1}}`
		if string(b.Bytes()) != want {
			t.Errorf("%s: answer\n got %s\nwant %s", name, b.Bytes(), want)
		}
		if len(db.Calls) != 5 {
			t.Errorf("%s: %d statements (%v), want visibility, exists, goals, totals, settings", name, len(db.Calls), db.Calls)
		}
		if len(rdb.AllKeys()) != keys {
			t.Errorf("%s: the cache holds %v; nothing is written", name, rdb.AllKeys())
		}
	}
	// No active goal: null, and no SUM sent.
	rdb := testkit.NewRedis()
	db := (&world{version: published(), exists: true}).db()
	v, err := Serve(context.Background(), &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: db}, versionID, viewerID, now)
	if err != nil || v != nil || len(db.Calls) != 3 {
		t.Errorf("no goal: %v, %v, %d statements; want nil after 3", v, err, len(db.Calls))
	}
	// No donation: total 0.
	rdb = testkit.NewRedis()
	rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
	w := &world{version: published(), exists: true, settings: map[int][]byte{},
		goals: [][]any{{goalID, 2000, "Dataset", true, goalUser, createdAt, "d", versionID}}}
	got, err := serve(t, rdb, w)
	if err != nil || !strings.Contains(got, `"total":0}`) {
		t.Errorf("no donation: %s, %v; want total 0", got, err)
	}
}

// A failed cache read is no lag flag and a miss of both entries (Node fails open to the replica); a
// failed lag read alone is no flag.
func TestServeCacheFailures(t *testing.T) {
	rdb := shown()
	rdb.Err = errors.New("cluster down")
	w := &world{version: published(), exists: true, paid: []any{endsAt(now.Add(time.Hour))}, settings: map[int][]byte{},
		goals: [][]any{{goalID, 5000, "Train v2", true, goalUser, createdAt, "GPU hours", versionID}}, totals: [][]any{{goalID, 1250}}}
	if got, err := serve(t, rdb, w); err != nil || got != shownBody {
		t.Errorf("cluster down: %s, %v; want the looked-up goal", got, err)
	}
	rdb = shown()
	rdb.KeyErr = func(key string) error {
		if strings.HasPrefix(key, lagKey) {
			return errors.New("timeout")
		}
		return nil
	}
	if got, err := serve(t, rdb, &world{version: published(), settings: map[int][]byte{}}); err != nil || got != shownBody {
		t.Errorf("lag read failed: %s, %v; want the goal", got, err)
	}
}

// A failed statement is an error, not an answer or a hand-back.
func TestServeStatementFailure(t *testing.T) {
	if _, err := serve(t, shown(), &world{fail: true}); err == nil || fallback.Reason(err) != "" {
		t.Errorf("replica down: %v, want a plain error", err)
	}
}

// Every shape this port does not answer as Node does is handed back by name.
func TestServeHandsBack(t *testing.T) {
	future := now.Add(time.Millisecond)
	nowAt := now
	row := func(i int, v any) []any {
		r := published()
		r[i] = v
		return r
	}
	shape := func(kv ...any) func(*testkit.Redis) {
		return func(rdb *testkit.Redis) { rdb.SetString(KeyGoals+":501", goalEntry(goal(kv...))) }
	}
	for name, c := range map[string]struct {
		mutate func(*testkit.Redis)
		world  world
		reason string
	}{
		"lag flag set":       {func(rdb *testkit.Redis) { rdb.SetString(lagKey+":501", []byte("1")) }, world{version: published()}, ReasonLag},
		"no version":         {nil, world{}, ReasonNotFound},
		"the owner":          {nil, world{version: row(3, viewerID)}, ReasonOwner},
		"version draft":      {nil, world{version: row(0, "Draft")}, ReasonNotFound},
		"model unpublished":  {nil, world{version: row(4, "Unpublished")}, ReasonNotFound},
		"released after now": {nil, world{version: row(1, &future)}, ReasonNotFound},
		"poi model":          {nil, world{version: row(6, true)}, ReasonNotFound},
		"private version":    {nil, world{version: row(2, "Private")}, ReasonPrivate},
		"private model":      {nil, world{version: row(5, "Private")}, ReasonPrivate},
		"goal entry under another id": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", jspack.Pack(jspack.O("modelVersionId", 502.0, "goal", nil)))
		}, world{version: published()}, ReasonCacheID},
		"goal entry with a string id": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", jspack.Pack(jspack.O("modelVersionId", "501", "goal", nil)))
		}, world{version: published()}, ReasonCacheID},
		"goal notFound marker": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", jspack.Pack(jspack.O("modelVersionId", 501.0, "notFound", true)))
		}, world{version: published()}, ReasonCacheValue},
		"goal not an object":       {func(rdb *testkit.Redis) { rdb.SetString(KeyGoals+":501", goalEntry("x")) }, world{version: published()}, ReasonCacheValue},
		"goal string total":        {shape("total", "1250"), world{version: published()}, ReasonCacheValue},
		"goal fractional id":       {shape("id", 801.5), world{version: published()}, ReasonCacheValue},
		"goal string createdAt":    {shape("createdAt", "2026-11-21"), world{version: published()}, ReasonCacheValue},
		"goal numeric description": {shape("description", 3.0), world{version: published()}, ReasonCacheValue},
		"goal extra member": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", goalEntry(append(goal(), jspack.KV{K: "entityId", V: 501.0})))
		}, world{version: published()}, ReasonCacheValue},
		"goal missing member": {func(rdb *testkit.Redis) { rdb.SetString(KeyGoals+":501", goalEntry(goal()[:7])) }, world{version: published()}, ReasonCacheValue},
		"paid entry under another id": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", goalEntry(goal()))
			rdb.SetString(KeyPaidAccess+":501", jspack.Pack(jspack.O("entityId", 502.0, "endsAtMs", live)))
		}, world{version: published()}, ReasonCacheID},
		"paid endsAtMs a string": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", goalEntry(goal()))
			rdb.SetString(KeyPaidAccess+":501", paidEntry("soon"))
		}, world{version: published()}, ReasonCacheValue},
		"replica misses the version": {nil, world{version: published()}, ReasonReplicaMiss},
		"two active goals": {nil, world{version: published(), exists: true, goals: [][]any{
			{goalID, 1, "a", true, goalUser, createdAt, nil, versionID}, {goalID + 1, 2, "b", true, goalUser, createdAt, nil, versionID}}}, ReasonManyGoals},
		"opted out, no membership entry": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", goalEntry(goal()))
			rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
		}, world{version: published(), settings: map[int][]byte{goalUser: []byte(`{"hideDonationGoals":true}`)}}, ReasonMembershipMiss},
		"opted out, membership not a boolean": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", goalEntry(goal()))
			rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
			rdb.SetString(KeyMembership+":9111", jspack.Pack(1.0))
		}, world{version: published(), settings: map[int][]byte{goalUser: []byte(`{"hideDonationGoals":true}`)}}, ReasonMembershipMiss},
		"opted out, membership read failed": {func(rdb *testkit.Redis) {
			rdb.SetString(KeyGoals+":501", goalEntry(goal()))
			rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
			rdb.SetString(KeyMembership+":9111", jspack.Pack(false))
			rdb.KeyErr = func(key string) error {
				if strings.HasPrefix(key, KeyMembership) {
					return errors.New("timeout")
				}
				return nil
			}
		}, world{version: published(), settings: map[int][]byte{goalUser: []byte(`{"hideDonationGoals":true}`)}}, ReasonMembershipMiss},
		"a title superjson writes otherwise": {shape("title", "a b"), world{version: published(), settings: map[int][]byte{}}, ReasonValue},
	} {
		rdb := testkit.NewRedis()
		if c.mutate != nil {
			c.mutate(rdb)
		}
		if strings.HasPrefix(name, "a title") {
			rdb.SetString(KeyPaidAccess+":501", paidEntry(live))
		}
		w := c.world
		_, err := serve(t, rdb, &w)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", name, got, err, c.reason)
		}
	}
	// A version released exactly now, and an early access or unsearchable one, are visible.
	for name, r := range map[string][]any{
		"released now": row(1, &nowAt),
		"no release":   row(1, nil),
		"early access": row(2, "EarlyAccess"),
		"unsearchable": row(5, "Unsearchable"),
		"poi null":     row(6, nil),
	} {
		if got, err := serve(t, shown(), &world{version: r, settings: map[int][]byte{}}); err != nil || got != shownBody {
			t.Errorf("%s: %s, %v; want the goal", name, got, err)
		}
	}
}

// The lookup's statements as kysely and Prisma.sql spell them for more than one id.
func TestLookupSQL(t *testing.T) {
	sql, args := ExistsSQL([]int{4, 2})
	if !strings.HasSuffix(sql, `in ($1, $2)`) || !reflect.DeepEqual(args, []any{4, 2}) {
		t.Errorf("exists: %s %v", sql, args)
	}
	sql, args = GoalsSQL([]int{4, 2})
	if !strings.Contains(sql, `"entityType" = $1 and "DonationGoal"."entityId" in ($2, $3) and "DonationGoal"."active" = $4`) ||
		!reflect.DeepEqual(args, []any{"ModelVersion", 4, 2, true}) {
		t.Errorf("goals: %s %v", sql, args)
	}
	sql, args = TotalsSQL([]int{4, 2})
	if !strings.Contains(sql, `IN ($1,$2)`) || !reflect.DeepEqual(args, []any{4, 2}) {
		t.Errorf("totals: %s %v", sql, args)
	}
}
