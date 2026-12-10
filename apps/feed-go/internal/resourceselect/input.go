package resourceselect

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Input is a parsed getResourceSelectSchema input (src/server/schema/model.schema.ts), its defaults
// applied.
type Input struct {
	Tab, SelectSource, Query, Sort string
	// Cursor is `cursor` (nil: absent).
	Cursor *int
	Limit  int
	// Resources are `resources`: a model type and its base models (default []).
	Resources                     []Resource
	FilterTypes, FilterBaseModels []string
	FilterLoaded, FilterTurbo     bool
	FilterSamplingMode            string
	TagName                       string
	// CanGenerate and HidePaid are optional booleans (nil: absent).
	CanGenerate, HidePaid *bool
	// Lookup is `lookup` (nil: absent): a model id and/or a version id, at least one truthy.
	Lookup *Lookup
	// RestrictToIDs is `restrictToIds` (nil: absent): the generation history's model ids, the recent
	// tab's list on the generator.
	RestrictToIDs []int
}

// Resource is one `resources` entry.
type Resource struct {
	Type       string
	BaseModels []string
}

// Lookup is `lookup`: 0 is absent.
type Lookup struct {
	ModelID, ModelVersionID int
}

var (
	tabs    = map[string]bool{"all": true, "official": true, "featured": true, "recent": true, "liked": true, "mine": true}
	sources = map[string]bool{"generation": true, "training": true, "addResource": true, "modelVersion": true, "auction": true}
	sorts   = map[string]bool{"relevance": true, "popularity": true, "newest": true}
	// samplingModes mirrors samplingModes in packages/civitai-shared/src/catalogue/explicit/model.ts.
	samplingModes = map[string]bool{"turbo": true, "lightning": true, "hyper": true, "lcm": true}
	// modelTypes is the ModelType enum (src/shared/utils/prisma/enums.ts).
	modelTypes = map[string]bool{
		"Checkpoint": true, "TextualInversion": true, "Hypernetwork": true, "AestheticGradient": true,
		"LORA": true, "LoCon": true, "DoRA": true, "Controlnet": true, "Upscaler": true,
		"MotionModule": true, "VAE": true, "TextEncoder": true, "UNet": true, "CLIPVision": true,
		"Poses": true, "Wildcards": true, "Workflows": true, "ComfyWorkflows": true, "Detection": true,
		"VisionLanguage": true, "CLIP": true, "LLM": true, "Other": true,
	}
	inputKeys = map[string]bool{
		"tab": true, "selectSource": true, "query": true, "sort": true, "cursor": true, "limit": true,
		"resources": true, "filterTypes": true, "filterBaseModels": true, "filterLoaded": true,
		"filterTurbo": true, "filterSamplingMode": true, "tagName": true, "canGenerate": true, "hidePaid": true,
		"excludedVersionIds": true, "restrictToIds": true, "lookup": true,
	}
	// transportKeys are the keys the tRPC client adds to every infinite query's input (`direction`) and
	// to a signed-in browser's (`authed`, the cache-bypass key): zod strips them.
	transportKeys = map[string]bool{"direction": true, "authed": true}
)

var errInvalid = fallback.New("input-invalid")

