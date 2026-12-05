package activesales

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

var now = time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)

func ms(s string) float64 {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return float64(t.UnixMilli())
}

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
	for in, want := range map[string][]int{
		`{"ids":[]}`:                         {},
		`{"ids":[3,1,3]}`:                    {3, 1, 3},
		`{"ids":[2147483647],"authed":true}`: {2147483647},
		`{"ids":[1],"authed":false}`:         {1},
	} {
		got, err := ParseInput(parse(t, in))
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v %v, want %v", in, got, err, want)
		}
	}
	over := make([]string, MaxIDs+1)
	for i := range over {
		over[i] = "1"
	}
	atCap := strings.Join(over[:MaxIDs], ",")
	if got, err := ParseInput(parse(t, `{"ids":[`+atCap+`]}`)); err != nil || len(got) != MaxIDs {
		t.Errorf("%d ids: %d, %v; want them all", MaxIDs, len(got), err)
	}
	for in, reason := range map[string]string{
		`{}`:              "input-invalid",
		`{"ids":null}`:    "input-invalid",
		`{"ids":{"0":1}}`: "input-invalid",
		`{"ids":[true]}`:  "input-invalid",
		`{"ids":[null]}`:  "input-invalid",
		`{"ids":[` + strings.Join(over, ",") + `]}`: "input-invalid",
		`{"ids":[1],"limit":2}`:                     "input-unknown-key",
		`{"ids":[0]}`:                               ReasonID,
		`{"ids":[-1]}`:                              ReasonID,
		`{"ids":[1.25]}`:                            ReasonID,
		`{"ids":[2147483648]}`:                      ReasonID,
		// A refused element anywhere wins over an id this port does not answer: both are the schema's.
		`{"ids":[0,"x"]}`: "input-invalid",
	} {
		_, err := ParseInput(parse(t, in))
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: %q (%v), want %q", in, got, err, reason)
		}
	}
}

func TestSaleDiscountFor(t *testing.T) {
	for _, c := range []struct {
		price  float64
		kind   string
		amount float64
		want   float64
	}{
		{1000, "Percent", 25, 250},
		{33, "Percent", 33, 10}, // floored: the leftover goes to the seller
		{999, "Percent", 50, 499},
		{1000, "Fixed", 300, 300},
		{120, "Fixed", 500, 120}, // held to the price
		{100, "Fixed", -5, 0},    // floored at 0
		{0, "Percent", 50, 0},    // no price, nothing off
		{-10, "Fixed", 5, 0},
		{100, "Other", 7, 7}, // any kind but Percent is an amount
	} {
		if got := SaleDiscountFor(c.price, c.kind, c.amount); got != c.want {
			t.Errorf("SaleDiscountFor(%v, %s, %v) = %v, want %v", c.price, c.kind, c.amount, got, c.want)
		}
	}
}

func TestAnchorPrice(t *testing.T) {
	for terms, want := range map[string]float64{
		`{"download":{"price":400}}`:                                        400,
		`{"download":{"price":400},"generation":{"price":900}}`:             900,
		`{"download":{"price":400},"generation":{"free":true,"price":900}}`: 400,
		`{"generation":{"price":250,"trialLimit":3}}`:                       250,
		`{"download":{"price":null},"generation":{"price":60}}`:             60,
		`{"download":{},"generation":{}}`:                                   0,
		`{}`:                                                                0,
		`{"download":"x","generation":0}`:                                   0,
		`{"download":[1],"generation":[]}`:                                  0,
		`{"generation":null,"download":null}`:                               0,
		`{"download":{"price":12.5}}`:                                       12.5,
		`null`:                                                              0,
		`7`:                                                                 0,
		`"terms"`:                                                           0,
		`[1,2]`:                                                             0,
	} {
		got, err := AnchorPrice([]byte(terms))
		if err != nil || got != want {
			t.Errorf("AnchorPrice(%s) = %v, %v; want %v", terms, got, err, want)
		}
	}
	if got, err := AnchorPrice(nil); err != nil || got != 0 {
		t.Errorf("AnchorPrice(NULL) = %v, %v; want 0", got, err)
	}
	for _, terms := range []string{
		`{"generation":"paid"}`,            // 'free' in a string throws in Node
		`{"generation":5}`,                 // and in a number
		`{"generation":true}`,              // and in a boolean
		`{"download":{"price":"100"}}`,     // Math.max coerces a string
		`{"download":{"price":true}}`,      // and a boolean
		`{"generation":{"price":{"x":1}}}`, // and an object
		`{"download":{"price":1e400}}`,     // Infinity
		`{bad json`,
	} {
		if _, err := AnchorPrice([]byte(terms)); fallback.Reason(err) != ReasonTerms {
			t.Errorf("AnchorPrice(%s): %v, want %s", terms, err, ReasonTerms)
		}
	}
}

