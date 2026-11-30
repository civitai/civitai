package feed

import (
	"bytes"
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
)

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
}

func loadV1IssueTexts(src *inputschema.ImagesIssues) *v1IssueSet {
	s := &v1IssueSet{order: map[string]int{}, repeated: map[string]string{}, invalid: map[string]string{}, imageSorts: map[string]bool{}}
	for i, k := range src.Order {
		s.order[k] = i
	}
	compact := func(raw json.RawMessage) (string, bool) {
		var b bytes.Buffer
		if json.Compact(&b, raw) != nil || !plainASCII(b.String()) {
			return "", false
		}
		return b.String(), true
	}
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
	if t, ok := s.invalid["sort"]; ok {
		var issue struct {
			Values []string `json:"values"`
		}
		if json.Unmarshal([]byte(t), &issue) == nil {
			for _, v := range issue.Values {
				s.imageSorts[v] = true
			}
		}
	}
	return s
}

// plainASCII reports whether s holds only printable ASCII (a JSON text's bytes, compacted).
func plainASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}

// v1Issue is one recorded issue: its key and its JSON text.
type v1Issue struct {
	key  string
	text string
}

// v1Issues collects a query's issues while ParseV1With reads the rest of it. first is the fallback
// the first issue stood for: with an issue's switch off, or another key not read, the parse returns
// first, the reason it returned before these answers.
type v1Issues struct {
	ports  V1Ports
	first  error
	issues []v1Issue
}

// add records key's issue text of kind, standing for fb; false (nothing recorded) when the kind's
// switch is off or the issue has no text, and the caller returns fail(fb).
func (c *v1Issues) add(kind v1IssueKind, key, text string, fb error) bool {
	if !kind.on(c.ports) || text == "" {
		return false
	}
	if c.first == nil {
		c.first = fb
	}
	c.issues = append(c.issues, v1Issue{key: key, text: text})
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

// fail is the error a parse that cannot answer returns: the first issue's fallback when one was
// recorded (the reason the query had before), else err.
func (c *v1Issues) fail(err error) (*V1Input, error) {
	if c.first != nil {
		return nil, c.first
	}
	return nil, err
}

// answer is the recorded issues' 400 over c.first, or c.first alone when the body cannot be written.
func (c *v1Issues) answer() error {
	body, ok := v1InvalidBody(c.issues)
	if !ok {
		return c.first
	}
	return nodeanswer.Wrap(c.first, nodeanswer.Answer{Kind: nodeanswer.V1ImagesInputInvalid, Status: 400, Body: body})
}

// v1InvalidBody is JSON.stringify({ error: zodError }) for issues: ordered by the schema's key order
// (zod parses the shape in declaration order; one key's issues keep their own order), the message
// JSON.stringify(issues, null, 2) (json.Indent writes the same text: two spaces, `": "`, an empty
// array as `[]`), escaped as JSON.stringify escapes a string. ok is false for a message holding
// anything but printable ASCII and newlines.
func v1InvalidBody(issues []v1Issue) ([]byte, bool) {
	ordered := slices.Clone(issues)
	// Stable: elements of one key (baseModels' indices) keep the order they were recorded in.
	slices.SortStableFunc(ordered, func(a, b v1Issue) int {
		return v1IssueTexts.order[a.key] - v1IssueTexts.order[b.key]
	})
	var list bytes.Buffer
	list.WriteByte('[')
	for i, is := range ordered {
		if i > 0 {
			list.WriteByte(',')
		}
		list.WriteString(is.text)
	}
	list.WriteByte(']')
	var msg bytes.Buffer
	if json.Indent(&msg, list.Bytes(), "", "  ") != nil {
		return nil, false
	}
	out := make([]byte, 0, msg.Len()+msg.Len()/4+48)
	out = append(out, `{"error":{"name":"ZodError","message":"`...)
	for _, c := range msg.Bytes() {
		switch {
		case c == '"' || c == '\\':
			out = append(out, '\\', c)
		case c == '\n':
			out = append(out, '\\', 'n')
		case c >= 0x20 && c < 0x7f:
			out = append(out, c)
		default:
			return nil, false
		}
	}
	return append(out, `"}}`...), true
}
