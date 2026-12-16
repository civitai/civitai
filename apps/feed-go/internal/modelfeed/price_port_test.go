package modelfeed

import (
	"errors"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The price range (Ports.Price, FEED_GO_GETALL_SERVE_PRICE, DESIGN.md §15.2.23), transcribed from
// civitai#11385:
//
//	priceMin: numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)).optional(),  // 10_000_000
//	priceMax: numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)).optional(),
//
// numericString runs JS Number on a string ("" is 0) and leaves any other value to z.number. In
// getModelsRaw, after the onSale clause:
//
//	if (priceMin || priceMax != null) {
//	  const publicOnly = hidePrivateModels || !!publicVersionsOnly;
//	  const bounds = [priceMin ? price >= priceMin, priceMax != null ? price <= priceMax];
//	  gatedInRange = EXISTS (live gate on a Published version of m [, Public] AND bounds)
//	  AND.push(priceMin ? gatedInRange : (freePublishedVersionExistsSql(m.id, {publicOnly}) OR gatedInRange));
//	}

// On, the bounds are read as the schema reads them: PriceMin 0 is no lower bound (`priceMin ?`), a
// nil PriceMax no upper bound (`priceMax != null`). A maximum below the minimum is no schema issue.
func TestPortPriceParse(t *testing.T) {
	on := Ports{Price: true}
	type want struct {
		min int
		max int // -1 = nil
	}
	for raw, w := range map[string]want{
		`{"json":{}}`:                              {0, -1},
		`{"json":{"priceMin":100}}`:                {100, -1},
		`{"json":{"priceMin":0}}`:                  {0, -1},
		`{"json":{"priceMin":-0}}`:                 {0, -1},
		`{"json":{"priceMin":""}}`:                 {0, -1},
		`{"json":{"priceMin":"250"}}`:              {250, -1},
		`{"json":{"priceMin":"007"}}`:              {7, -1},
		`{"json":{"priceMin":1e3}}`:                {1000, -1},
		`{"json":{"priceMin":10000000}}`:           {10000000, -1},
		`{"json":{"priceMax":0}}`:                  {0, 0},
		`{"json":{"priceMax":""}}`:                 {0, 0},
		`{"json":{"priceMax":"0"}}`:                {0, 0},
		`{"json":{"priceMax":500}}`:                {0, 500},
		`{"json":{"priceMax":2.0}}`:                {0, 2},
		`{"json":{"priceMin":100,"priceMax":500}}`: {100, 500},
		`{"json":{"priceMin":500,"priceMax":100}}`: {500, 100},
		`{"json":{"priceMin":0,"priceMax":0}}`:     {0, 0},
	} {
		in, err := parseWith(t, raw, on)
		if err != nil {
			t.Errorf("%s: %v", raw, err)
			continue
		}
		gotMax := -1
		if in.PriceMax != nil {
			gotMax = *in.PriceMax
		}
		if in.PriceMin != w.min || gotMax != w.max {
			t.Errorf("%s: priceMin %d, priceMax %d; want %d, %d (-1 = absent)", raw, in.PriceMin, gotMax, w.min, w.max)
		}
	}
}

// On, a value the schema certainly refuses is input-price-invalid (Node's 400, handed back: its body is
// not written here), and a string JS Number may read otherwise than plain decimal digits is
// input-price-unread. Either way the detail names the key.
func TestPortPriceRefused(t *testing.T) {
	on := Ports{Price: true}
	for raw, want := range map[string][2]string{
		`{"json":{"priceMin":-1}}`:         {"input-price-invalid", "priceMin"},
		`{"json":{"priceMax":10000001}}`:   {"input-price-invalid", "priceMax"},
		`{"json":{"priceMin":1.5}}`:        {"input-price-invalid", "priceMin"},
		`{"json":{"priceMax":true}}`:       {"input-price-invalid", "priceMax"},
		`{"json":{"priceMin":[1]}}`:        {"input-price-invalid", "priceMin"},
		`{"json":{"priceMax":{}}}`:         {"input-price-invalid", "priceMax"},
		`{"json":{"priceMin":null}}`:       {"input-price-invalid", "priceMin"},
		`{"json":{"priceMax":1e400}}`:      {"input-price-invalid", "priceMax"},
		`{"json":{"priceMin":"10000001"}}`: {"input-price-invalid", "priceMin"},
		`{"json":{"priceMin":" 5"}}`:       {"input-price-unread", "priceMin"},
		`{"json":{"priceMax":"0x10"}}`:     {"input-price-unread", "priceMax"},
		`{"json":{"priceMax":"1e3"}}`:      {"input-price-unread", "priceMax"},
		`{"json":{"priceMin":"-1"}}`:       {"input-price-unread", "priceMin"},
		`{"json":{"priceMin":"5.0"}}`:      {"input-price-unread", "priceMin"},
		`{"json":{"priceMax":"abc"}}`:      {"input-price-unread", "priceMax"},
	} {
		_, err := parseWith(t, raw, on)
		if fallback.Reason(err) != want[0] || !strings.Contains(err.Error(), want[1]) {
			t.Errorf("%s: %v (%q), want %s naming %s", raw, err, fallback.Reason(err), want[0], want[1])
		}
		if _, ok := nodeanswer.From(err); ok {
			t.Errorf("%s: carries a Node answer; only a hand-back is exact", raw)
		}
	}
	// With null parity on, a null bound is still the schema's own 400 (answered first, §15.2.20).
	_, err := parseWith(t, `{"json":{"priceMax":null}}`, Ports{Price: true, NullParity: true})
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.GetAllInputNull {
		t.Errorf("null priceMax with null parity: %v (answer %+v), want the GetAllInputNull answer", err, a)
	}
}

// priceExpr is paidAccessPriceSql (src/server/services/paid-access-sql.ts), normalized.
const priceExpr = `COALESCE(CASE WHEN jsonb_typeof(pa.terms->'download'->'price') = 'number' THEN (pa.terms->'download'->>'price')::numeric END, CASE WHEN pa.terms->'generation'->'free' IS NULL AND jsonb_typeof(pa.terms->'generation'->'price') = 'number' THEN (pa.terms->'generation'->>'price')::numeric END)`

const (
	priceGated      = `EXISTS (SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" mv ON mv.id = pa."entityId" WHERE pa."entityType" = 'ModelVersion' AND (pa."endsAt" IS NULL OR pa."endsAt" > NOW()) AND mv.status = 'Published'::"ModelStatus" AND mv."modelId" = m.id`
	pricePublic     = ` AND mv.availability = 'Public'::"Availability"`
	priceFreeHead   = `EXISTS (SELECT 1 FROM "ModelVersion" fv WHERE fv."modelId" = m.id AND fv.status = 'Published'::"ModelStatus"`
	priceFreePublic = ` AND fv.availability = 'Public'::"Availability"`
	priceFreeTail   = ` AND NOT EXISTS (SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" mv ON mv.id = pa."entityId" WHERE pa."entityType" = 'ModelVersion' AND (pa."endsAt" IS NULL OR pa."endsAt" > NOW()) AND mv.status = 'Published'::"ModelStatus" AND mv.id = fv.id))`
	// onSaleTail ends the onSale clause, which Node pushes just before the price range; the
	// non-moderator's availability clause comes just after it.
	onSaleTail       = `AND (s."canceledAt" IS NULL OR s."canceledAt" > NOW()))`
	notPrivateClause = `mm."availability" != 'Private'::"Availability"`
)

var placeholderRe = regexp.MustCompile(`\$(\d+)`)

// The clause, its place and its bound values. Each case compares the whole statement with the same
// query without a price: the price adds exactly the named clause (placeholders written `$?`) between
// the onSale clause and the availability clause, binds exactly the listed values, in order, and
// changes nothing else.
func TestBuildPriceRange(t *testing.T) {
	min100, max500, max0, max600, max100 := 100, 500, 0, 600, 100
	for _, c := range []struct {
		name        string
		min         int
		max         *int
		hidePrivate bool
		clause      string // "" = the statement is unchanged
		args        []any
	}{
		{"minimum only, private models hidden", min100, nil, true,
			priceGated + pricePublic + ` AND ` + priceExpr + ` >= $?)`, []any{100}},
		{"both bounds, private models shown", min100, &max500, false,
			priceGated + ` AND ` + priceExpr + ` >= $? AND ` + priceExpr + ` <= $?)`, []any{100, 500}},
		{"maximum of 0, private models hidden: the free arm", 0, &max0, true,
			`(` + priceFreeHead + priceFreePublic + priceFreeTail + ` OR ` + priceGated + pricePublic + ` AND ` + priceExpr + ` <= $?))`, []any{0}},
		{"maximum only, private models shown", 0, &max600, false,
			`(` + priceFreeHead + priceFreeTail + ` OR ` + priceGated + ` AND ` + priceExpr + ` <= $?))`, []any{600}},
		{"a maximum below the minimum: both bound as sent", 500, &max100, true,
			priceGated + pricePublic + ` AND ` + priceExpr + ` >= $? AND ` + priceExpr + ` <= $?)`, []any{500, 100}},
		{"a minimum of 0 and no maximum: no clause", 0, nil, true, "", nil},
	} {
		base := PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, OnSale: true, HidePrivate: c.hidePrivate,
			ExcludedUserIDs: []int{42}}
		plain := build(t, base)
		q := base
		q.PriceMin, q.PriceMax = c.min, c.max
		got := build(t, q)
		gotText, plainText := norm(got.Text), norm(plain.Text)
		anon := func(s string) string { return placeholderRe.ReplaceAllString(s, "$$?") }
		if c.clause == "" {
			if gotText != plainText || !reflect.DeepEqual(got.Args, plain.Args) {
				t.Errorf("%s: statement changed:\n%s %v\nwant\n%s %v", c.name, gotText, got.Args, plainText, plain.Args)
			}
			continue
		}
		inserted := c.clause + ` AND `
		if n := strings.Count(anon(gotText), inserted); n != 1 || strings.Replace(anon(gotText), inserted, "", 1) != anon(plainText) {
			t.Errorf("%s: want %q added once and nothing else:\n%s\nplain\n%s", c.name, inserted, anon(gotText), anon(plainText))
			continue
		}
		if !strings.Contains(anon(gotText), onSaleTail+` AND `+inserted+notPrivateClause) {
			t.Errorf("%s: the clause is not between onSale and the availability clause:\n%s", c.name, gotText)
		}
		// The clause's own placeholders, in order: each binds the listed value; the rest of the
		// arguments are the plain query's.
		clauseRe := regexp.MustCompile(strings.ReplaceAll(regexp.QuoteMeta(inserted), `\$\?`, `\$(\d+)`))
		found := clauseRe.FindStringSubmatch(gotText)
		if len(found) != len(c.args)+1 {
			t.Errorf("%s: the clause's placeholders not found in\n%s", c.name, gotText)
			continue
		}
		var idx []int
		for _, s := range found[1:] {
			n, _ := strconv.Atoi(s)
			idx = append(idx, n-1)
		}
		var bound, rest []any
		for i, a := range got.Args {
			if slices.Contains(idx, i) {
				bound = append(bound, a)
			} else {
				rest = append(rest, a)
			}
		}
		if !reflect.DeepEqual(bound, c.args) || !reflect.DeepEqual(rest, plain.Args) {
			t.Errorf("%s: binds %v (others %v), want %v (others %v)", c.name, bound, rest, c.args, plain.Args)
		}
	}
}

