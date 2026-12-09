package feed

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The `/api/v1/images` 400 to a query imagesEndpointSchema rejects: `res.status(400).json({ error:
// reqParams.error })` (src/pages/api/v1/images/index.ts), the handler's first statement, before the
// session, the paging guard or the handler's own Cache-Control (so with the wrapper's). The ZodError
// serializes to its enumerable own properties, `name` and `message`, and zod 4's message is
// JSON.stringify(issues, null, 2). The issues are the schema's own objects, projected into
// schemas.json (inputschema.ImagesIssues); feed-go answers only kinds of issue that name no value
// (a repeated scalar key, a rejected enum or booleanString, a baseModels element that is no name),
// and only when the query's other keys read cleanly, so the issue list is exactly zod's.

// v1IssueKind is the kind of one issue, each answered only with its own switch.
type v1IssueKind int

const (
	v1IssueRepeated  v1IssueKind = iota // a repeated key the schema reads as a scalar (AnswerRepeatedKey)
	v1IssueBool                         // a booleanString or nsfw it rejects (AnswerInputBool)
	v1IssueSort                         // a sort outside ImageSort (AnswerSort)
	v1IssueBaseModel                    // a baseModels element that is no base model name (AnswerBaseModels)
	v1IssueNumber                       // a number key Number() reads as NaN, or out of its range (AnswerInputNumber)
	v1IssueUsername                     // a username outside its pattern (AnswerInputUsername)
	v1IssuePeriod                       // a period outside MetricTimeframe (AnswerInputPeriod)
	v1IssueType                         // a type outside MediaType (AnswerInputType)
	v1IssueIDs                          // an ids part it rejects, or too many parts (AnswerInputIDs)
	v1IssueTags                         // a tags part Number() reads as NaN (AnswerTags)
)

// The input ports' labels (feed_go_v1_images_input_port_total's port), one per switch.
const (
	V1PortInputNumber   = "input-number"
	V1PortInputUsername = "input-username"
	V1PortInputPeriod   = "input-period"
	V1PortInputType     = "input-type"
	V1PortInputIDs      = "input-ids"
	V1PortTags          = "tags"
	V1PortDateCursor    = "date-cursor"
	V1PortInputFraction = "input-fraction"
	V1PortInputSpelling = "input-spelling"
	V1PortInputRouting  = "input-routing"
)

// V1InputPorts are the input ports' labels, in the order the counter is seeded.
var V1InputPorts = []string{
	V1PortInputNumber, V1PortInputUsername, V1PortInputPeriod, V1PortInputType, V1PortInputIDs, V1PortTags, V1PortDateCursor,
	V1PortInputFraction, V1PortInputSpelling, V1PortInputRouting,
}

// V1InputPortOf is the input port whose switch answers the shapes handed back under reason, and
// whether that switch is on in p ("" when the reason is no input port's).
func V1InputPortOf(reason string, p V1Ports) (port string, on bool) {
	switch reason {
	case "v1-input-number", "v1-input-number-other":
		return V1PortInputNumber, p.AnswerInputNumber
	case "v1-input-username":
		return V1PortInputUsername, p.AnswerInputUsername
	case "v1-input-period":
		return V1PortInputPeriod, p.AnswerInputPeriod
	case "v1-input-type":
		return V1PortInputType, p.AnswerInputType
	case "v1-input-ids", "v1-input-ids-other":
		return V1PortInputIDs, p.AnswerInputIDs
	case "v1-tags", "v1-tags-other":
		return V1PortTags, p.AnswerTags
	case "v1-cursor":
		return V1PortDateCursor, p.AnswerDateCursor
	case v1FractionOther:
		return V1PortInputFraction, p.AnswerInputFraction
	case v1SpellingOther:
		return V1PortInputSpelling, p.AnswerInputSpelling
	}
	return "", false
}

// port is the label of k's switch ("" for the kinds of the first batch, not counted).
func (k v1IssueKind) port() string {
	switch k {
	case v1IssueNumber:
		return V1PortInputNumber
	case v1IssueUsername:
		return V1PortInputUsername
	case v1IssuePeriod:
		return V1PortInputPeriod
	case v1IssueType:
		return V1PortInputType
	case v1IssueIDs:
		return V1PortInputIDs
	case v1IssueTags:
		return V1PortTags
	}
	return ""
}

