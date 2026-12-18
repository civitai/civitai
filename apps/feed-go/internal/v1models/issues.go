package v1models

import (
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The `/api/v1/models` 400 to a query modelsEndpointSchema rejects: `res.status(400).json({ error:
// parsedParams.error })` (src/pages/api/v1/models/index.ts), right after the authedOnly 401 and
// before anything else (so with the wrapper's Cache-Control). The issues are the schema's own objects,
// projected into schemas.json (inputschema.GetModelsIssues); feed-go answers only kinds of issue that
// name no value (an enum or booleanString string it rejects, a repeated `query`) or name only an
// index (an allowCommercialUse element, an ids part Number() reads as NaN), and only when the query's
// other keys read cleanly, so the issue list is exactly zod's. The body is nodeanswer.ZodErrorBody.

// issueKind is the kind of one issue, each answered only with its own switch.
type issueKind int

const (
	issueEnum  issueKind = iota // an enum string or element outside its enum (AnswerInputEnum)
	issueSort                   // a sort outside ModelSort (AnswerSort)
	issueBool                   // a booleanString it rejects (AnswerInputBool)
	issueIDs                    // an ids part Number() reads as NaN (AnswerIDs)
	issueQuery                  // a repeated `query` (AnswerQuery)
)

func (k issueKind) on(p ListPorts) bool {
	switch k {
	case issueEnum:
		return p.AnswerInputEnum
	case issueSort:
		return p.AnswerSort
	case issueBool:
		return p.AnswerInputBool
	case issueIDs:
		return p.AnswerIDs
	case issueQuery:
		return p.AnswerQuery
	}
	return false
}

// listIssueTexts are the projected issues, compacted (nodeanswer.CompactASCII); a key whose issue is
// not plain ASCII is left out, so its kind is never answered.
var listIssueTexts = loadListIssueTexts(inputschema.GetModelsIssues())

type listIssueSet struct {
	order    map[string]int    // the schema's key order
	repeated map[string]string // key -> its repeated-key issue
	invalid  map[string]string // key -> its rejected-string issue
	// itemHead and itemTail are, per array key, its element issue split around the index.
	itemHead, itemTail map[string]string
	// values are, per enum key, the values its issue lists (the schema's own enum): only a value
	// outside them is answered, so an enum value the app adds is never answered as a 400.
	values map[string]map[string]bool
	// bounds are the named out-of-bounds issues (inputschema.Issues.Bounds).
	bounds map[string]string
	// enumArray are, per union of an enum and its array, its issue for an array split around its array
	// arm's element issues: arrayHead + the element issues (each elemHead + index + elemTail, comma
	// separated) + arrayTail (inputschema.Issues.EnumArray).
	enumArray map[string]enumArrayIssue
}

type enumArrayIssue struct{ arrayHead, arrayTail, elemHead, elemTail string }

// text is the union's issue for an array whose elements at bad are outside the enum.
func (e enumArrayIssue) text(bad []int) string {
	var b strings.Builder
	b.WriteString(e.arrayHead)
	for i, idx := range bad {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(e.elemHead + strconv.Itoa(idx) + e.elemTail)
	}
	b.WriteString(e.arrayTail)
	return b.String()
}

// readEnumArray splits a compacted union issue t (its array arm holding one element issue at index 0).
func readEnumArray(t string) (enumArrayIssue, bool) {
	var issue struct {
		Errors [][]json.RawMessage `json:"errors"`
	}
	if json.Unmarshal([]byte(t), &issue) != nil || len(issue.Errors) != 2 || len(issue.Errors[1]) != 1 {
		return enumArrayIssue{}, false
	}
	elem := string(issue.Errors[1][0])
	const at = `"path":[0]`
	if strings.Count(t, elem) != 1 || strings.Count(elem, at) != 1 {
		return enumArrayIssue{}, false
	}
	i, j := strings.Index(t, elem), strings.Index(elem, at)
	return enumArrayIssue{
		arrayHead: t[:i], arrayTail: t[i+len(elem):],
		elemHead: elem[:j] + `"path":[`, elemTail: elem[j+len(at)-1:],
	}, true
}

func loadListIssueTexts(src *inputschema.Issues) *listIssueSet {
	s := &listIssueSet{order: map[string]int{}, repeated: map[string]string{}, invalid: map[string]string{},
		itemHead: map[string]string{}, itemTail: map[string]string{}, values: map[string]map[string]bool{},
		bounds: map[string]string{}, enumArray: map[string]enumArrayIssue{}}
	for k, raw := range src.EnumArray {
		if t, ok := nodeanswer.CompactASCII(raw); ok {
			if e, ok := readEnumArray(t); ok {
				s.enumArray[k] = e
			}
		}
	}
	for k, raw := range src.Bounds {
		if t, ok := nodeanswer.CompactASCII(raw); ok {
			s.bounds[k] = t
		}
	}
	for i, k := range src.Order {
		s.order[k] = i
	}
	for k, raw := range src.Repeated {
		if t, ok := nodeanswer.CompactASCII(raw); ok {
			s.repeated[k] = t
		}
	}
	for k, raw := range src.Invalid {
		if t, ok := nodeanswer.CompactASCII(raw); ok {
			s.invalid[k] = t
			s.readValues(k, raw)
		}
	}
	for k, raw := range src.Item {
		t, ok := nodeanswer.CompactASCII(raw)
		if !ok {
			continue
		}
		at := `"path":["` + k + `",0]`
		if strings.Count(t, at) == 1 {
			i := strings.Index(t, at)
			s.itemHead[k], s.itemTail[k] = t[:i]+`"path":["`+k+`",`, t[i+len(at)-1:]
		}
		s.readValues(k, raw)
	}
	return s
}

// readValues records the enum values key's issue lists: an enum issue's own `values`, or, for the
// union of an enum and its array (types, status), the enum arm's.
func (s *listIssueSet) readValues(key string, raw json.RawMessage) {
	var issue struct {
		Values []string `json:"values"`
		Errors [][]struct {
			Values []string `json:"values"`
		} `json:"errors"`
	}
	if json.Unmarshal(raw, &issue) != nil {
		return
	}
	values := issue.Values
	if len(values) == 0 && len(issue.Errors) > 0 && len(issue.Errors[0]) == 1 {
		values = issue.Errors[0][0].Values
	}
	if len(values) == 0 {
		return
	}
	set := make(map[string]bool, len(values))
	for _, v := range values {
		set[v] = true
	}
	s.values[key] = set
}

// rejects reports whether the schema's enum for key holds no v (false when no enum was read for key).
func (s *listIssueSet) rejects(key, v string) bool {
	set := s.values[key]
	return len(set) > 0 && !set[v]
}

// listIssue is one recorded issue: its key and its JSON text.
type listIssue struct {
	key  string
	text string
}

// listIssues collects a query's issues while ParseListWith reads the rest of it. first is the
// fallback the first issue stood for: with an issue's switch off, or another key not read, the parse
// returns first, the reason it returned before these answers.
type listIssues struct {
	ports  ListPorts
	first  error
	issues []listIssue
}

// add records key's issue text of kind, standing for fb; false (nothing recorded) when the kind's
// switch is off or the issue has no text, and the caller returns fail(fb).
func (c *listIssues) add(kind issueKind, key, text string, fb error) bool {
	if !kind.on(c.ports) || text == "" {
		return false
	}
	if c.first == nil {
		c.first = fb
	}
	c.issues = append(c.issues, listIssue{key: key, text: text})
	return true
}

func (c *listIssues) repeated(kind issueKind, key string, fb error) bool {
	return c.add(kind, key, listIssueTexts.repeated[key], fb)
}

func (c *listIssues) invalid(kind issueKind, key string, fb error) bool {
	return c.add(kind, key, listIssueTexts.invalid[key], fb)
}

func (c *listIssues) item(kind issueKind, key string, index int, fb error) bool {
	head, ok := listIssueTexts.itemHead[key]
	if !ok {
		return false
	}
	return c.add(kind, key, head+strconv.Itoa(index)+listIssueTexts.itemTail[key], fb)
}

// fail is the error a parse that cannot answer returns: the first issue's fallback when one was
// recorded (the reason the query had before), else err.
func (c *listIssues) fail(err error) error {
	if c.first != nil {
		return c.first
	}
	return err
}

// answer is the recorded issues' 400 over c.first, or c.first alone when it cannot be written: a key
// named after an Object.prototype member (req.query is not built here as the app builds it then), or
// a body nodeanswer.ZodErrorBody cannot write.
func (c *listIssues) answer(params []feed.QueryParam) error {
	for _, p := range params {
		if feed.JSObjectPrototypeKey(p.Key) {
			return c.first
		}
	}
	ordered := slices.Clone(c.issues)
	// Stable: elements of one key (an array's indices) keep the order they were recorded in.
	slices.SortStableFunc(ordered, func(a, b listIssue) int {
		return listIssueTexts.order[a.key] - listIssueTexts.order[b.key]
	})
	texts := make([]string, len(ordered))
	for i, is := range ordered {
		texts[i] = is.text
	}
	body, ok := nodeanswer.ZodErrorBody(texts)
	if !ok {
		return c.first
	}
	return nodeanswer.Wrap(c.first, nodeanswer.Answer{Kind: nodeanswer.V1ModelsInputInvalid, Status: 400, Body: body})
}

// jsNumberRE is the ASCII text JS Number() reads as a number (StringToNumber: StrWhiteSpace, then
// nothing, a signed decimal or Infinity, or an unsigned 0x / 0o / 0b literal, then StrWhiteSpace). An
// ASCII text it does not match is NaN; non-ASCII text is not decided here (JS whitespace includes
// Unicode spaces).
var jsNumberRE = regexp.MustCompile(`^[\t\n\v\f\r ]*(?:[+-]?(?:Infinity|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?)|0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+)?[\t\n\v\f\r ]*$`)

// jsNaN reports whether Number(s) is NaN, decided for ASCII s only (ok false otherwise).
func jsNaN(s string) (nan, ok bool) {
	if !feed.IsASCII(s) {
		return false, false
	}
	return !jsNumberRE.MatchString(s), true
}

// handlerErrorCacheControl is noStore's Cache-Control (src/server/utils/endpoint-helpers.ts), which
// handleEndpointError sets on every TRPCError it answers, whatever the handler set before.
const handlerErrorCacheControl = "no-store, max-age=0"

// ErrSortRecentlyAdded is the `v1-models-sort` fallback of `sort=Recently Added` without a text query,
// carrying getModelsRaw's answer: its first statement throws throwBadRequestError('Recently Added sort
// requires a collectionId'), which handleEndpointError writes as `{"message":…}` (JSON.parse of the
// message fails) under noStore (nodeanswer.V1ModelsRecentlyAdded).
func ErrSortRecentlyAdded() error {
	return nodeanswer.Wrap(fallback.New("v1-models-sort"), nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsRecentlyAdded, Status: 400,
		Body: []byte(`{"message":"Recently Added sort requires a collectionId"}`), CacheControl: handlerErrorCacheControl,
	})
}

