package modelfeed

import (
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// Two of model.getAll's hand-backs, ported behind their own default-off switches:
//
//   - a creator name the replica has no user for (`model-username-miss`; FEED_GO_GETALL_SERVE_USERNAME_MISS,
//     Deps.Primary): getModelsRaw (src/server/services/model.service.ts) reads
//     `(await dbRead.user.findUnique(userFindArgs)) ?? (await dbWrite.user.findUnique(userFindArgs))` and
//     throws throwNotFoundError('User not found') when both miss;
//   - a text `query` beside a creator name and no `ids` (`input-query`, detail `creator`;
//     FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY, Ports.CreatorQuery): getModelsRaw's
//     `const nameQuery = query && (username || user) && !ids ? query : undefined;` skips the search index and
//     pushes `m."name" ILIKE ${ilikeContains(nameQuery)}` right after the creator filter
//     (src/server/utils/ilike.ts: `%${text with \, % and _ backslash-escaped}%`).
//
// A `query` holding U+FFFD (a lone surrogate the JSON decoder replaced) stays `input-query`, detail
// `replacement-char`.

// creatorQueryPorts is Query with the creator-name port, as the switches run in production.
var creatorQueryPorts = Ports{Query: true, CreatorQuery: true, IDs: true}

// The two `input-query` hand-backs carry a detail naming which they are; with the creator port on,
// a creator query is read as nameQuery (Query keeps the text), and `ids` present at all, `[]`
// included, keeps the search instead (`!ids`).
func TestCreatorQueryParse(t *testing.T) {
	for _, c := range []struct {
		name, raw string
		ports     Ports
		detail    string // the input-query fallback's safe detail ("" = parsed)
		nameQuery string
	}{
		{"creator, port off", `{"json":{"query":"cat","username":"Artist One"}}`, Ports{Query: true}, "creator", ""},
		{"user, port off", `{"json":{"query":"cat","user":"artist"}}`, Ports{Query: true}, "creator", ""},
		{"replacement char, port off", `{"json":{"query":"ca�t"}}`, Ports{Query: true}, "replacement-char", ""},
		{"replacement char beside a creator, port on", `{"json":{"query":"ca�t","username":"a"}}`, creatorQueryPorts, "replacement-char", ""},
		{"creator, port on", `{"json":{"query":"cat","username":"Artist One"}}`, creatorQueryPorts, "", "cat"},
		{"user, port on", `{"json":{"query":"Cat 5%_x","user":"artist"}}`, creatorQueryPorts, "", "Cat 5%_x"},
		{"creator beside an empty ids, port on: the search", `{"json":{"query":"cat","username":"a","ids":[]}}`, creatorQueryPorts, "", ""},
		{"username slugified to nothing, user empty: the search", `{"json":{"query":"cat","username":"!!"}}`, creatorQueryPorts, "", ""},
		{"empty query beside a creator: no query", `{"json":{"query":"","username":"a"}}`, creatorQueryPorts, "", ""},
	} {
		in, err := parseWith(t, c.raw, c.ports)
		if c.detail != "" {
			var fe *fallback.Error
			if fallback.Reason(err) != "input-query" || !errors.As(err, &fe) || fe.Safe != c.detail {
				t.Errorf("%s: %v (%q), want input-query detail %q", c.name, err, fallback.Reason(err), c.detail)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v (%q)", c.name, err, fallback.Reason(err))
			continue
		}
		if in.NameQuery != c.nameQuery {
			t.Errorf("%s: NameQuery %q, want %q", c.name, in.NameQuery, c.nameQuery)
		}
		if strings.Contains(c.raw, `"query":"cat"`) && in.Query != "cat" {
			t.Errorf("%s: Query %q, want the text kept", c.name, in.Query)
		}
	}
	// Query off: `query` is still the unsupported key's hand-back, creator or not.
	if _, err := parseWith(t, `{"json":{"query":"cat","username":"a"}}`, Ports{CreatorQuery: true}); fallback.Reason(err) != "input-query" {
		t.Errorf("query port off: %v, want input-query", err)
	}
}

// The clause, its place and its bind: right after the creator filter, `m."name" ILIKE $n` bound to
// ilikeContains(nameQuery) (each value below is the literal Node's ilikeContains returns for it).
func TestBuildNameQuery(t *testing.T) {
	for _, c := range []struct{ query, bind string }{
		{"cat", "%cat%"},
		{"Cat 5%_x", `%Cat 5\%\_x%`},
		{`back\slash`, `%back\\slash%`},
		{"%", `%\%%`},
	} {
		base := PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, TargetUserID: 1003}
		plain := build(t, base)
		q := base
		q.NameQuery = c.query
		got := build(t, q)
		gotText, plainText := norm(got.Text), norm(plain.Text)
		if n := strings.Count(gotText, `m."name" ILIKE`); n != 1 {
			t.Errorf("%q: %d ILIKE clauses in\n%s", c.query, n, gotText)
			continue
		}
		i := strings.Index(gotText, `mm."userId" = $`)
		j := strings.Index(gotText, `m."name" ILIKE $`)
		if i < 0 || j < i || !strings.HasPrefix(gotText[i:], `mm."userId" = $`) {
			t.Errorf("%q: the clause is not after the creator filter:\n%s", c.query, gotText)
		}
		if mid := gotText[i:j]; strings.Count(mid, " AND ") != 1 {
			t.Errorf("%q: the clause does not follow the creator filter directly: %q", c.query, mid)
		}
		if len(got.Args) != len(plain.Args)+1 {
			t.Fatalf("%q: %d args, want %d", c.query, len(got.Args), len(plain.Args)+1)
		}
		var bound []any
		for _, a := range got.Args {
			if s, ok := a.(string); ok && strings.HasPrefix(s, "%") {
				bound = append(bound, s)
			}
		}
		if !reflect.DeepEqual(bound, []any{c.bind}) {
			t.Errorf("%q: binds %v, want [%q]", c.query, bound, c.bind)
		}
		// Nothing else changes: the statement without the clause is the plain one, up to renumbered
		// placeholders.
		if anon := func(s string) string { return placeholderRe.ReplaceAllString(s, "$$?") }; strings.Replace(anon(gotText), ` AND m."name" ILIKE $?`, "", 1) != anon(plainText) {
			t.Errorf("%q: more than the clause changed:\n%s\nplain\n%s", c.query, gotText, plainText)
		}
	}
	if q := norm(build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, TargetUserID: 1003}).Text); strings.Contains(q, "ILIKE") {
		t.Errorf("no nameQuery, yet an ILIKE:\n%s", q)
	}
}

