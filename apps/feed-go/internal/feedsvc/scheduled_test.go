package feedsvc

import "testing"

// `scheduled: true` as mapSearchInputToFeedQuery reads it (`visibility: 'scheduled'`): refused
// without a creator scope, after the model scope and the types and before the cursor, so Node answers
// such a page empty even where its cursor would be a 400; with one, sent as `visibility=scheduled`
// right after `model3dIds`.
func TestMapScheduled(t *testing.T) {
	for _, c := range []struct {
		name     string
		q        Query
		reason   string
		rejected bool
	}{
		{"a version gallery", Query{BrowsingLevel: 1, ModelVersionID: 9, Scheduled: true, Sort: "Newest", Limit: 20}, "flag:scheduled:no-user", false},
		{"before a malformed cursor", Query{BrowsingLevel: 1, ModelVersionID: 9, Scheduled: true, Sort: "Newest", CursorText: "abc"}, "flag:scheduled:no-user", false},
		{"before a too-deep offset", Query{BrowsingLevel: 1, ModelVersionID: 9, Scheduled: true, Sort: "Newest", CursorNum: 20001}, "flag:scheduled:no-user", false},
		{"after the model scope", Query{BrowsingLevel: 1, ModelID: 7, Scheduled: true, Sort: "Newest"}, "modelId", false},
		{"after an unknown sort", Query{BrowsingLevel: 1, ModelVersionID: 9, Scheduled: true, Sort: "Random"}, "sort:Random", true},
		{"after the types", Query{BrowsingLevel: 1, ModelVersionID: 9, Scheduled: true, Sort: "Newest", Types: []string{"gif"}}, "types:gif", false},
	} {
		got, refusal := Map(c.q)
		if refusal == nil || refusal.Reason != c.reason || refusal.Rejected != c.rejected {
			t.Errorf("%s: got %q refusal %+v, want %q rejected=%v", c.name, got, refusal, c.reason, c.rejected)
		}
	}

	q := Query{BrowsingLevel: 1, UserID: 2112901, Model3DID: 5, Scheduled: true, Sort: "Newest", Limit: 2}
	const want = "levels=1&userIds=2112901&model3dIds=5&visibility=scheduled&sort=newest&limit=2"
	if got, refusal := Map(q); refusal != nil || got != want {
		t.Fatalf("with a creator: got %q refusal %+v, want %q", got, refusal, want)
	}
	q.Scheduled = false
	if got, refusal := Map(q); refusal != nil || got != "levels=1&userIds=2112901&model3dIds=5&sort=newest&limit=2" {
		t.Fatalf("control without scheduled: got %q refusal %+v", got, refusal)
	}
}