// on reports whether k's switch is on.
func (k v1IssueKind) on(p V1Ports) bool {
	switch k {
	case v1IssueRepeated:
		return p.AnswerRepeatedKey
	case v1IssueBool:
		return p.AnswerInputBool
	case v1IssueSort:
		return p.AnswerSort
	case v1IssueBaseModel:
		return p.AnswerBaseModels
	case v1IssueNumber:
		return p.AnswerInputNumber
	case v1IssueUsername:
		return p.AnswerInputUsername
	case v1IssuePeriod:
		return p.AnswerInputPeriod
	case v1IssueType:
		return p.AnswerInputType
	case v1IssueIDs:
		return p.AnswerInputIDs
	case v1IssueTags:
		return p.AnswerTags
	}
	return false
}

// v1IssueTexts are the projected issues, compacted (JSON.stringify's bytes without the file's
// indentation); a key whose issue is not plain ASCII (which v1InvalidBody could not escape as
// JSON.stringify does) is left out, so its kind is never answered.
var v1IssueTexts = loadV1IssueTexts(inputschema.GetImagesIssues())

type v1IssueSet struct {
	order    map[string]int    // the schema's key order
	repeated map[string]string // key -> its repeated-key issue
	invalid  map[string]string // key -> its rejected-string issue
	// baseModelItem is baseModels' element issue split around its index: head + index + tail.
	baseModelHead, baseModelTail string
	// imageSorts is ImageSort, read off sort's issue (`values`).
	imageSorts map[string]bool
	// nan is, per numeric key, its NaN issue; for numericString's custom issue, split around the
	// projected value (head + the request's value, JSON-escaped + tail; nanValue[key] true).
	nan      map[string]string
	nanTail  map[string]string
	nanValue map[string]bool
	// rng is `<key>.min` / `<key>.max`'s issue.
	rng map[string]string
	// element is `<key>.<kind>`'s element issue split around its index: head + index + tail.
	elementHead, elementTail map[string]string
	// tooMany is an array key's issue for too many elements.
	tooMany map[string]string
	// infinite is `<key>.infinity` / `<key>.negInfinity`'s issue; fraction is an integer key's issue for
	// a finite number that is no integer (browsingLevel).
	infinite map[string]string
	fraction map[string]string
}

// nanPlaceholder is the value the projection sent for a NaN (scripts/feed-go-input-schemas.ts).
const nanPlaceholder = "'feed-go-invalid'"

// splitAt splits t around the one occurrence of at into head and tail (at excluded); ok is false when
// at occurs other than once.
func splitAt(t, at string) (head, tail string, ok bool) {
	if strings.Count(t, at) != 1 {
		return "", "", false
	}
	i := strings.Index(t, at)
	return t[:i], t[i+len(at):], true
}

func loadV1IssueTexts(src *inputschema.ImagesIssues) *v1IssueSet {
	s := &v1IssueSet{order: map[string]int{}, repeated: map[string]string{}, invalid: map[string]string{}, imageSorts: map[string]bool{},
		nan: map[string]string{}, nanTail: map[string]string{}, nanValue: map[string]bool{}, rng: map[string]string{},
		elementHead: map[string]string{}, elementTail: map[string]string{}, tooMany: map[string]string{},
		infinite: map[string]string{}, fraction: map[string]string{}}
	for i, k := range src.Order {
		s.order[k] = i
	}
	compact := nodeanswer.CompactASCII
	for k, raw := range src.Repeated {
		if t, ok := compact(raw); ok {
			s.repeated[k] = t
		}
	}
	for k, raw := range src.Invalid {
		if t, ok := compact(raw); ok {
			s.invalid[k] = t
		}
	}
	if t, ok := compact(src.Item["baseModels"]); ok {
		const at = `"path":["baseModels",0]`
		if strings.Count(t, at) == 1 {
			i := strings.Index(t, at)
			s.baseModelHead, s.baseModelTail = t[:i]+`"path":["baseModels",`, t[i+len(at)-1:]
		}
	}
	for k, raw := range src.NaN {
		t, ok := compact(raw)
		if !ok {
			continue
		}
		if !strings.Contains(t, `"code":"custom"`) {
			s.nan[k] = t
			continue
		}
		// numericString's custom issue: `'<value>' cannot be converted to a number`.
		if head, tail, ok := splitAt(t, nanPlaceholder); ok {
			s.nan[k], s.nanTail[k], s.nanValue[k] = head, tail, true
		}
	}
	for k, raw := range src.Range {
		if t, ok := compact(raw); ok {
			s.rng[k] = t
		}
	}
	for k, raw := range src.Element {
		key, _, _ := strings.Cut(k, ".")
		if t, ok := compact(raw); ok {
			if head, tail, ok := splitAt(t, `"path":["`+key+`",0]`); ok {
				s.elementHead[k], s.elementTail[k] = head+`"path":["`+key+`",`, "]"+tail
			}
		}
	}
	for k, raw := range src.TooMany {
		if t, ok := compact(raw); ok {
			s.tooMany[k] = t
		}
	}
	for k, raw := range src.Infinite {
		if t, ok := compact(raw); ok {
			s.infinite[k] = t
		}
	}
	for k, raw := range src.Fraction {
		if t, ok := compact(raw); ok {
			s.fraction[k] = t
		}
	}
	if t, ok := s.invalid["sort"]; ok {
		var issue struct {
			Values []string `json:"values"`
		}
		if json.Unmarshal([]byte(t), &issue) == nil {
			for _, v := range issue.Values {
				s.imageSorts[v] = true
			}
			if len(issue.Values) > 0 {
				// Declared ahead of the app's enum (schemas.json is generated from it): a `sort=Hot`
				// falls back (`v1-sort`) instead of taking this build's copy of the schema's 400.
				s.imageSorts[SortHot] = true
			}
		}
	}
	return s
}

