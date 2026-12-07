package nodeanswer

import (
	"errors"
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

// WithBlockCORS marks the answer a wrapped error carries (seen through a further wrap), keeps its
// fallback, and leaves an error with no answer as it is.
func TestWithBlockCORS(t *testing.T) {
	fb := fallback.New("v1-models-id")
	err := WithBlockCORS(fmt.Errorf("outer: %w", Wrap(fb, Answer{Kind: V1ModelsIDInvalid, Status: 400})))
	a, ok := From(err)
	if !ok || !a.BlockCORS || a.Kind != V1ModelsIDInvalid || fallback.Reason(err) != "v1-models-id" {
		t.Errorf("marked: %+v %v %q, want BlockCORS on the v1-models-id answer", a, ok, fallback.Reason(err))
	}
	if a, ok := From(Wrap(fb, Answer{Kind: V1ModelsIDInvalid})); !ok || a.BlockCORS {
		t.Errorf("unmarked: %+v, want BlockCORS off", a)
	}
	if got := WithBlockCORS(fb); !errors.Is(got, fb) {
		t.Errorf("no answer: %v, want the same error back", got)
	}
}