// Parse reads the input (raw is trpc.ParseInput's, numbers as json.Number). Every shape not answered
// exactly is handed back: `input-unknown-key` for a key zod strips (top level, in a resource or in
// `lookup`), `input-invalid` for anything the schema refuses, and for the values it accepts that are
// not modelled here: a fractional or negative `cursor` or `limit` (sent to the search backend as they
// are), a `null` for an optional key, a string holding U+FFFD (text).
func Parse(raw map[string]any) (Input, error) {
	for k := range raw {
		if !inputKeys[k] && !transportKeys[k] {
			return Input{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	in := Input{Sort: "relevance", Limit: 20}
	var ok bool
	if in.Tab, ok = enum(raw["tab"], tabs); !ok {
		return Input{}, errInvalid
	}
	if in.SelectSource, ok = enum(raw["selectSource"], sources); !ok {
		return Input{}, errInvalid
	}
	if v, has := raw["query"]; has {
		if in.Query, ok = text(v); !ok {
			return Input{}, errInvalid
		}
	}
	if v, has := raw["sort"]; has {
		if in.Sort, ok = enum(v, sorts); !ok {
			return Input{}, errInvalid
		}
	}
	if v, has := raw["cursor"]; has {
		n, ok := intIn(v, 0, math.MaxInt32)
		if !ok {
			return Input{}, errInvalid
		}
		in.Cursor = &n
	}
	if v, has := raw["limit"]; has {
		if in.Limit, ok = intIn(v, 1, 100); !ok {
			return Input{}, errInvalid
		}
	}
	if v, has := raw["resources"]; has {
		list, ok := v.([]any)
		if !ok {
			return Input{}, errInvalid
		}
		for _, e := range list {
			r, err := parseResource(e)
			if err != nil {
				return Input{}, err
			}
			in.Resources = append(in.Resources, r)
		}
	}
	var err error
	if in.FilterTypes, err = stringList(raw, "filterTypes", modelTypes); err != nil {
		return Input{}, err
	}
	if in.FilterBaseModels, err = stringList(raw, "filterBaseModels", nil); err != nil {
		return Input{}, err
	}
	if in.FilterLoaded, err = boolDefault(raw, "filterLoaded"); err != nil {
		return Input{}, err
	}
	if in.FilterTurbo, err = boolDefault(raw, "filterTurbo"); err != nil {
		return Input{}, err
	}
	if v, has := raw["filterSamplingMode"]; has {
		if in.FilterSamplingMode, ok = enum(v, samplingModes); !ok {
			return Input{}, errInvalid
		}
	}
	if v, has := raw["tagName"]; has {
		if in.TagName, ok = text(v); !ok {
			return Input{}, errInvalid
		}
	}
	if in.CanGenerate, err = optBool(raw, "canGenerate"); err != nil {
		return Input{}, err
	}
	if in.HidePaid, err = optBool(raw, "hidePaid"); err != nil {
		return Input{}, err
	}
	if v, has := raw["excludedVersionIds"]; has {
		list, ok := v.([]any)
		if !ok {
			return Input{}, errInvalid
		}
		for _, e := range list {
			if _, ok := number(e); !ok {
				return Input{}, errInvalid
			}
		}
	}
	if v, has := raw["restrictToIds"]; has {
		list, ok := v.([]any)
		if !ok {
			return Input{}, errInvalid
		}
		in.RestrictToIDs = make([]int, 0, len(list))
		for _, e := range list {
			// The ids are written into the filter as JS writes the numbers: only integers are modelled.
			n, ok := intIn(e, math.MinInt32, math.MaxInt32)
			if !ok {
				return Input{}, errInvalid
			}
			in.RestrictToIDs = append(in.RestrictToIDs, n)
		}
	}
	if v, has := raw["lookup"]; has {
		l, err := parseLookup(v)
		if err != nil {
			return Input{}, err
		}
		in.Lookup = l
	}
	return in, nil
}

// text is a string value that reaches the search as it came. A U+FFFD may stand for a lone surrogate
// the JSON decoder replaced, which Node sends on unchanged (a different search): not modelled, so
// refused like a value the schema refuses.
func text(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok && !strings.ContainsRune(s, utf8.RuneError)
}

func enum(v any, set map[string]bool) (string, bool) {
	s, ok := v.(string)
	return s, ok && set[s]
}

func number(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(n), 64)
	return f, err == nil && !math.IsInf(f, 0)
}

func intIn(v any, lo, hi int) (int, bool) {
	f, ok := number(v)
	if !ok || f != math.Trunc(f) || f < float64(lo) || f > float64(hi) {
		return 0, false
	}
	return int(f), true
}

func parseResource(v any) (Resource, error) {
	obj, ok := v.(map[string]any)
	if !ok {
		return Resource{}, errInvalid
	}
	for k := range obj {
		if k != "type" && k != "baseModels" {
			return Resource{}, fallback.Newf("input-unknown-key", "resources.%s", k)
		}
	}
	r := Resource{BaseModels: []string{}}
	if r.Type, ok = enum(obj["type"], modelTypes); !ok {
		return Resource{}, errInvalid
	}
	list, err := stringList(obj, "baseModels", nil)
	if err != nil {
		return Resource{}, err
	}
	r.BaseModels = list
	return r, nil
}

// stringList is an optional `z.string().array().default([])` (or of an enum, when set is not nil).
func stringList(raw map[string]any, key string, set map[string]bool) ([]string, error) {
	v, has := raw[key]
	if !has {
		return []string{}, nil
	}
	list, ok := v.([]any)
	if !ok {
		return nil, errInvalid
	}
	out := make([]string, 0, len(list))
	for _, e := range list {
		s, ok := text(e)
		if !ok || (set != nil && !set[s]) {
			return nil, errInvalid
		}
		out = append(out, s)
	}
	return out, nil
}

func boolDefault(raw map[string]any, key string) (bool, error) {
	v, has := raw[key]
	if !has {
		return false, nil
	}
	b, ok := v.(bool)
	if !ok {
		return false, errInvalid
	}
	return b, nil
}

func optBool(raw map[string]any, key string) (*bool, error) {
	v, has := raw[key]
	if !has {
		return nil, nil
	}
	b, ok := v.(bool)
	if !ok {
		return nil, errInvalid
	}
	return &b, nil
}

// parseLookup reads `lookup`: `{ modelId?, modelVersionId? }`, each a positive integer, refined to one
// of them truthy.
func parseLookup(v any) (*Lookup, error) {
	obj, ok := v.(map[string]any)
	if !ok {
		return nil, errInvalid
	}
	l := &Lookup{}
	for k, x := range obj {
		var n int
		var ok bool
		switch k {
		case "modelId", "modelVersionId":
			if n, ok = intIn(x, 1, math.MaxInt32); !ok {
				return nil, errInvalid
			}
		default:
			return nil, fallback.Newf("input-unknown-key", "lookup.%s", k)
		}
		if k == "modelId" {
			l.ModelID = n
		} else {
			l.ModelVersionID = n
		}
	}
	if l.ModelID == 0 && l.ModelVersionID == 0 {
		return nil, errInvalid
	}
	return l, nil
}
