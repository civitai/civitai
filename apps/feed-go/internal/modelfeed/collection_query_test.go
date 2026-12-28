package modelfeed

import (
	"errors"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// A text `query` beside a `collectionId` and no creator (FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY,
// Ports.CollectionQuery). civitai#11864 widened getModelsRaw's
//
//	const nameQuery = query && (username || user || collectionId) && !ids ? query : undefined;
//
// so the profile folder search (FolderSearchResults: `{ collectionId, query, sort: Newest }`) skips the
// search index and gets the same `m."name" ILIKE ${ilikeContains(nameQuery)}` a creator's list gets,
// pushed at the same place (after the creator block, before the collection's semi-join and read check,
// which are unchanged).

var collectionQueryPorts = Ports{Query: true, CollectionQuery: true, IDs: true, RecentlyAdded: true}

func TestCollectionQueryParse(t *testing.T) {
	for _, c := range []struct {
		name, raw string
		ports     Ports
		detail    string // the input-query fallback's safe detail ("" = parsed)
		nameQuery string
	}{
		{"port off", `{"json":{"query":"cat","collectionId":41}}`, Ports{Query: true}, "collection", ""},
		{"port on", `{"json":{"query":"cat","collectionId":41}}`, collectionQueryPorts, "", "cat"},
		{"port on, escaped text kept", `{"json":{"query":"Cat 5%_x","collectionId":41}}`, collectionQueryPorts, "", "Cat 5%_x"},
		{"port on, Recently Added beside the collection", `{"json":{"query":"cat","collectionId":41,"sort":"Recently Added"}}`, collectionQueryPorts, "", "cat"},
		{"port on, ids present ([]): the search", `{"json":{"query":"cat","collectionId":41,"ids":[]}}`, collectionQueryPorts, "", ""},
		{"port on, collectionId 0: no collection, the search", `{"json":{"query":"cat","collectionId":0}}`, collectionQueryPorts, "", ""},
		{"port on, empty query: none", `{"json":{"query":"","collectionId":41}}`, collectionQueryPorts, "", ""},
		{"port on, U+FFFD: still handed back", `{"json":{"query":"ca�t","collectionId":41}}`, collectionQueryPorts, "replacement-char", ""},
		// A creator beside the collection is the creator's shape (its own switch), whatever this one.
		{"creator and collection, creator port off", `{"json":{"query":"cat","collectionId":41,"username":"a"}}`, collectionQueryPorts, "creator", ""},
		{"creator and collection, creator port on", `{"json":{"query":"cat","collectionId":41,"username":"a"}}`,
			Ports{Query: true, CreatorQuery: true}, "", "cat"},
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
	}
}

// A collection query reaches the page query with no search call, even with a search configured: the
// collection's semi-join and the name pattern, bound as ilikeContains escapes it.
func TestServeCollectionQuery(t *testing.T) {
	e, s := searchEnv([]int{913}, []testRow{{id: 4, owner: 9, cursor: "a"}})
	// The collection read check: a Public collection.
	e.db.Routes = append([]testkit.Route{{Match: `FROM "Collection" c`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"read", "userId", "permissions"}, []any{"Public", 9, []string{}}), nil
	}}}, e.db.Routes...)
	in, err := parseWith(t, `{"json":{"query":"Cat_1","collectionId":41,"limit":2,"browsingLevel":31}}`, collectionQueryPorts)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if _, err := serve(t, e, in, nil); err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	if len(s.reqs) != 0 {
		t.Fatalf("searched %d time(s), want none", len(s.reqs))
	}
	if len(e.queries) != 1 {
		t.Fatalf("%d page queries, want 1", len(e.queries))
	}
	q := norm(e.queries[0])
	if !strings.Contains(q, `m."name" ILIKE $`) || !strings.Contains(q, `"CollectionItem" ci`) || strings.Contains(q, `::int4[])`) {
		t.Fatalf("page query: want the name clause, the collection semi-join and no search ids:\n%s", q)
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