// A creator query reaches the page query with no search call (getModelsRaw's search runs only for
// `!nameQuery`), even with a search configured; its text still reads as `query` elsewhere.
func TestServeCreatorQuery(t *testing.T) {
	e, s := searchEnv([]int{913}, []testRow{{id: 4, owner: 9, cursor: "a"}})
	e.sources.users["artist"] = 9
	in, err := parseWith(t, `{"json":{"query":"Cat_1","username":"artist","limit":2,"browsingLevel":31}}`, creatorQueryPorts)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if _, err := serve(t, e, in, nil); err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	if len(s.reqs) != 0 {
		t.Fatalf("searched %d time(s), want none", len(s.reqs))
	}
	q := norm(e.queries[0])
	if !strings.Contains(q, `m."name" ILIKE $`) || strings.Contains(q, `::int4[])`) {
		t.Fatalf("page query: want the name clause and no search ids:\n%s", q)
	}
	found := false
	for _, a := range e.args[0] {
		if a == `%Cat\_1%` {
			found = true
		}
	}
	if !found {
		t.Fatalf("args %v, want %q bound", e.args[0], `%Cat\_1%`)
	}
}

// primaryUsers is a primary database holding the users named.
func primaryUsers(users map[string]int, reads *int) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: `SELECT id FROM "User" WHERE username = $1`, Rows: func(args []any) (*testkit.Rows, error) {
		*reads++
		if id, ok := users[args[0].(string)]; ok {
			return testkit.NewRows([]string{"id"}, []any{id}), nil
		}
		return testkit.NewRows([]string{"id"}), nil
	}}}}
}

// A creator name the replica misses: without the primary read it is the hand-back as before; with it,
// a user there is the creator filter, and none is getModelsRaw's 404 `User not found` (the
// `model-username-miss` reason, marked with the answer); a replica hit never reads the primary.
func TestServeUsernameMissPrimary(t *testing.T) {
	notFound := nodeanswer.Answer{Kind: nodeanswer.GetAllUserNotFound, Status: http.StatusNotFound,
		TRPCCode: "NOT_FOUND", TRPCMessage: "User not found"}
	for _, c := range []struct {
		name      string
		replica   map[string]int
		primary   map[string]int // nil = no primary read wired
		user      string
		reason    string
		answer    *nodeanswer.Answer
		target    int // want `mm."userId"` bound to it
		wantReads int
	}{
		{"replica miss, no primary", nil, nil, "fresh", "model-username-miss", nil, 0, 0},
		{"replica miss, primary hit", nil, map[string]int{"fresh": 1009}, "fresh", "", nil, 1009, 1},
		{"replica miss, primary miss", nil, map[string]int{}, "fresh", "model-username-miss", &notFound, 0, 1},
		{"replica hit", map[string]int{"fresh": 1003}, map[string]int{"fresh": 1009}, "fresh", "", nil, 1003, 0},
	} {
		e := newEnv([]testRow{})
		for k, v := range c.replica {
			e.sources.users[k] = v
		}
		reads := 0
		if c.primary != nil {
			e.deps.Primary = primaryUsers(c.primary, &reads)
		}
		in := baseInput()
		in.Username = c.user
		_, err := serve(t, e, in, nil)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		a, marked := nodeanswer.From(err)
		if (c.answer != nil) != marked || (c.answer != nil && !reflect.DeepEqual(a, *c.answer)) {
			t.Errorf("%s: answer %+v (marked %v), want %+v", c.name, a, marked, c.answer)
		}
		if reads != c.wantReads {
			t.Errorf("%s: %d primary reads, want %d", c.name, reads, c.wantReads)
		}
		if c.target == 0 {
			continue
		}
		if len(e.queries) != 1 || !strings.Contains(norm(e.queries[0]), `mm."userId" = $`) {
			t.Errorf("%s: no creator filter", c.name)
			continue
		}
		bound := false
		for _, v := range e.args[0] {
			if v == c.target {
				bound = true
			}
		}
		if !bound {
			t.Errorf("%s: args %v, want %d bound", c.name, e.args[0], c.target)
		}
	}
	// A failed primary read is the compute's error, never a 404.
	e := newEnv([]testRow{})
	e.deps.Primary = &testkit.DB{Routes: []testkit.Route{{Match: `"User"`, Rows: func([]any) (*testkit.Rows, error) {
		return nil, errors.New("primary down")
	}}}}
	in := baseInput()
	in.Username = "fresh"
	if _, err := serve(t, e, in, nil); err == nil || isNodeAnswer(err) {
		t.Errorf("primary error: %v, want the error unmarked", err)
	}
}

func isNodeAnswer(err error) bool {
	_, ok := nodeanswer.From(err)
	return ok
}
