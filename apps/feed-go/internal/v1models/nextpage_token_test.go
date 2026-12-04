package v1models

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// A list request answered for an API key Node searches as signed out (DESIGN.md §16.12) carries the
// key in its query: getNextPage spreads req.query, so nextPage repeats `token` in its place, encoded
// as QS.stringify encodes it, and the rest of the body is the signed-out one. Over the fixture whose
// answer has a nextPage with a real cursor (Node's query `limit=2&foo=bar`), with a token added at two
// positions and in two spellings (one QS.stringify re-escapes), the body must be the fixture's with
// only nextPage's query changed, to these literal strings.
func TestNextPageKeepsTheQueryToken(t *testing.T) {
	const base = `"nextPage":"http://localhost:3000/api/v1/models?limit=2&foo=bar&cursor=300%7C999%7C5103"`
	for _, c := range []struct{ query, nextPage string }{
		{"limit=2&token=k-read&foo=bar", `"nextPage":"http://localhost:3000/api/v1/models?limit=2&token=k-read&foo=bar&cursor=300%7C999%7C5103"`},
		{"limit=2&foo=bar&token=a%2Bb~_.", `"nextPage":"http://localhost:3000/api/v1/models?limit=2&foo=bar&token=a%2Bb~_.&cursor=300%7C999%7C5103"`},
	} {
		fx := goldenLoad(t, filepath.Join(goldenDir, "list-defaults-lookahead.json"))
		if fx.Request.Query != "limit=2&foo=bar" || fx.Expect.Body == nil || !strings.Contains(*fx.Expect.Body, base) {
			t.Fatalf("the fixture changed: query %q, body %v", fx.Request.Query, fx.Expect.Body)
		}
		fx.Request.Query = c.query
		env := goldenSetup(t, fx)
		ans, err := goldenServe(context.Background(), env, fx)
		if err != nil {
			t.Fatalf("%s: %v (%s)", c.query, err, fallback.Reason(err))
		}
		got, err := superjson.Plain(ans.Body)
		if err != nil {
			t.Fatal(err)
		}
		if want := strings.Replace(*fx.Expect.Body, base, c.nextPage, 1); string(got) != want {
			t.Errorf("%s:\n go:   %s\n want: %s", c.query, got, want)
		}
	}
}
