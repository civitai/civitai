package nodeanswer

import (
	"bytes"
	"encoding/json"
)

// CompactASCII is a projected zod issue (inputschema.Issues) as JSON.stringify writes it, without the
// file's indentation; ok is false for a text that is not JSON or holds anything but printable ASCII,
// which ZodErrorBody could not escape as JSON.stringify does (such an issue is never answered).
func CompactASCII(raw json.RawMessage) (string, bool) {
	var b bytes.Buffer
	if json.Compact(&b, raw) != nil || !plainASCII(b.String()) {
		return "", false
	}
	return b.String(), true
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

// ZodErrorBody is a REST route's `res.status(400).json({ error: zodError })` for issues, each one
// issue's compact JSON text (CompactASCII), already in the order zod reports them: the ZodError
// serializes to its enumerable own properties, `name` and `message`, and zod 4's message is
// JSON.stringify(issues, null, 2) (json.Indent writes the same text: two spaces, `": "`, an empty
// array as `[]`), escaped as JSON.stringify escapes a string. ok is false for a message holding
// anything but printable ASCII and newlines.
func ZodErrorBody(issues []string) ([]byte, bool) {
	var list bytes.Buffer
	list.WriteByte('[')
	for i, t := range issues {
		if i > 0 {
			list.WriteByte(',')
		}
		list.WriteString(t)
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