// entry packs a cache value as Node's writer does.
func entry(kv ...any) []byte { return jspack.Pack(jspack.O(kv...)) }

func sale(id float64, starts, ends string, kind string, amount, anchor float64) jspack.Obj {
	return jspack.O("saleId", id, "startsAtMs", ms(starts), "endsAtMs", ms(ends), "discountType", kind,
		"discountAmount", amount, "anchorPrice", anchor)
}

func deps(rdb *testkit.Redis, db *testkit.DB) *Deps {
	return &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: db}
}

func body(t *testing.T, o superjson.Object) string {
	t.Helper()
	b, err := superjson.SerializeBuffer(o)
	if err != nil {
		t.Fatal(err)
	}
	return string(b.Bytes())
}

// The window bounds as getActiveSalesForModels reads them: a sale starting exactly now is live, one
// ending exactly now is not; a sale taking nothing off badges nothing; the deepest wins, the first of
// equals.
func TestServeWindows(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(Key+":1", entry("modelId", 1.0, "sales", []any{
		sale(11, "2026-12-04T10:00:00Z", "2026-12-05T00:00:00Z", "Percent", 10, 1000), // starts now: live, 100
	}, "cachedAt", now))
	rdb.SetString(Key+":2", entry("modelId", 2.0, "sales", []any{
		sale(21, "2026-12-01T00:00:00Z", "2026-12-04T10:00:00Z", "Percent", 90, 1000), // ends now: over
	}))
	rdb.SetString(Key+":3", entry("modelId", 3.0, "sales", []any{
		sale(31, "2026-12-01T00:00:00Z", "2026-12-06T00:00:00Z", "Percent", 50, 0), // no price: nothing off
	}))
	rdb.SetString(Key+":4", entry("modelId", 4.0, "sales", []any{
		sale(41, "2026-12-01T00:00:00Z", "2026-12-06T00:00:00Z", "Fixed", 100, 1000),
		sale(42, "2026-12-01T00:00:00Z", "2026-12-07T00:00:00Z", "Percent", 10, 1000), // equal: first stays
		sale(43, "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z", "Percent", 9, 1000),
	}))
	rdb.SetString(Key+":5", entry("modelId", 5.0)) // no `sales`: none
	db := &testkit.DB{}
	got, err := Serve(context.Background(), deps(rdb, db), []int{5, 4, 3, 2, 1}, now)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"json":{"1":{"endsAt":"2026-12-05T00:00:00.000Z","discountType":"Percent","discountAmount":10},` +
		`"4":{"endsAt":"2026-12-06T00:00:00.000Z","discountType":"Fixed","discountAmount":100}},` +
		`"meta":{"values":{"1.endsAt":["Date"],"4.endsAt":["Date"]},"v":1}}`
	if b := body(t, got); b != want {
		t.Errorf("answer\n got %s\nwant %s", b, want)
	}
	if len(db.Calls) != 0 {
		t.Errorf("%d statements for a fully cached call, want none", len(db.Calls))
	}
}

// Every miss is looked up, once, in the ids' order (each id once): no key, a debounce marker, an
// undecodable value. A notFound marker is a model without sales and is not looked up.
func TestServeLooksUpMisses(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(Key+":7", entry("modelId", 7.0, "notFound", true))
	rdb.SetString(Key+":8", entry("modelId", 8.0, "debounce", true))
	rdb.SetString(Key+":9", []byte{0xc1}) // never valid msgpack
	var gotArgs []any
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		gotArgs = args
		return testkit.NewRows([]string{"modelId", "saleId", "ownerId", "terms", "startsAt", "endsAt", "discountType", "discountAmount"},
			[]any{9, 91, 1, `{"download":{"price":300}}`, now.Add(-time.Hour), now.Add(time.Hour), "Percent", 50},
			[]any{9, 91, 1, `{"download":{"price":500}}`, now.Add(-time.Hour), now.Add(time.Hour), "Percent", 50},
		), nil
	}}}}
	got, err := Serve(context.Background(), deps(rdb, db), []int{6, 7, 8, 9, 6}, now)
	if err != nil {
		t.Fatal(err)
	}
	wantArgs := []any{6, 8, 9, now, now}
	if !reflect.DeepEqual(gotArgs, wantArgs) {
		t.Errorf("lookup args %v, want %v", gotArgs, wantArgs)
	}
	// The dearer version's 500 is the anchor: 50% takes 250, still Node's 50 on the badge.
	want := `{"json":{"9":{"endsAt":"2026-12-04T11:00:00.000Z","discountType":"Percent","discountAmount":50}},"meta":{"values":{"9.endsAt":["Date"]},"v":1}}`
	if b := body(t, got); b != want {
		t.Errorf("answer\n got %s\nwant %s", b, want)
	}
	if len(rdb.AllKeys()) != 3 {
		t.Errorf("the cache holds %v; nothing is written", rdb.AllKeys())
	}
}

// A failed read is a miss (Node fails open to the lookup); a failed lookup is an error, not an answer.
func TestServeFailures(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(Key+":1", entry("modelId", 1.0, "notFound", true))
	rdb.Err = errors.New("cluster down")
	looked := 0
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		looked++
		return testkit.NewRows([]string{"modelId"}), nil
	}}}}
	if _, err := Serve(context.Background(), deps(rdb, db), []int{1}, now); err != nil || looked != 1 {
		t.Errorf("failed read: %v, %d lookups; want an answer from 1 lookup", err, looked)
	}
	failing := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		return nil, errors.New("replica down")
	}}}}
	if _, err := Serve(context.Background(), deps(testkit.NewRedis(), failing), []int{1}, now); err == nil || fallback.Reason(err) != "" {
		t.Errorf("failed lookup: %v, want a plain error", err)
	}
}

// Entries this port does not read as Node does are handed back by name.
func TestServeHandsBack(t *testing.T) {
	for name, c := range map[string]struct {
		value  []byte
		reason string
	}{
		"another id":           {entry("modelId", 2.0, "sales", []any{}), ReasonCacheID},
		"marker of another id": {entry("modelId", 2.0, "notFound", true), ReasonCacheID},
		"no modelId":           {entry("sales", []any{}), ReasonCacheID},
		"string modelId":       {entry("modelId", "1", "sales", []any{}), ReasonCacheID},
		"sales not a list":     {entry("modelId", 1.0, "sales", "x"), ReasonCacheValue},
		"a sale not an object": {entry("modelId", 1.0, "sales", []any{1.0}), ReasonCacheValue},
		"a string anchor": {entry("modelId", 1.0, "sales", []any{jspack.O("saleId", 1.0, "startsAtMs", 0.0,
			"endsAtMs", 1.0, "discountType", "Fixed", "discountAmount", 1.0, "anchorPrice", "5")}), ReasonCacheValue},
		"no discountType": {entry("modelId", 1.0, "sales", []any{jspack.O("saleId", 1.0, "startsAtMs", 0.0,
			"endsAtMs", 1.0, "discountAmount", 1.0, "anchorPrice", 5.0)}), ReasonCacheValue},
		"a fractional end": {entry("modelId", 1.0, "sales", []any{jspack.O("saleId", 1.0, "startsAtMs", 0.0,
			"endsAtMs", ms("2026-12-05T00:00:00Z")+0.5, "discountType", "Fixed", "discountAmount", 1.0, "anchorPrice", 5.0)}), ReasonValue},
		"a discountType with U+2028": {entry("modelId", 1.0, "sales", []any{jspack.O("saleId", 1.0, "startsAtMs", 0.0,
			"endsAtMs", ms("2026-12-05T00:00:00Z"), "discountType", "Fixed\u2028", "discountAmount", 1.0, "anchorPrice", 5.0)}), ReasonValue},
	} {
		rdb := testkit.NewRedis()
		rdb.SetString(Key+":1", c.value)
		db := &testkit.DB{}
		_, err := Serve(context.Background(), deps(rdb, db), []int{1}, now)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", name, got, err, c.reason)
		}
	}
	// A looked-up row whose terms this port does not read as Node does.
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"modelId", "saleId", "ownerId", "terms", "startsAt", "endsAt", "discountType", "discountAmount"},
			[]any{1, 11, 1, `{"generation":"x"}`, now.Add(-time.Hour), now.Add(time.Hour), "Fixed", 5}), nil
	}}}}
	if _, err := Serve(context.Background(), deps(testkit.NewRedis(), db), []int{1}, now); fallback.Reason(err) != ReasonTerms {
		t.Errorf("terms: %v, want %s", err, ReasonTerms)
	}
}

// No ids is `{}` with nothing read.
func TestServeNoIDs(t *testing.T) {
	rdb := testkit.NewRedis()
	db := &testkit.DB{}
	got, err := Serve(context.Background(), deps(rdb, db), nil, now)
	if err != nil || body(t, got) != `{"json":{}}` || rdb.Calls != 0 || len(db.Calls) != 0 {
		t.Errorf("no ids: %v %v, %d reads, %d statements; want {} and nothing read", got, err, rdb.Calls, len(db.Calls))
	}
}

// The lookup's placeholders: one per id, then now twice, the instant in UTC to the millisecond.
func TestLookupSQL(t *testing.T) {
	at := time.Date(2026, 12, 4, 5, 0, 0, 123456789, time.FixedZone("x", -5*3600))
	sql, args := LookupSQL([]int{4, 2}, at)
	want := time.Date(2026, 12, 4, 10, 0, 0, 123000000, time.UTC)
	if !reflect.DeepEqual(args, []any{4, 2, want, want}) {
		t.Errorf("args %v", args)
	}
	for _, frag := range []string{`IN ($1,$2)`, `s."endsAt" > $3`, `s."canceledAt" > $4`} {
		if !strings.Contains(sql, frag) {
			t.Errorf("statement lacks %q:\n%s", frag, sql)
		}
	}
}

// A sale met once per covered version keeps its DEAREST price as the anchor, and the anchor decides
// which sale is deepest: sale 1 (300 off, covered at 100, 1000, 100) beats sale 2 (20% of 1000 = 200)
// only at 1000. Keeping the first or the last row's price (100) would badge sale 2.
func TestLookupKeepsTheDearestAnchor(t *testing.T) {
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		cols := []string{"modelId", "saleId", "ownerId", "terms", "startsAt", "endsAt", "discountType", "discountAmount"}
		from, to := now.Add(-time.Hour), now.Add(24*time.Hour)
		return testkit.NewRows(cols,
			[]any{1, 11, 1, `{"download":{"price":100}}`, from, to, "Fixed", 300},
			[]any{1, 11, 1, `{"download":{"price":1000}}`, from, to, "Fixed", 300},
			[]any{1, 11, 1, `{"download":{"price":100}}`, from, to, "Fixed", 300},
			[]any{1, 12, 1, `{"download":{"price":1000}}`, from, to.Add(time.Hour), "Percent", 20},
		), nil
	}}}}
	got, err := Serve(context.Background(), deps(testkit.NewRedis(), db), []int{1}, now)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"json":{"1":{"endsAt":"2026-12-05T10:00:00.000Z","discountType":"Fixed","discountAmount":300}},"meta":{"values":{"1.endsAt":["Date"]},"v":1}}`
	if b := body(t, got); b != want {
		t.Errorf("answer\n got %s\nwant %s", b, want)
	}
}
