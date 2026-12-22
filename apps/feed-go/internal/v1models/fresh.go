package v1models

import (
	"net/http"
	"regexp"
	"strings"
)

// Next answers a conditional request to either model route itself: res.json → sendData
// (next/dist/server/api-utils/node/api-resolver.js) sets the ETag, then sendEtagResponse
// (next/dist/server/send-payload.js) answers 304 with an empty body when
// `fresh(req.headers, { etag })` (next/dist/compiled/fresh/index.js, the `fresh` package Next
// bundles; Next 16.4.5) is true. Fresh is that function for the one response header Next passes,
// the ETag: there is no Last-Modified, so any If-Modified-Since makes the request not fresh.
//
// The model routes hold the reads to ASCII text in one header line each (ConditionalUnsupported falls
// back otherwise): JS's `\s` and Node's joining of repeated header lines are then not in play. The
// model-versions route with FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG decides those too, reading the
// headers as Node hands them to Next (NodeConditionalHeaders) before Fresh.

// conditionalHeaders are the request headers fresh reads.
var conditionalHeaders = []string{"If-None-Match", "If-Modified-Since", "Cache-Control"}

// noCacheRe is fresh's `/(?:^|,)\s*?no-cache\s*?(?:,|$)/` over ASCII text, where JS's `\s` is
// [\t\n\v\f\r ] (Go's `\s` has no \v). Case-sensitive, as fresh's.
var noCacheRe = regexp.MustCompile(`(?:^|,)[\t\n\v\f\r ]*?no-cache[\t\n\v\f\r ]*?(?:,|$)`)

// ConditionalUnsupported reports whether a conditional request (an If-None-Match or
// If-Modified-Since line, empty or not) is one Fresh does not decide as Next does: one of the
// headers fresh reads sent on more than one line (Node joins If-None-Match and Cache-Control lines
// with ", " and keeps the first If-Modified-Since), or holding a byte outside ASCII.
func ConditionalUnsupported(h http.Header) bool {
	if len(h.Values("If-None-Match")) == 0 && len(h.Values("If-Modified-Since")) == 0 {
		return false
	}
	for _, name := range conditionalHeaders {
		vals := h.Values(name)
		if len(vals) > 1 {
			return true
		}
		for _, v := range vals {
			for i := 0; i < len(v); i++ {
				if v[i] >= 0x80 {
					return true
				}
			}
		}
	}
	return false
}

// NodeConditionalHeaders is the three headers fresh reads as Node's http parser hands them to Next
// (req.headers), for a request ConditionalUnsupported refuses: If-None-Match and Cache-Control lines
// joined with ", " (an empty line included: `", W/\"x\""`), the first If-Modified-Since line kept and
// the rest dropped. Node decodes a header value as latin1, one character per byte, so the bytes are
// kept as they are: fresh compares and splits them as Fresh does, but for JS's `\s`, which in latin1
// also matches U+00A0 (byte 0xA0; Fresh's no-cache test reads it so). Held to Node's own parser and
// Next's bundled fresh over raw request lines (testdata/golden/v1-model-versions/region-etag.json,
// `conditional`).
func NodeConditionalHeaders(h http.Header) http.Header {
	out := http.Header{}
	if v := h.Values("If-None-Match"); len(v) > 0 {
		out.Set("If-None-Match", strings.Join(v, ", "))
	}
	if v := h.Values("If-Modified-Since"); len(v) > 0 {
		out.Set("If-Modified-Since", v[0])
	}
	if v := h.Values("Cache-Control"); len(v) > 0 {
		out.Set("Cache-Control", strings.Join(v, ", "))
	}
	return out
}

// latin1NoCache is noCacheRe over a header value Node decoded as latin1: a byte 0xA0 is whitespace to
// JS's `\s` (U+00A0), and any other byte above ASCII is a character no part of the pattern matches.
// So the value is read with 0xA0 as a space and every other such byte as `x` (not whitespace, not a
// comma, not a letter of no-cache); an ASCII value is read unchanged.
func latin1NoCache(v string) bool {
	b := []byte(v)
	for i, c := range b {
		switch {
		case c == 0xA0:
			b[i] = ' '
		case c >= 0x80:
			b[i] = 'x'
		}
	}
	return noCacheRe.Match(b)
}

// Fresh is Next's `fresh(req.headers, { etag })`: whether the answer whose ETag is etag is a 304.
//
//   - neither If-Modified-Since nor If-None-Match (an empty value is absent): not fresh;
//   - a Cache-Control naming no-cache: not fresh;
//   - an If-None-Match other than `*`: fresh only if one of its comma-separated tokens equals the
//     ETag, or `W/` + the ETag, or is the ETag with `W/` dropped (weak on either side);
//   - any If-Modified-Since: not fresh (Next passes no Last-Modified), whatever If-None-Match says;
//   - else (a matching or `*` If-None-Match alone): fresh.
func Fresh(h http.Header, etag string) bool {
	ims, inm := h.Get("If-Modified-Since"), h.Get("If-None-Match")
	if ims == "" && inm == "" {
		return false
	}
	if cc := h.Get("Cache-Control"); cc != "" && latin1NoCache(cc) {
		return false
	}
	if inm != "" && inm != "*" {
		if etag == "" {
			return false
		}
		matched := false
		for _, tok := range parseTokenList(inm) {
			if tok == etag || tok == "W/"+etag || "W/"+tok == etag {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	// `!lastModified || !(parseHttpDate(lastModified) <= parseHttpDate(modifiedSince))`: there is
	// no Last-Modified, so an If-Modified-Since is never satisfied.
	return ims == ""
}

// parseTokenList is fresh's parseTokenList: the comma-separated tokens of s, each with the spaces
// (only 0x20) before and after it dropped; an empty token is kept.
func parseTokenList(s string) []string {
	var list []string
	start, end := 0, 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case ' ':
			if start == end {
				start, end = i+1, i+1
			}
		case ',':
			list = append(list, s[start:end])
			start, end = i+1, i+1
		default:
			end = i + 1
		}
	}
	return append(list, s[start:end])
}