// v1Issue is one recorded issue: its key, its JSON text, its kind and the port it is counted on
// ("" = its kind's).
type v1Issue struct {
	key  string
	text string
	kind v1IssueKind
	port string
}

// v1Issues collects a query's issues while ParseV1With reads the rest of it. first is the fallback
// the first issue stood for: with an issue's switch off, or another key not read, the parse returns
// first, the reason it returned before these answers.
type v1Issues struct {
	ports  V1Ports
	first  error
	issues []v1Issue
	// unserved is the first value the schema takes that this service does not serve (unservable): the
	// parse's error when no issue was recorded.
	unserved error
	// routed is the first routing check's fallback the parse read past (route, with
	// AnswerInputRouting): the parse's error, ahead of unserved, when no issue was recorded. Once an
	// answered issue is recorded, a parse that stops later returns that issue's fallback (fail), not
	// this one.
	routed error
}

// route is a routing check's fallback fb: the error the parse returns at once (fail(fb)'s), or, with
// AnswerInputRouting, nil after recording fb, so the parse reads every later key (the app writes the
// schema's 400 before it routes). The first one is kept.
func (c *v1Issues) route(fb error) error {
	if !c.ports.AnswerInputRouting {
		return fb
	}
	if c.routed == nil {
		c.routed = fb
	}
	return nil
}

// add records key's issue text of kind, standing for fb; false (nothing recorded) when the kind's
// switch is off or the issue has no text, and the caller returns fail(fb).
func (c *v1Issues) add(kind v1IssueKind, key, text string, fb error) bool {
	return c.addOn(kind, "", key, text, fb)
}

// addOn is add counted on port instead of the kind's own ("" = the kind's): a widening switch's issue
// (AnswerInputFraction, AnswerInputSpelling) is still one of its base switch's kind.
func (c *v1Issues) addOn(kind v1IssueKind, port, key, text string, fb error) bool {
	if !kind.on(c.ports) || text == "" {
		return false
	}
	if c.first == nil {
		c.first = fb
	}
	c.issues = append(c.issues, v1Issue{key: key, text: text, kind: kind, port: port})
	return true
}

// repeated, invalid and baseModelItem are add for each kind's text.
func (c *v1Issues) repeated(key string, fb error) bool {
	return c.add(v1IssueRepeated, key, v1IssueTexts.repeated[key], fb)
}

func (c *v1Issues) invalid(kind v1IssueKind, key string, fb error) bool {
	return c.add(kind, key, v1IssueTexts.invalid[key], fb)
}

func (c *v1Issues) baseModelItem(index int, fb error) bool {
	if v1IssueTexts.baseModelHead == "" {
		return false
	}
	return c.add(v1IssueBaseModel, "baseModels", v1IssueTexts.baseModelHead+strconv.Itoa(index)+v1IssueTexts.baseModelTail, fb)
}

// nanIssue records key's NaN issue for value v (the request's string, written into numericString's
// message as JSON.stringify writes it: v must be printable ASCII), standing for fb.
func (c *v1Issues) nanIssue(key, v string, fb error) bool {
	head, ok := v1IssueTexts.nan[key]
	if !ok {
		return false
	}
	if !v1IssueTexts.nanValue[key] {
		return c.add(v1IssueNumber, key, head, fb)
	}
	esc, ok := jsonStringASCII(v)
	if !ok {
		return false
	}
	return c.add(v1IssueNumber, key, head+"'"+esc+"'"+v1IssueTexts.nanTail[key], fb)
}

