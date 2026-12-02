package v1models

import (
	"math"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// `/api/v1/models/[id]`'s schema read as the handler reads it (Config.AnswerID,
// FEED_GO_V1_MODELS_ID_ANSWER_ID): `z.object({ id: z.coerce.number().int().gt(0).lte(2147483647) })`
// over the path segment, Number() of it, and on a refusal the handler's
// `res.status(400).json({ error: z.prettifyError(err) })`, written before it sets `private, no-store`
// (so under the wrapper's Cache-Control).

// The 400 bodies of the refusals decided here, as civitai.com answered them (2026-12-01; `[x]` the
// segment): NaN (`[abc]`, `[1_0]`), an infinity (`[Infinity]`, `[+Infinity]`; `[-Infinity]`; `[1e400]`
// too, but ParseFloat does not read it, so it is handed back),
// any fraction (`[1.5]`, `[-0.5]`, `[3000000000.5]`: the int check alone), an integer below 1 (`[0]`,
// `[-0]`, `[%20]`, `[-2147483649]`), one past INT4_MAX (`[2147483648]`, `[1.5e10]`,
// `[9007199254740991]`), and one past Number.MAX_SAFE_INTEGER either way (`[9007199254740992]`,
// `[99999999999999999999]`; `[-9007199254740992]`: two issues each).
const (
	idBodyNaN         = `{"error":"✖ Invalid input: expected number, received NaN\n  → at id"}`
	idBodyInf         = `{"error":"✖ Invalid input: expected number, received Infinity\n  → at id"}`
	idBodyNegInf      = `{"error":"✖ Invalid input: expected number, received -Infinity\n  → at id"}`
	idBodyNotInt      = `{"error":"✖ Invalid input: expected int, received number\n  → at id"}`
	idBodyTooSmall    = `{"error":"✖ Too small: expected number to be >0\n  → at id"}`
	idBodyTooBig      = `{"error":"✖ Too big: expected number to be <=2147483647\n  → at id"}`
	idBodyUnsafe      = `{"error":"✖ Too big: expected int to be <=9007199254740991\n  → at id\n✖ Too big: expected number to be <=2147483647\n  → at id"}`
	idBodyUnsafeSmall = `{"error":"✖ Too small: expected int to be >=-9007199254740991\n  → at id\n✖ Too small: expected number to be >0\n  → at id"}`
)

// maxSafeInteger is Number.MAX_SAFE_INTEGER.
const maxSafeInteger = 1<<53 - 1

// ParseIDAnswered is ParseID with the segment read as Number() reads it: an integer in 1 .. INT4_MAX
// in any spelling Number() takes (`0x10`, `0b11`, `1e3`, `00012`, surrounding ASCII whitespace) is the
// id; a spelling the schema refuses is the `v1-models-id` fallback marked with the handler's 400
// (nodeanswer.V1ModelsIDInvalid). A segment jsNumber does not decide (non-ASCII, a literal ParseFloat
// cannot read) is `v1-models-id-unread`; an empty one (not this route's) the plain fallback.
func ParseIDAnswered(segment string) (int, error) {
	if id, err := ParseID(segment); err == nil {
		return id, nil
	}
	fb := fallback.New("v1-models-id")
	if segment == "" {
		return 0, fb
	}
	n, ok := jsNumber(segment)
	if !ok {
		return 0, fallback.New("v1-models-id-unread")
	}
	body := ""
	switch {
	case math.IsNaN(n):
		body = idBodyNaN
	case math.IsInf(n, 1):
		body = idBodyInf
	case math.IsInf(n, -1):
		body = idBodyNegInf
	case n != math.Trunc(n):
		body = idBodyNotInt
	case n > maxSafeInteger:
		body = idBodyUnsafe
	case n < -maxSafeInteger:
		body = idBodyUnsafeSmall
	case n < 1:
		body = idBodyTooSmall
	case n > int4Max:
		body = idBodyTooBig
	default:
		return int(n), nil
	}
	return 0, nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: nodeanswer.V1ModelsIDInvalid, Status: 400, Body: []byte(body)})
}
