package modelfeed

import (
	"encoding/json"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// unknownKeys is the check for keys outside the schema (and the tRPC client's own keys). Off (strip
// false), the first one, in sorted order, is the `input-unknown-key` fallback. On, zod's object schema
// strips such a key, so it is read as absent, except a key named after an Object.prototype member
// (feed.JSObjectPrototypeKey), which still falls back: superjson and the JS object the app builds do
// not treat those names as ordinary own keys everywhere, and no client sends one.
func unknownKeys(m map[string]any, strip bool) error {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	if !strip {
		if k, ok := modelsSchema.Unknown(keys, trpcTransportKeys); ok {
			return fallback.NewfSafe("input-unknown-key", fallback.Token(k), "%s", k)
		}
		return nil
	}
	for _, k := range keys {
		if !modelsSchema.Has(k) && !trpcTransportKeys[k] && feed.JSObjectPrototypeKey(k) {
			return fallback.NewfSafe("input-unknown-key", fallback.Token(k), "%s", k)
		}
	}
	return nil
}

// pageAnswer is the request naming `page`, with Ports.Page on: model.getAll's router parses its input
// with getAllModelsInputSchema (src/server/schema/model.schema.ts), `getAllModelsSchema.extend({ page:
// z.never().optional() })`, so a present `page` (any value, null and falsy ones included) is always a
// schema issue, and the app answers the tRPC BAD_REQUEST whose message is the ZodError's (its issues,
// JSON.stringify'd with two-space indents). That message lists every issue of the input, so the answer
// is written only when `page` is certainly the only one: every other key is one ParseWith reads and
// validates (parsedKeys), the tRPC client's own keys, or a key outside the schema zod strips (not an
// Object.prototype name); no other key is null (several schema members refuse null where ParseWith
// reads it as absent); and the rest of the input parses with every port off. Anything else is the
// `input-page` fallback, with no answer. The answer is marked on that same fallback (nodeanswer), so
// the public route writes it only once the viewer resolved (the app's middlewares run before the
// input parser) and the shadow counts it as `input-page`, as before.
func pageAnswer(m map[string]any) error {
	plain := fallback.New("input-page")
	rest := make(map[string]any, len(m))
	for k, v := range m {
		switch {
		case k == "page":
			continue
		case v == nil:
			return plain
		case trpcTransportKeys[k]:
			continue
		case !modelsSchema.Has(k):
			if feed.JSObjectPrototypeKey(k) {
				return plain
			}
			continue // stripped by zod
		case !parsed[k]:
			return plain
		}
		rest[k] = v
	}
	if _, err := ParseWith(rest, Ports{}); err != nil {
		return plain
	}
	msg, ok := pageIssueMessage(m["page"])
	if !ok {
		return plain
	}
	return nodeanswer.Wrap(plain, nodeanswer.Answer{
		Kind: nodeanswer.GetAllInputPage, Status: http.StatusBadRequest,
		TRPCCode: "BAD_REQUEST", TRPCMessage: msg,
	})
}

// parsed is parsedKeys as a set.
var parsed = func() map[string]bool {
	out := make(map[string]bool, len(parsedKeys))
	for _, k := range parsedKeys {
		out[k] = true
	}
	return out
}()

// pageIssueMessage is the ZodError message of the one issue `page: z.never()` raises on v (zod 4's
// default locale: `Invalid input: expected never, received <type>`, the type as zod names a parsed
// JSON value), as the app's error carries it; testdata/golden/model-getall-zod/responses.json holds
// the app's own answers. ok is false for a value whose type name is not pinned there.
func pageIssueMessage(v any) (string, bool) {
	var typ string
	switch v.(type) {
	case nil:
		typ = "null"
	case bool:
		typ = "boolean"
	case json.Number:
		typ = "number"
	case string:
		typ = "string"
	case []any:
		typ = "array"
	case map[string]any:
		typ = "object"
	default:
		return "", false
	}
	return "[\n  {\n    \"expected\": \"never\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"page\"\n    ],\n" +
		"    \"message\": \"Invalid input: expected never, received " + typ + "\"\n  }\n]", true
}

// nullAccepted are the keys whose null getAllModelsInputSchema accepts (each preprocesses or
// transforms it: allowCommercialUse to undefined, limit and rating through Number to 0, ids and
// modelVersionIds through commaDelimitedNumberArray to []); a null on any other schema key is a
// schema issue (testdata/golden/model-getall-zod/null.json).
var nullAccepted = map[string]bool{"allowCommercialUse": true, "limit": true, "rating": true, "ids": true, "modelVersionIds": true}

// nullAnswer is the input with Ports.NullParity on: nil when no schema key the schema refuses null
// on holds one. Otherwise the app answers the tRPC BAD_REQUEST of its ZodError, written here
// (nodeanswer.GetAllInputNull, on the `input-invalid` fallback) only when that null is certainly the
// input's only issue: one such key, whose one-issue message zodNullMessages holds (not an enum's
// message, not browsingLevel, which the app's applyDomainFeature middleware rewrites before the
// schema reads it); no `page`; every other key one ParseWith reads and validates, a null the schema
// accepts on one of those, the tRPC client's own keys, or a key outside the schema zod strips (not an
// Object.prototype name); and the rest parses with every port off. Anything else is the plain
// `input-invalid` hand-back.
func nullAnswer(m map[string]any) error {
	var key string
	nulls := 0
	for k, v := range m {
		// `page` is its own (Ports.Page, or the input-page hand-back).
		if v == nil && k != "page" && modelsSchema.Has(k) && !nullAccepted[k] {
			key = k
			nulls++
		}
	}
	if nulls == 0 {
		return nil
	}
	plain := fallback.NewfSafe("input-invalid", "null", "a null the schema refuses")
	msg, ok := zodNullMessages[key]
	if nulls > 1 || !ok {
		return plain
	}
	rest := make(map[string]any, len(m))
	for k, v := range m {
		switch {
		case k == key:
			continue
		case k == "page":
			return plain
		case trpcTransportKeys[k]:
			continue
		case !modelsSchema.Has(k):
			if feed.JSObjectPrototypeKey(k) {
				return plain
			}
			continue // stripped by zod
		case !parsed[k]:
			return plain
		}
		rest[k] = v
	}
	if _, err := ParseWith(rest, Ports{}); err != nil {
		return plain
	}
	return nodeanswer.Wrap(plain, nodeanswer.Answer{
		Kind: nodeanswer.GetAllInputNull, Status: http.StatusBadRequest,
		TRPCCode: "BAD_REQUEST", TRPCMessage: msg,
	})
}
