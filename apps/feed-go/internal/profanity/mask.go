package profanity

import (
	"context"
	"errors"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Masking: the server's profanity mask on user rich text (src/server/services/profanity-mask.service.ts
// maskProfanityInHtml), over SimpleProfanityFilter.clean (src/libs/profanity-simple) and obscenity
// 0.4.5's TextCensor with asteriskCensorStrategy. Held to the real Node functions by
// testdata/golden/profanity-mask/ (gen-profanity-mask.mjs writes it from Node; the Node test
// src/server/__tests__/feed-go-profanity-mask.test.ts recomputes every output).

// Clean is SimpleProfanityFilter.clean(text): every blocked-term match getAllMatches finds, less
// those inside a whitelisted interval or whose whole word is on the allow set, replaced by
// TextCensor.applyTo with asteriskCensorStrategy. Errors are the texts this port does not prove:
// ErrUnproven without the Unicode tables, errTextInvalid for invalid UTF-8, errListUnicode for
// non-ASCII text under an allow entry outside ASCII. U+FFFD is accepted here: the text is a stored
// one (valid UTF-8 from Postgres), so a U+FFFD in it is that character and nothing else.
func (f *Filter) Clean(text string) (string, error) {
	if f.uni == nil {
		return "", ErrUnproven
	}
	if !utf8.ValidString(text) {
		return "", errTextInvalid
	}
	if !isASCII(text) && f.allowNonASCII {
		return "", errListUnicode
	}
	if text == "" {
		return "", nil
	}
	units := utf16.Encode([]rune(text))
	matches := f.matchesUnicode(text, units, false)
	if len(matches) == 0 {
		return text, nil
	}
	return censor(units, matches), nil
}

// censor is TextCensor.applyTo(input, matches) with asteriskCensorStrategy, on UTF-16 units. The
// matches are sorted by compareMatchByPositionAndId (start, then end, then term id; Array.prototype.sort
// is stable). A match wholly before the last censored end is skipped; one overlapping it is censored
// from that end on, but with its OWN matchLength of asterisks (the strategy is given the match spread
// with only startIndex moved), so overlapping matches lengthen the text, exactly as Node's does.
func censor(units []uint16, matches []unitMatch) string {
	sorted := append([]unitMatch(nil), matches...)
	sort.SliceStable(sorted, func(i, j int) bool {
		a, b := sorted[i], sorted[j]
		if a.start != b.start {
			return a.start < b.start
		}
		if a.end != b.end {
			return a.end < b.end
		}
		return a.term < b.term
	})
	var out []uint16
	last := 0 // the end of the last match, plus one
	for _, m := range sorted {
		if last > m.end {
			continue // wholly inside the previous span
		}
		if m.start >= last {
			out = append(out, units[last:m.start]...)
		}
		for i := 0; i < m.length; i++ {
			out = append(out, '*')
		}
		last = m.end + 1
	}
	out = append(out, units[last:]...)
	return string(utf16.Decode(out))
}

// markup is mask-profanity.ts's MARKUP_REGEX, /<span[^>]*data-type="mention"[^>]*>.*?<\/span>|<[^>]+>/gi,
// as JavaScript reads it without the `u` flag: `i` folds ASCII letters only (Go's (?i) would also
// fold U+017F into `s` and U+212A into `k`), and `.` stops at every line terminator JavaScript names
// (\n, \r, U+2028, U+2029), where Go's stops at \n only. `[^>]` matches any character, newlines
// included, in both.
var markup = regexp.MustCompile(`<` + asciiFold("span") + `[^>]*` + asciiFold(`data-type="mention"`) + `[^>]*>` +
	`[^\n\r\x{2028}\x{2029}]*?</` + asciiFold("span") + `>|<[^>]+>`)

// asciiFold spells s with each ASCII letter as a class of its two cases.
func asciiFold(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case 'a' <= c && c <= 'z':
			b.WriteString("[" + string(c) + string(c-'a'+'A') + "]")
		case 'A' <= c && c <= 'Z':
			b.WriteString("[" + string(c-'A'+'a') + string(c) + "]")
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	return b.String()
}

// MaskOutsideMarkup is maskProfanityOutsideMarkup(html, filter): Clean on each run of text between
// markup matches, the markup (a whole mention span, or one tag) kept verbatim. Under an allow entry
// outside ASCII any non-ASCII html is handed back whole (errListUnicode), wherever the non-ASCII
// sits: Clean would answer a run that is all ASCII, but the conservative rule is the one the golden
// states and the one a reader can check.
func (f *Filter) MaskOutsideMarkup(html string) (string, error) {
	if f.uni != nil && f.allowNonASCII && !isASCII(html) {
		return "", errListUnicode
	}
	var b strings.Builder
	last := 0
	for _, m := range markup.FindAllStringIndex(html, -1) {
		run, err := f.Clean(html[last:m[0]])
		if err != nil {
			return "", err
		}
		b.WriteString(run)
		b.WriteString(html[m[0]:m[1]])
		last = m[1]
	}
	run, err := f.Clean(html[last:])
	if err != nil {
		return "", err
	}
	b.WriteString(run)
	return b.String(), nil
}

// MaskHTML is maskHtml(html, filter): nil when html is empty or masking leaves it unchanged (the
// `null` of MaskedText), else the masked text.
func (f *Filter) MaskHTML(html string) (*string, error) {
	if html == "" {
		return nil, nil
	}
	masked, err := f.MaskOutsideMarkup(html)
	if err != nil {
		return nil, err
	}
	if masked == html {
		return nil, nil
	}
	return &masked, nil
}

// Masking is the filter maskProfanityInHtml masks with now: with `profanity-managed-list` on, the
// filter the two rows build (the same read and build Check uses: getServerProfanityFilter's lists);
// off reports off (Node computes no mask: every MaskedText is undefined). A nil filter that is not
// off is unproven, with the reason (a metric label).
func (c *Checker) Masking(ctx context.Context) (f *Filter, off bool, reason string) {
	if c == nil || c.Data == nil || c.Redis == nil || c.Flag == nil || c.Data.uni == nil {
		return nil, false, ReasonUnconfigured
	}
	switch {
	case c.Flag.On():
	case c.Flag.Off():
		return nil, true, ""
	default:
		return nil, false, ReasonFlag
	}
	// The state read above, not a second read: a flip between two reads would mask with the flag-off
	// filter while reporting the flag on.
	f, reason = c.filterFor(ctx, true)
	return f, false, reason
}

// MaskReason is the unproven reason for a Clean / MaskHTML error.
func MaskReason(err error) string {
	switch {
	case errors.Is(err, errTextInvalid):
		return ReasonTextInvalid
	case errors.Is(err, errListUnicode):
		return ReasonListUnicode
	}
	return ReasonText
}
