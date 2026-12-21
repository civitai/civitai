package v1models

import (
	"context"
	"slices"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_MODELS_ANSWER_IDS: an `ids` value the database refuses as getModelsRaw binds it (an
// integer outside int4, and with FEED_GO_V1_MODELS_SERVE_IDS_NUMBER a fraction) is answered with the
// app's own answer instead of handed back: the driver's error reached handleEndpointError's last
// branch, a 500 with the generic envelope under noStore (src/server/utils/endpoint-helpers.ts and
// rest-error-envelope.ts before the list's Node implementation was deleted; civitai.com answered these
// 500s until then). It is getModelsRaw's statement that fails, so every answer getModelsRaw gives
// before it still comes first, and the statement never runs here. Off, the value is handed back as
// before (`v1-models-ids-db-error`, no answer). Red before the change: every case below with the
// switch on was that hand-back.

// idsRefusedBody is the app's 500, byte for byte: JSON.stringify(restErrorBody('INTERNAL_SERVER_ERROR',
// 'An unexpected error occurred')).
const idsRefusedBody = `{"error":"An unexpected error occurred","message":"An unexpected error occurred","code":"INTERNAL_SERVER_ERROR"}`

func TestServeListIDsRefused(t *testing.T) {
	ctx := context.Background()
	list := func(w *testWorld, q string, edit func(*Deps)) error {
		d := w.deps(t)
		d.Config.AnswerIDs, d.Config.ServeIDsNumber = true, true
		if edit != nil {
			edit(d)
		}
		_, err := ServeList(ctx, d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models", Host: "site.example.test", Serving: true})
		return err
	}
	isRefused := func(err error) bool {
		a, ok := nodeanswer.From(err)
		return ok && a.Kind == nodeanswer.V1ModelsIDsRefused && a.Status == 500 && string(a.Body) == idsRefusedBody &&
			a.CacheControl == "no-store, max-age=0" && reason(err) == "v1-models-ids-db-error"
	}
	for _, q := range []string{
		"ids=3000000000",
		"ids=2147483648",
		// Repeated keys, valid ids beside the refused one.
		"limit=100&nsfw=true&ids=1353533&ids=3000000000&ids=2185645",
		"ids=5001,9999999999",
		// Number() spellings (FEED_GO_V1_MODELS_SERVE_IDS_NUMBER).
		"ids=1.5",
		"ids=-2147483649",
		"ids=5001&ids=1e10",
	} {
		w := newTestWorld()
		err := list(w, q, nil)
		if !isRefused(err) {
			a, _ := nodeanswer.From(err)
			t.Errorf("%s: %v %+v, want the 500", q, err, a)
		}
		if len(w.modelArgs) != 0 {
			t.Errorf("%s: the model statement ran %d times, want never", q, len(w.modelArgs))
		}
	}

	// A NaN part is the schema's 400, which comes before the statement whatever the order of the parts.
	for _, q := range []string{"ids=3000000000,abc", "ids=abc&ids=3000000000"} {
		a, ok := nodeanswer.From(list(newTestWorld(), q, nil))
		if !ok || a.Kind != nodeanswer.V1ModelsInputInvalid || a.Status != 400 {
			t.Errorf("%s: %+v, want the schema's 400", q, a)
		}
	}

	// getModelsRaw's earlier answers come first: the cursor's 400, the missing user's 404, the blocked
	// tag's empty page.
	err := list(newTestWorld(), "sort=Newest&cursor=abc%7C5&ids=3000000000", func(d *Deps) { d.Config.AnswerCursor = true })
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.V1ModelsCursorRefused {
		t.Errorf("cursor: %+v (%v), want the cursor's 400", a, err)
	}
	err = list(newTestWorld(), "username=nobody&ids=3000000000", func(d *Deps) {
		d.Primary, d.Config.ServeUsernameMiss = primaryUsers(nil), true
	})
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.V1ModelsUserNotFound {
		t.Errorf("username: %+v (%v), want the 404", a, err)
	}
	w := newTestWorld()
	w.raw[feed.BlockedTagsKey] = `[{"id":99,"name":"Blocked Thing"}]`
	if err := list(w, "tag=Blocked%20Thing&ids=3000000000", nil); err != nil || len(w.modelArgs) != 0 {
		t.Errorf("blocked tag: %v, statement ran %d times, want the empty page and no statement", err, len(w.modelArgs))
	}

	// A text query: the handler does not read its own `ids` (`ids: query ? searchIds : queryIds`), so
	// the page is the search's.
	w = newTestWorld()
	search := &fakeSearcher{ids: []int{5001}}
	if err := list(w, "query=x&ids=3000000000", func(d *Deps) { d.Config.ServeQuery, d.Search = true, search }); err != nil {
		t.Errorf("text query: %v (%s), want the search's page", err, reason(err))
	}
	if len(w.modelArgs) != 1 || slices.Contains(w.modelArgs[0], any(3000000000)) {
		t.Errorf("text query: statement args %v, want one statement without the refused id", w.modelArgs)
	}

	// Off: handed back as before, no answer, no statement.
	for _, q := range []string{"ids=3000000000", "ids=5001,2147483648"} {
		w := newTestWorld()
		err := list(w, q, func(d *Deps) { d.Config.AnswerIDs = false })
		if _, ok := nodeanswer.From(err); ok || reason(err) != "v1-models-ids-db-error" || len(w.modelArgs) != 0 {
			t.Errorf("off %s: %v, want v1-models-ids-db-error without an answer", q, err)
		}
	}
}