// ErrIDsRefused is the `v1-models-ids-db-error` fallback of an `ids` value the database refuses as
// getModelsRaw binds it (a fraction, an integer outside int4: `mm."modelId" IN (…)`), carrying the
// app's answer: the driver's error is not a TRPCError, so handleEndpointError's last branch writes the
// generic 500 envelope (restErrorBody(INTERNAL_SERVER_ERROR, GENERIC_SERVER_ERROR_MESSAGE)) under
// noStore (nodeanswer.V1ModelsIDsRefused).
func ErrIDsRefused() error {
	return nodeanswer.Wrap(fallback.New("v1-models-ids-db-error"), nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsIDsRefused, Status: 500,
		Body: []byte(nodeanswer.ServerErrorBody), CacheControl: handlerErrorCacheControl,
	})
}

// ErrUserNotFound is the `v1-models-username-miss` fallback of a username neither the replica nor the
// primary has a user for, carrying getModelsRaw's answer: throwNotFoundError('User not found'),
// written by handleEndpointError as `{"message":…}` with a 404 under noStore
// (nodeanswer.V1ModelsUserNotFound).
func ErrUserNotFound() error {
	return nodeanswer.Wrap(fallback.New("v1-models-username-miss"), nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsUserNotFound, Status: 404,
		Body: []byte(`{"message":"User not found"}`), CacheControl: handlerErrorCacheControl,
	})
}