// The input reaches the page query (Serve → servePage → PageQuery): the bounds are bound, and the
// versions the arms read are held to Public exactly when private models are hidden (an `ids` list,
// even an empty one, shows them).
func TestServePriceReachesQuery(t *testing.T) {
	for _, c := range []struct {
		name       string
		hasIDs     bool
		wantPublic bool
	}{
		{"private models hidden", false, true},
		{"ids present: private models shown", true, false},
	} {
		e := newEnv([]testRow{})
		in := baseInput()
		max := 500
		in.PriceMin, in.PriceMax, in.HasIDs = 100, &max, c.hasIDs
		if _, err := serve(t, e, in, nil); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(e.queries) != 1 {
			t.Fatalf("%s: %d page queries, want 1", c.name, len(e.queries))
		}
		q := norm(e.queries[0])
		gated := priceGated + ` AND ` + priceExpr + ` >= $`
		if c.wantPublic {
			gated = priceGated + pricePublic + ` AND ` + priceExpr + ` >= $`
		}
		if !strings.Contains(q, gated) {
			t.Errorf("%s: no %q in\n%s", c.name, gated, q)
		}
		if !slices.Contains(e.args[0], any(100)) || !slices.Contains(e.args[0], any(500)) {
			t.Errorf("%s: args %v, want 100 and 500 bound", c.name, e.args[0])
		}
	}
	// No price, no clause: the page query reads no list price.
	e := newEnv([]testRow{})
	if _, err := serve(t, e, baseInput(), nil); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(e.queries[0], "terms->") {
		t.Errorf("no price, yet a price clause:\n%s", norm(e.queries[0]))
	}
}

