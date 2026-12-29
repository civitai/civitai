package feed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The paging guard's fallback carries Node's 429 (src/pages/api/v1/images/index.ts: "Enforce new
// paging limit", written before the handler's own Cache-Control, so with the wrapper's), the reason
// unchanged. Red before the change: the fallback carried no answer (nodeanswer.From false).
func TestServeV1PageLimitCarriesNodes429(t *testing.T) {
	f := newV1Fixture(nil)
	_, err := serveV1(t, f, "page=11&limit=100", nil)
	if fallback.Reason(err) != "v1-page-limit" {
		t.Fatalf("reason %q, want v1-page-limit", fallback.Reason(err))
	}
	a, ok := nodeanswer.From(err)
	if !ok {
		t.Fatal("v1-page-limit carries no answer")
	}
	want := nodeanswer.Answer{
		Kind:   nodeanswer.V1ImagesPageLimit,
		Status: 429,
		Body:   []byte(`{"error":"You've requested too many pages, please use cursors instead"}`),
	}
	if a.Kind != want.Kind || a.Status != want.Status || string(a.Body) != string(want.Body) || a.CacheControl != "" || a.Preflight {
		t.Fatalf("answer %+v (body %s), want %+v (body %s)", a, a.Body, want, want.Body)
	}
	// Control: within the guard, no answer and no fallback.
	if _, err := serveV1(t, f, "page=10&limit=100", nil); err != nil {
		if _, ok := nodeanswer.From(err); ok {
			t.Fatalf("page*limit = 1000 carries an answer: %v", err)
		}
	}
}

// A feed cursor the mapper refuses is Node's 400 (getImagesFromFeedServiceForRest: "This cursor
// cannot be continued with these filters", through handleEndpointError's `{message}` under noStore).
// Red before the change: no answer on the `feed-refused` fallback.
func TestServeV1FeedRefusedCarriesNodes400(t *testing.T) {
	f := newV1Fixture(nil)
	_, err := serveV1(t, f, "requiringMeta=true&cursor=feed%3A1%3A2", nil)
	if fallback.Reason(err) != "feed-refused" {
		t.Fatalf("reason %q, want feed-refused", fallback.Reason(err))
	}
	a, ok := nodeanswer.From(err)
	if !ok {
		t.Fatal("feed-refused carries no answer")
	}
	if a.Kind != nodeanswer.V1ImagesFeedRefused || a.Status != 400 || a.CacheControl != "no-store, max-age=0" || a.Preflight ||
		string(a.Body) != `{"message":"This cursor cannot be continued with these filters"}` {
		t.Fatalf("answer %+v (body %s)", a, a.Body)
	}
}

// Each refusal's text, as answerWithoutFeed and getImagesFromFeedServiceForRest write it
// (src/server/services/image.service.ts), the feed cursor's first whatever the reason; a reason with
// no text, or a sort name that is not plain ASCII, carries no answer.
func TestFeedRefusedAnswerTexts(t *testing.T) {
	for _, c := range []struct {
		reason     string
		feedCursor bool
		body       string // "" = no answer
	}{
		{"flag:requiringMeta", true, `{"message":"This cursor cannot be continued with these filters"}`},
		{"offset>20000", true, `{"message":"This cursor cannot be continued with these filters"}`},
		{"sort:Most Comments", false, `{"message":"Sort \"Most Comments\" is not supported"}`},
		{"sort:none", false, `{"message":"Sort \"none\" is not supported"}`},
		{"sort:plays:types", false, `{"message":"Sort \"Most Played\" is only for songs"}`},
		{"offset>20000", false, `{"message":"This feed cannot be paged this far; narrow the filters"}`},
		{"cursor:unparsed", false, `{"message":"Malformed cursor; pass the nextCursor from the previous page"}`},
		{"offset>19999", false, ""},
		{"flag:requiringMeta", false, ""},
		{"sort:Café", false, ""},
		{"sort:a\tb", false, ""},
		{`sort:a\b`, false, `{"message":"Sort \"a\\b\" is not supported"}`},
	} {
		a, ok := feedRefusedAnswer(c.reason, c.feedCursor)
		if c.body == "" {
			if ok {
				t.Errorf("%q feedCursor=%v: answer %s, want none", c.reason, c.feedCursor, a.Body)
			}
			continue
		}
		if !ok || string(a.Body) != c.body || a.Status != 400 || a.CacheControl != "no-store, max-age=0" || a.Kind != nodeanswer.V1ImagesFeedRefused {
			t.Errorf("%q feedCursor=%v: %+v (body %s) ok=%v, want body %s", c.reason, c.feedCursor, a, a.Body, ok, c.body)
		}
	}
}
