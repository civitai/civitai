package v1models

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The not-found answer is marked, so the public route can hand it to Node (a 404 there); a found
// model is not.
func TestServeDetailMarksNotFound(t *testing.T) {
	w := newTestWorld()
	ans, err := detailOf(t, w)
	if err != nil || ans.NotFound {
		t.Fatalf("found model: NotFound %v (%v)", ans != nil && ans.NotFound, err)
	}
	w = newTestWorld()
	w.modelRow = nil
	ans, err = detailOf(t, w)
	if err != nil || !ans.NotFound {
		t.Fatalf("missing model: NotFound %v (%v)", ans != nil && ans.NotFound, err)
	}
	if body, _ := superjson.Plain(ans.Body); string(body) != `{"error":"No model with id 5001"}` {
		t.Errorf("not-found body %s", body)
	}
}
