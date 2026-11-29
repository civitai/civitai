package nodeanswer

import (
	"fmt"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// A marked fallback reads as the same fallback (reason, safe detail, text) through the mark, so a
// switch left off hands the request back exactly as before, and the answer is found through a wrap.
func TestWrapKeepsTheFallback(t *testing.T) {
	fb := fallback.Safef("feed-refused", "%d", 7)
	a := Answer{Kind: V1ImagesFeedRefused, Status: 400, Body: []byte(`{"message":"m"}`)}
	err := Wrap(fb, a)
	if fallback.Reason(err) != "feed-refused" || fallback.SafeDetail(err) != "7" || err.Error() != "fallback: feed-refused (7)" {
		t.Fatalf("reason %q detail %q text %q, want feed-refused, 7, the fallback's text", fallback.Reason(err), fallback.SafeDetail(err), err.Error())
	}
	got, ok := From(fmt.Errorf("outer: %w", err))
	if !ok || got.Kind != V1ImagesFeedRefused || got.Status != 400 || string(got.Body) != `{"message":"m"}` {
		t.Fatalf("From through a wrap: %+v ok=%v", got, ok)
	}
	if _, ok := From(fb); ok {
		t.Fatal("an unmarked fallback carries an answer")
	}
}
