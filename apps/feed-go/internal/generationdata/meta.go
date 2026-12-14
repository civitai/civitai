package generationdata

import (
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jskeys"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The imageMetaOutput schema (src/server/schema/image.schema.ts: imageGenerationSchema extended, with
// passthrough), as far as this port reads it. zod's object parse writes the shape's keys first, in the
// shape's order (an extended key keeps the place of the key it replaces; the added controlNets and
// software come last), each only when the input has it, then every other key of the input in its own
// order. A value the shape reads with a coercion (a number from a string, a default), or that would
// fail the parse, is ReasonMetaValue: the parse is modelled only where it copies.

// metaKind is how one shape key reads its value.
type metaKind int

const (
	// kindString: z.string().optional().
	kindString metaKind = iota
	// kindFalsyString: the preprocess `value ? value : undefined` then z.string().optional(): a falsy
	// value is undefined, a string kept.
	kindFalsyString
	// kindNumber: z.coerce.number().optional(), read for a number only.
	kindNumber
	// kindStringRecord: z.record(z.string(), z.string()).optional().
	kindStringRecord
	// kindAnyRecord: z.record(z.string(), z.any()).optional().
	kindAnyRecord
	// kindObjects: an array of a z.object (fields), unknown keys stripped.
	kindObjects
	// kindStrings: z.string().array().optional().
	kindStrings
	// kindExtra: `extra`, an object that is undefined whenever it does not parse (.catch(undefined)).
	kindExtra
	// kindHandedBack: external, handed back before the parse.
	kindHandedBack
	// kindComfy: comfy (parseComfy), read only with the comfy port on (readMeta hands it back before
	// the parse otherwise).
	kindComfy
)

// fieldKind is a nested object field's type.
type fieldKind int

const (
	fieldString fieldKind = iota
	fieldNumber
	fieldBool
	fieldNumbers
)

// objectField is one key of a nested z.object.
type objectField struct {
	key      string
	kind     fieldKind
	required bool
}

// shapeKey is one key of imageMetaOutput's shape.
type shapeKey struct {
	key    string
	kind   metaKind
	fields []objectField
}

var metaShape = []shapeKey{
	{key: "baseModel", kind: kindString},
	{key: "prompt", kind: kindFalsyString},
	{key: "negativePrompt", kind: kindFalsyString},
	{key: "cfgScale", kind: kindNumber},
	{key: "steps", kind: kindNumber},
	{key: "sampler", kind: kindFalsyString},
	{key: "seed", kind: kindNumber},
	{key: "hashes", kind: kindStringRecord},
	// unmatchedResourceSchema
	{key: "unmatchedResources", kind: kindObjects, fields: []objectField{
		{key: "type", kind: fieldString},
		{key: "name", kind: fieldString, required: true},
		{key: "hash", kind: fieldString, required: true},
	}},
	{key: "clipSkip", kind: kindNumber},
	{key: "Clip skip", kind: kindNumber},
	{key: "comfy", kind: kindComfy},
	{key: "external", kind: kindHandedBack},
	{key: "effects", kind: kindAnyRecord},
	{key: "engine", kind: kindString},
	{key: "version", kind: kindString},
	{key: "process", kind: kindString},
	{key: "type", kind: kindString},
	{key: "workflow", kind: kindString},
	// imageMetadataResourceSchema
	{key: "resources", kind: kindObjects, fields: []objectField{
		{key: "type", kind: fieldString, required: true},
		{key: "name", kind: fieldString},
		{key: "weight", kind: fieldNumber},
		{key: "hash", kind: fieldString},
		{key: "unmatched", kind: fieldBool},
	}},
	// additionalResourceSchema
	{key: "additionalResources", kind: kindObjects, fields: []objectField{
		{key: "name", kind: fieldString},
		{key: "type", kind: fieldString},
		{key: "strength", kind: fieldNumber},
		{key: "strengthClip", kind: fieldNumber},
		{key: "air", kind: fieldString},
	}},
	// civitaiResourceSchema
	{key: "civitaiResources", kind: kindObjects, fields: []objectField{
		{key: "type", kind: fieldString},
		{key: "weight", kind: fieldNumber},
		{key: "modelVersionId", kind: fieldNumber, required: true},
	}},
	{key: "extra", kind: kindExtra, fields: []objectField{
		{key: "remixOfId", kind: fieldNumber},
		{key: "provenance", kind: fieldString},
		{key: "sourceImageIds", kind: fieldNumbers},
	}},
	{key: "controlNets", kind: kindStrings},
	{key: "software", kind: kindString},
}

var shapeKeys = func() map[string]bool {
	m := make(map[string]bool, len(metaShape))
	for _, s := range metaShape {
		m[s.key] = true
	}
	return m
}()

// parseMeta is imageMetaOutput.parse(raw) where it copies: the shape's keys in shape order, then the
// input's other keys in its order. ReasonMetaValue where zod would coerce or fail.
func parseMeta(raw superjson.Object) (superjson.Object, error) {
	out := make(superjson.Object, 0, len(raw))
	for _, s := range metaShape {
		v, ok := raw.Get(s.key)
		if !ok {
			continue
		}
		pv, err := parseShapeValue(s, v)
		if err != nil {
			return nil, err
		}
		out = append(out, superjson.Field{Key: s.key, Val: pv})
	}
	for _, f := range raw {
		if shapeKeys[f.Key] {
			continue
		}
		if f.Key == "__proto__" {
			return nil, fallback.New(ReasonMetaValue)
		}
		out = append(out, f)
	}
	return out, nil
}

func badMeta(key string) error { return fallback.Newf(ReasonMetaValue, "%s", key) }

// parseShapeValue reads one present shape key's value.
func parseShapeValue(s shapeKey, v any) (any, error) {
	switch s.kind {
	case kindString:
		if _, ok := v.(string); ok {
			return v, nil
		}
	case kindFalsyString:
		if !truthy(v) {
			return superjson.Undefined{}, nil
		}
		if _, ok := v.(string); ok {
			return v, nil
		}
	case kindNumber:
		if _, ok := v.(float64); ok {
			return v, nil
		}
	case kindStringRecord:
		if o, ok := v.(superjson.Object); ok {
			for _, f := range o {
				if _, ok := f.Val.(string); !ok || f.Key == "__proto__" {
					return nil, badMeta(s.key)
				}
			}
			return cloneObject(o), nil
		}
	case kindAnyRecord:
		if o, ok := v.(superjson.Object); ok {
			for _, f := range o {
				if f.Key == "__proto__" {
					return nil, badMeta(s.key)
				}
			}
			return cloneObject(o), nil
		}
	case kindObjects:
		list, ok := v.([]any)
		if !ok {
			break
		}
		out := make([]any, len(list))
		for i, item := range list {
			o, ok := item.(superjson.Object)
			if !ok {
				return nil, badMeta(s.key)
			}
			po, ok := parseObject(o, s.fields)
			if !ok {
				return nil, badMeta(s.key)
			}
			out[i] = po
		}
		return out, nil
	case kindStrings:
		list, ok := v.([]any)
		if !ok {
			break
		}
		for _, item := range list {
			if _, ok := item.(string); !ok {
				return nil, badMeta(s.key)
			}
		}
		return append([]any{}, list...), nil
	case kindExtra:
		o, ok := v.(superjson.Object)
		if !ok {
			return superjson.Undefined{}, nil
		}
		po, ok := parseObject(o, s.fields)
		if !ok {
			return superjson.Undefined{}, nil
		}
		return po, nil
	case kindHandedBack:
		return nil, badMeta(s.key)
	case kindComfy:
		return parseComfy(v)
	}
	return nil, badMeta(s.key)
}

// parseObject is a z.object's strip parse of o: its fields in their order, each only when o has it;
// ok false when a field is missing where required or of another type (the parse fails).
func parseObject(o superjson.Object, fields []objectField) (superjson.Object, bool) {
	out := make(superjson.Object, 0, len(fields))
	for _, f := range fields {
		v, ok := o.Get(f.key)
		if !ok {
			if f.required {
				return nil, false
			}
			continue
		}
		switch f.kind {
		case fieldString:
			if _, ok := v.(string); !ok {
				return nil, false
			}
		case fieldNumber:
			if _, ok := v.(float64); !ok {
				return nil, false
			}
		case fieldBool:
			if _, ok := v.(bool); !ok {
				return nil, false
			}
		case fieldNumbers:
			list, ok := v.([]any)
			if !ok {
				return nil, false
			}
			for _, n := range list {
				if _, ok := n.(float64); !ok {
					return nil, false
				}
			}
			v = append([]any{}, list...)
		}
		out = append(out, superjson.Field{Key: f.key, Val: v})
	}
	return out, true
}

// parseComfy is imageMetaOutput's `comfy`: z.preprocess (a string has its first `"workflow": undefined`
// replaced by `"workflow": {}` and its first `[NaN]` by `[]`, then JSON.parse), then
// comfyMetaSchema.optional(): z.object({prompt: z.looseObject({}), workflow: z.looseObject({nodes:
// z.looseObject({}).array().optional()})}).partial(), which strips every other key. Output keys come in
// shape order (prompt, workflow; in workflow nodes first, then its other keys), in JS own-key order.
// ReasonComfy where the parse is not modelled: a string JSON.parse would reject here (Node's preprocess
// then reads {}, which this port does not claim to agree with), and every value the schema refuses
// (null, a non-object, a prompt or workflow that is not an object, nodes that are not a list of
// objects), which fails the whole meta parse in Node.
func parseComfy(v any) (any, error) {
	c := v
	if s, ok := v.(string); ok {
		s = strings.Replace(s, `"workflow": undefined`, `"workflow": {}`, 1)
		s = strings.Replace(s, "[NaN]", "[]", 1)
		p, err := parseJS([]byte(s))
		if err != nil {
			return nil, fallback.Newf(ReasonComfy, "unparsed: %v", err)
		}
		c = p
	}
	o, ok := c.(superjson.Object)
	if !ok {
		return nil, fallback.Newf(ReasonComfy, "a %T", c)
	}
	out := make(superjson.Object, 0, 2)
	if p, ok := o.Get("prompt"); ok {
		po, ok := p.(superjson.Object)
		if !ok {
			return nil, fallback.Newf(ReasonComfy, "prompt is a %T", p)
		}
		out = append(out, superjson.Field{Key: "prompt", Val: jsKeys(cloneObject(po))})
	}
	if w, ok := o.Get("workflow"); ok {
		wo, ok := w.(superjson.Object)
		if !ok {
			return nil, fallback.Newf(ReasonComfy, "workflow is a %T", w)
		}
		wf := make(superjson.Object, 0, len(wo))
		if n, ok := wo.Get("nodes"); ok {
			list, ok := n.([]any)
			if !ok {
				return nil, fallback.Newf(ReasonComfy, "nodes is a %T", n)
			}
			nodes := make([]any, len(list))
			for i, item := range list {
				no, ok := item.(superjson.Object)
				if !ok {
					return nil, fallback.Newf(ReasonComfy, "a node is a %T", item)
				}
				nodes[i] = jsKeys(cloneObject(no))
			}
			wf = append(wf, superjson.Field{Key: "nodes", Val: nodes})
		}
		for _, f := range wo {
			if f.Key != "nodes" {
				wf = append(wf, f)
			}
		}
		out = append(out, superjson.Field{Key: "workflow", Val: jsKeys(wf)})
	}
	return out, nil
}

// jsKeys is o in JS own-key order (array-index keys first, ascending), as a new object built by
// assignment holds them.
func jsKeys(o superjson.Object) superjson.Object {
	return jskeys.Order(o, func(f superjson.Field) string { return f.Key })
}

func cloneObject(o superjson.Object) superjson.Object {
	return append(make(superjson.Object, 0, len(o)), o...)
}
