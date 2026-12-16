package v1models

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_MODELS_ID_ANSWER_ID: the `[id]` path segment read as `z.coerce.number().int().gt(0)
// .lte(2147483647)` reads it. Every body below is civitai.com's for that segment (2026-12-01, `curl
// /api/v1/models/<segment>`), and every served spelling is the model civitai.com answered for it
// (`0x10` model 16, `0b11` model 3, `%2012%20` model 12; `1e3` its 404 for 1000). Red before the
// change: each was the plain `v1-models-id` fallback.
func TestParseIDAnswered(t *testing.T) {
	const (
		nan      = `{"error":"✖ Invalid input: expected number, received NaN\n  → at id"}`
		inf      = `{"error":"✖ Invalid input: expected number, received Infinity\n  → at id"}`
		negInf   = `{"error":"✖ Invalid input: expected number, received -Infinity\n  → at id"}`
		notInt   = `{"error":"✖ Invalid input: expected int, received number\n  → at id"}`
		tooSmall = `{"error":"✖ Too small: expected number to be >0\n  → at id"}`
		tooBig   = `{"error":"✖ Too big: expected number to be <=2147483647\n  → at id"}`
		unsafe   = `{"error":"✖ Too big: expected int to be <=9007199254740991\n  → at id\n✖ Too big: expected number to be <=2147483647\n  → at id"}`
		unsafeLo = `{"error":"✖ Too small: expected int to be >=-9007199254740991\n  → at id\n✖ Too small: expected number to be >0\n  → at id"}`
	)
	for seg, want := range map[string]string{
		"abc": nan, "1_0": nan, "-0x10": nan,
		"Infinity": inf, "+Infinity": inf, "-Infinity": negInf,
		"1.5": notInt, "-1.5": notInt, "0.5": notInt, "-0.5": notInt, "3000000000.5": notInt,
		"0": tooSmall, "-0": tooSmall, " ": tooSmall, "-5": tooSmall, "-2147483649": tooSmall,
		"2147483648": tooBig, "1.5e10": tooBig, "9007199254740991": tooBig,
		"9007199254740992": unsafe, "99999999999999999999": unsafe,
		"-9007199254740992": unsafeLo, "-99999999999999999999": unsafeLo,
	} {
		id, err := ParseIDAnswered(seg)
		a, ok := nodeanswer.From(err)
		if id != 0 || !ok || a.Kind != nodeanswer.V1ModelsIDInvalid || a.Status != 400 || string(a.Body) != want || a.CacheControl != "" {
			t.Errorf("%q: %d %+v, want the 400 %s", seg, id, a, want)
		}
		if fallback.Reason(err) != "v1-models-id" {
			t.Errorf("%q: %v, want it handed back as v1-models-id when the answer is off", seg, err)
		}
	}
	for seg, want := range map[string]int{
		"12": 12, "0x10": 16, "0X10": 16, "0b11": 3, "0o7": 7, "1e3": 1000, "+12": 12, "12.0": 12,
		"\x2012\x20": 12, "\t12\n": 12, "2147483647": 2147483647, "0012": 12,
	} {
		if id, err := ParseIDAnswered(seg); err != nil || id != want {
			t.Errorf("%q: %d %v, want %d", seg, id, err, want)
		}
	}
	// Not decided here: non-ASCII text JS trims or reads its own way, an infinity ParseFloat refuses
	// (`v1-models-id-unread`); an empty segment, not this route's (`v1-models-id`).
	for seg, want := range map[string]string{"12\u00a0": "v1-models-id-unread", "\u0661": "v1-models-id-unread", "1e400": "v1-models-id-unread", "": "v1-models-id"} {
		_, err := ParseIDAnswered(seg)
		if _, ok := nodeanswer.From(err); ok || fallback.Reason(err) != want {
			t.Errorf("%q: %v, want the plain %s fallback", seg, err, want)
		}
	}
}

// ServeDetail reads the segment with ParseIDAnswered only under Config.AnswerID: off, `0x10` and `0`
// are each the plain `v1-models-id` fallback; on, `0x10` is id 16 (here the unconfigured-URLs
// fallback that follows the parse) and `0` the 400.
func TestServeDetailAnswerIDSwitch(t *testing.T) {
	for _, on := range []bool{false, true} {
		d := &Deps{Config: Config{AnswerID: on}}
		_, err := ServeDetail(context.Background(), d, DetailRequest{ID: "0x10"})
		want := "v1-models-id"
		if on {
			want = "v1-models-unconfigured-urls"
		}
		if fallback.Reason(err) != want {
			t.Errorf("on=%v 0x10: %v, want %s", on, err, want)
		}
		_, err = ServeDetail(context.Background(), d, DetailRequest{ID: "0"})
		if _, ok := nodeanswer.From(err); ok != on || fallback.Reason(err) != "v1-models-id" {
			t.Errorf("on=%v 0: %v (answer %v), want v1-models-id with the answer %v", on, err, ok, on)
		}
	}
}