// Invariant guard against drift (true at this port): the Node text this port transcribes is still
// the app's. The schema's bounds and the clause's condition are pinned as whole lines, and Go's
// paidAccessPriceSQL must equal paidAccessPriceSql's text, whitespace normalized. A change to any of
// them fails here, so the port is re-read rather than silently answering with an old bound.
func TestPriceNodeSourcePinned(t *testing.T) {
	const root = "../../../../"
	schemaB, err1 := os.ReadFile(root + "src/server/schema/model.schema.ts")
	svcB, err2 := os.ReadFile(root + "src/server/services/model.service.ts")
	sqlB, err3 := os.ReadFile(root + "src/server/services/paid-access-sql.ts")
	if err := errors.Join(err1, err2, err3); err != nil {
		t.Fatal(err)
	}
	schema := string(schemaB)
	for _, line := range []string{
		"const MAX_PRICE_FILTER = 10_000_000;",
		"  priceMin: numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)).optional(),",
		"  priceMax: numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)).optional(),",
	} {
		if !strings.Contains(schema, "\n"+line+"\n") {
			t.Errorf("model.schema.ts no longer has the line %q", line)
		}
	}
	if maxPriceFilter != 10_000_000 {
		t.Errorf("maxPriceFilter %d, want MAX_PRICE_FILTER 10_000_000", maxPriceFilter)
	}
	if svc := string(svcB); strings.Count(svc, "\n  if (priceMin || priceMax != null) {\n") != 1 {
		t.Error("getModelsRaw no longer has the line `if (priceMin || priceMax != null) {` once")
	}
	sqlSrc := string(sqlB)
	const head = "export const paidAccessPriceSql = Prisma.sql`"
	i := strings.Index(sqlSrc, head)
	if i < 0 {
		t.Fatal("paid-access-sql.ts no longer exports paidAccessPriceSql as a Prisma.sql template")
	}
	body := sqlSrc[i+len(head):]
	end := strings.Index(body, "`")
	if end < 0 {
		t.Fatal("paidAccessPriceSql's template does not end")
	}
	body = body[:end]
	if norm(body) != norm(paidAccessPriceSQL) || norm(body) != priceExpr {
		t.Errorf("paidAccessPriceSql is now\n%s\nfeed-go's\n%s", norm(body), norm(paidAccessPriceSQL))
	}
}
