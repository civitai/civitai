package searchhydration

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

func TestParseInput(t *testing.T) {
	ids, err := ParseInput(map[string]any{"ids": []any{json.Number("30"), json.Number("7"), json.Number("7")}, "authed": true})
	if err != nil || !reflect.DeepEqual(ids, []int{30, 7, 7}) {
		t.Fatalf("valid input: %v, %v", ids, err)
	}
	max := make([]any, 200)
	for i := range max {
		max[i] = json.Number("1")
	}
	if _, err := ParseInput(map[string]any{"ids": max}); err != nil {
		t.Errorf("200 ids: %v", err)
	}
	for name, c := range map[string]struct {
		raw    map[string]any
		reason string
	}{
		"no ids":         {map[string]any{}, "input-invalid"},
		"empty":          {map[string]any{"ids": []any{}}, "input-invalid"},
		"201 ids":        {map[string]any{"ids": append(append([]any{}, max...), json.Number("1"))}, "input-invalid"},
		"not an array":   {map[string]any{"ids": json.Number("7")}, "input-invalid"},
		"a string id":    {map[string]any{"ids": []any{"7"}}, "input-invalid"},
		"a null id":      {map[string]any{"ids": []any{nil}}, "input-invalid"},
		"an unknown key": {map[string]any{"ids": []any{json.Number("7")}, "x": 1}, "input-unknown-key"},
		"fractional":     {map[string]any{"ids": []any{json.Number("1.5")}}, ReasonID},
		"zero":           {map[string]any{"ids": []any{json.Number("0")}}, ReasonID},
		"negative":       {map[string]any{"ids": []any{json.Number("-3")}}, ReasonID},
		"past int4":      {map[string]any{"ids": []any{json.Number("2147483648")}}, ReasonID},
		"int4 then bad":  {map[string]any{"ids": []any{json.Number("2147483647"), json.Number("-1")}}, ReasonID},
	} {
		if _, err := ParseInput(c.raw); fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, want %s", name, err, c.reason)
		}
	}
}

type fakePictures struct {
	got  []int
	pics map[int]superjson.Object
	err  error
}

func (f *fakePictures) ViewerProfilePictures(_ context.Context, ids []int) (map[int]superjson.Object, error) {
	f.got = ids
	return f.pics, f.err
}

// The answer keys the users in ascending numeric order (a JS object's integer keys), not the input's
// and not the strings' order (100 after 7).
func TestServe(t *testing.T) {
	pic := func(id int) superjson.Object { return superjson.Object{{Key: "userId", Val: id}} }
	f := &fakePictures{pics: map[int]superjson.Object{100: pic(100), 7: pic(7), 12: pic(12)}}
	got, err := Serve(context.Background(), f, []int{100, 12, 7, 55})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := superjson.Serialize(got)
	if want := `{"json":{"profilePictures":{"7":{"userId":7},"12":{"userId":12},"100":{"userId":100}}}}`; string(b) != want {
		t.Errorf("answer %s\nwant %s", b, want)
	}
	if !reflect.DeepEqual(f.got, []int{100, 12, 7, 55}) {
		t.Errorf("asked for %v", f.got)
	}
	empty, err := Serve(context.Background(), &fakePictures{pics: map[int]superjson.Object{}}, []int{1})
	if b, _ := superjson.Serialize(empty); err != nil || string(b) != `{"json":{"profilePictures":{}}}` {
		t.Errorf("no pictures: %s, %v", b, err)
	}
	boom := errors.New("boom")
	if _, err := Serve(context.Background(), &fakePictures{err: boom}, []int{1}); !errors.Is(err, boom) || !strings.Contains(err.Error(), "boom") {
		t.Errorf("a read error: %v", err)
	}
}