// rangeIssue records key's issue for a value below its minimum (above false) or above its maximum.
func (c *v1Issues) rangeIssue(key string, above bool, fb error) bool {
	bound := ".min"
	if above {
		bound = ".max"
	}
	return c.add(v1IssueNumber, key, v1IssueTexts.rng[key+bound], fb)
}

// elementIssue records the element issue of kind (`ids.nan`, `ids.min`, `ids.int`, `ids.infinity`,
// `ids.negInfinity`, `tags.nan`) at
// index, under issue kind k.
func (c *v1Issues) elementIssue(k v1IssueKind, kind string, index int, fb error) bool {
	return c.elementIssueOn(k, "", kind, index, fb)
}

// elementIssueOn is elementIssue counted on port (addOn).
func (c *v1Issues) elementIssueOn(k v1IssueKind, port, kind string, index int, fb error) bool {
	head, ok := v1IssueTexts.elementHead[kind]
	if !ok {
		return false
	}
	key, _, _ := strings.Cut(kind, ".")
	return c.addOn(k, port, key, head+strconv.Itoa(index)+v1IssueTexts.elementTail[kind], fb)
}

// tooManyIDs records `ids`' too-many-parts issue.
func (c *v1Issues) tooManyIDs(fb error) bool {
	return c.add(v1IssueIDs, "ids", v1IssueTexts.tooMany["ids"], fb)
}

// unservable records err as the reason a query with no issue still falls back: a value the schema
// takes (so it adds no issue to a 400 the query's other keys earn) that this service does not serve.
// The first one is kept.
func (c *v1Issues) unservable(err error) {
	if c.unserved == nil {
		c.unserved = err
	}
}

// jsonStringASCII is JSON.stringify's escaping of s's characters inside a string, for printable ASCII
// (only `"` and `\` are escaped there); ok is false for any other byte.
func jsonStringASCII(s string) (string, bool) {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '"' || c == '\\':
			b.WriteByte('\\')
			b.WriteByte(c)
		case c >= 0x20 && c < 0x7f:
			b.WriteByte(c)
		default:
			return "", false
		}
	}
	return b.String(), true
}

// fail is the error a parse that cannot answer returns: the first issue's fallback when one was
// recorded (the reason the query had before), else a routing check's the parse read past (route: the
// parse stopped there before), else err.
func (c *v1Issues) fail(err error) (*V1Input, error) {
	if c.first != nil {
		return nil, c.first
	}
	if c.routed != nil {
		return nil, c.routed
	}
	return nil, err
}

// answer is the recorded issues' 400 over c.first, or c.first alone when the body cannot be written.
func (c *v1Issues) answer() error {
	body, ok := v1InvalidBody(c.issues)
	if !ok {
		return c.first
	}
	ports := make([]string, 0, len(c.issues))
	for _, is := range c.issues {
		p := is.port
		if p == "" {
			p = is.kind.port()
		}
		if p != "" && !slices.Contains(ports, p) {
			ports = append(ports, p)
		}
	}
	if c.routed != nil {
		ports = append(ports, V1PortInputRouting)
	}
	if len(ports) == 0 {
		ports = nil // the first batch's kinds: no port counted, the answer as before
	}
	return nodeanswer.Wrap(c.first, nodeanswer.Answer{Kind: nodeanswer.V1ImagesInputInvalid, Status: 400, Body: body, Ports: ports})
}

// v1InvalidBody is JSON.stringify({ error: zodError }) for issues (nodeanswer.ZodErrorBody), ordered by
// the schema's key order (zod parses the shape in declaration order; one key's issues keep their own
// order). ok is false for a message holding anything but printable ASCII and newlines.
func v1InvalidBody(issues []v1Issue) ([]byte, bool) {
	ordered := slices.Clone(issues)
	// Stable: elements of one key (baseModels' indices) keep the order they were recorded in.
	slices.SortStableFunc(ordered, func(a, b v1Issue) int {
		return v1IssueTexts.order[a.key] - v1IssueTexts.order[b.key]
	})
	texts := make([]string, len(ordered))
	for i, is := range ordered {
		texts[i] = is.text
	}
	return nodeanswer.ZodErrorBody(texts)
}
