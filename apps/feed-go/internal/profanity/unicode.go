package profanity

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// unicode.json is what the check reads past ASCII, written by
// testdata/golden/gen-profanity-unicode.mjs from the Node engine and the app's real matcher, and
// recomputed by src/server/__tests__/feed-go-site-search-profanity.test.ts in the Node the app's tests
// run on (so an obscenity bump or a Node/ICU upgrade that moves it fails there):
//
//   - blacklist / whitelist: each transformer chain's per-character map on every code point past
//     ASCII, the ones it changes (resolveConfusables then the leetspeak and ASCII lower-case maps; the
//     whitelist chain changes none). Every other code point is itself. Its collapse threshold is the
//     chain's: data.json's table for an ASCII output, its `default` for any other.
//   - space: String.prototype.trim's set, which is also RegExp `\s` without the `u` flag.
//   - lowerAscii: the code points past ASCII whose String.prototype.toLowerCase is all ASCII.
//
//go:embed unicode.json
var unicodeJSON []byte

type unicodeFile struct {
	Blacklist  [][2]int             `json:"blacklist"`
	Whitelist  [][2]int             `json:"whitelist"`
	Space      []int                `json:"space"`
	LowerASCII [][2]json.RawMessage `json:"lowerAscii"`
}

// unicodeTables is unicode.json, read.
type unicodeTables struct {
	black, white map[rune]rune
	space        map[rune]struct{} // past ASCII (the ASCII members are jsSpace, checked)
	lower        map[rune]string
}

func parseUnicode(raw []byte) (*unicodeTables, error) {
	var f unicodeFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("profanity unicode: %w", err)
	}
	u := &unicodeTables{space: map[rune]struct{}{}, lower: map[rune]string{}}
	var err error
	if u.black, err = runeMap(f.Blacklist); err != nil {
		return nil, fmt.Errorf("profanity unicode: blacklist: %w", err)
	}
	if u.white, err = runeMap(f.Whitelist); err != nil {
		return nil, fmt.Errorf("profanity unicode: whitelist: %w", err)
	}
	// The confusables alone are thousands: a short table is not obscenity's.
	if len(u.black) < 1000 {
		return nil, fmt.Errorf("profanity unicode: a blacklist map of %d code points", len(u.black))
	}
	var ascii []byte
	for _, c := range f.Space {
		switch {
		case c < 0 || c > 0xffff:
			return nil, fmt.Errorf("profanity unicode: space %d outside the BMP", c)
		case c < utf8.RuneSelf:
			ascii = append(ascii, byte(c))
		default:
			u.space[rune(c)] = struct{}{}
		}
	}
	if string(ascii) != jsSpace || len(u.space) == 0 {
		return nil, fmt.Errorf("profanity unicode: space %q and %d more, want %q and more", ascii, len(u.space), jsSpace)
	}
	for _, e := range f.LowerASCII {
		var c int
		var l string
		if err := json.Unmarshal(e[0], &c); err != nil {
			return nil, fmt.Errorf("profanity unicode: lowerAscii: %w", err)
		}
		if err := json.Unmarshal(e[1], &l); err != nil {
			return nil, fmt.Errorf("profanity unicode: lowerAscii: %w", err)
		}
		if c < utf8.RuneSelf || !utf8.ValidRune(rune(c)) || l == "" || !isASCII(l) {
			return nil, fmt.Errorf("profanity unicode: lowerAscii %d -> %q", c, l)
		}
		u.lower[rune(c)] = l
	}
	return u, nil
}

func runeMap(pairs [][2]int) (map[rune]rune, error) {
	m := make(map[rune]rune, len(pairs))
	for _, p := range pairs {
		if p[0] < utf8.RuneSelf || p[0] > unicode.MaxRune || p[1] < 0 || p[1] > unicode.MaxRune {
			return nil, fmt.Errorf("%d -> %d", p[0], p[1])
		}
		from, to := rune(p[0]), rune(p[1]) //nolint:gosec // G115: both within [0, MaxRune] (checked above)
		if !utf8.ValidRune(from) || !utf8.ValidRune(to) || from == to {
			return nil, fmt.Errorf("%d -> %d", p[0], p[1])
		}
		if _, dup := m[from]; dup {
			return nil, fmt.Errorf("%d twice", p[0])
		}
		m[from] = to
	}
	return m, nil
}

// isSpace is JavaScript's `\s` (and trim's set) on one code point.
func (u *unicodeTables) isSpace(r rune) bool {
	if 0 <= r && r < utf8.RuneSelf {
		return isJSSpace(byte(r))
	}
	_, ok := u.space[r]
	return ok
}

// trim is String.prototype.trim.
func (u *unicodeTables) trim(s string) string { return strings.TrimFunc(s, u.isSpace) }

// lowerToASCII is s.toLowerCase() when that is all ASCII, and whether it is. JavaScript lower-cases
// each code point on its own except a final capital sigma, whose forms are both outside ASCII, so a
// text is all ASCII once lower-cased exactly when each of its code points is.
func (u *unicodeTables) lowerToASCII(s string) (string, bool) {
	var b strings.Builder
	for _, r := range s {
		switch {
		case 'A' <= r && r <= 'Z':
			b.WriteRune(r + ('a' - 'A'))
		case r < utf8.RuneSelf:
			b.WriteRune(r)
		default:
			l, ok := u.lower[r]
			if !ok {
				return "", false
			}
			b.WriteString(l)
		}
	}
	return b.String(), true
}

// The Unicode verdicts ProfaneUnicode cannot prove.
var (
	// errTextInvalid: invalid UTF-8 or U+FFFD. The request reader keeps invalid bytes as they are,
	// while Node's decoder replaces them, and encoding/json replaces a lone surrogate escape that
	// JavaScript keeps: a U+FFFD here may be any of them.
	errTextInvalid = errors.New("profanity: text with invalid UTF-8 or U+FFFD")
	// errListUnicode: non-ASCII text with an allow entry outside ASCII, which JavaScript lower-cases
	// and searches for in ways this port does not reproduce.
	errListUnicode = errors.New("profanity: non-ASCII text with an allow entry outside ASCII")
)

// unicodeOK is whether text is one ProfaneUnicode reads: valid UTF-8 with no U+FFFD.
func unicodeOK(text string) bool {
	return utf8.ValidString(text) && !strings.ContainsRune(text, utf8.RuneError)
}

// ProfaneUnicode is `analyze(text).isProfane` on any text, as Profane is on ASCII text: ASCII text
// through Profane's matcher (its allow set widened by the entries JavaScript lower-cases to ASCII),
// any other through the code-point matcher below. errTextInvalid and errListUnicode are the texts it
// cannot prove.
func (f *Filter) ProfaneUnicode(text string) (bool, error) {
	if f.uni == nil {
		return false, ErrUnproven
	}
	if isASCII(text) {
		return f.profaneASCII(text, f.allowLowered), nil
	}
	if !unicodeOK(text) {
		return false, errTextInvalid
	}
	if f.allowNonASCII {
		return false, errListUnicode
	}
	return f.profaneUnicode(text), nil
}

// applyUnicode is RegExpMatcher.applyTransformers on valid UTF-8 text, as apply is on ASCII: the
// CharacterIterator's code points, each through the per-character maps (the ASCII table, then extra
// past ASCII) and collapseDuplicates (by output code point), appended as String.fromCodePoint does.
// The transformed text is returned as one byte per UTF-16 code unit: an ASCII unit as itself, any
// other as 0x80, which Go's regexp reads as one character (U+FFFD) no ASCII literal matches and no
// `\b` counts as a word character, exactly what a JavaScript regexp without the `u` flag sees in a
// code unit past ASCII (the patterns are ASCII: Build refuses any other). With it, for each byte, the
// UTF-16 index of the input character it came from (both units of an astral output carry it).
func (c *chain) applyUnicode(text string, extra map[rune]rune) (string, []int) {
	out := make([]byte, 0, len(text))
	idx := make([]int, 0, len(text))
	last := rune(-1)
	remaining := 0
	unlimited := false
	pos := 0
	for _, r := range text {
		ch := r
		if r < utf8.RuneSelf {
			ch = rune(c.char[r])
		} else if m, ok := extra[r]; ok {
			ch = m
		}
		var keep bool
		if ch == last {
			keep = unlimited || remaining > 0
			remaining--
		} else {
			th := c.def
			if ch < utf8.RuneSelf {
				th = c.threshold[ch]
			}
			last = ch
			unlimited = th < 0
			remaining = th - 1
			keep = unlimited || th > 0
		}
		if keep {
			switch {
			case 0 <= ch && ch < utf8.RuneSelf:
				out = append(out, byte(ch))
				idx = append(idx, pos)
			case ch < 0x10000:
				out = append(out, 0x80)
				idx = append(idx, pos)
			default:
				out = append(out, 0x80, 0x80)
				idx = append(idx, pos, pos)
			}
		}
		pos += utf16.RuneLen(r)
	}
	return string(out), idx
}

// profaneUnicode is Profane's algorithm on the text's UTF-16 code units, which is what obscenity and
// SimpleProfanityFilter index: the match and interval ends widened over a surrogate pair, the word
// around a match widened over the units `/[\s\W]/` does not match (ASCII word characters only: every
// unit past ASCII is `\W`), and the allow set compared with that word's toLowerCase().trim().
func (f *Filter) profaneUnicode(text string) bool {
	return len(f.matchesUnicode(text, utf16.Encode([]rune(text)), true)) > 0
}

// unitMatch is one blocked-term match SimpleProfanityFilter keeps (getAllMatches, then
// excludeWhitelisted): the term's id (its index in Filter.terms, which is DataSet.build's
// assignIncrementingIds order), the inclusive UTF-16 interval in the input, and obscenity's
// matchLength, the code points of the matched TRANSFORMED text (`[...match[0]].length`).
type unitMatch struct {
	term, start, end, length int
}

// matchesUnicode is getAllMatches(text) less excludeWhitelisted's, in getAllMatches' unsorted order
// (by term, then position): profaneUnicode's algorithm, collecting every match (or only the first,
// with first). units is text's UTF-16 encoding.
func (f *Filter) matchesUnicode(text string, units []uint16, first bool) []unitMatch {
	// The inclusive end, moved onto the low half when it is the high half of a pair (getAllMatches,
	// getWhitelistedIntervals).
	widen := func(end int) int {
		if end < len(units)-1 && isHighSurrogate(units[end]) && isLowSurrogate(units[end+1]) {
			return end + 1
		}
		return end
	}
	type interval struct{ lo, hi int }
	var intervals []interval
	wt, wmap := f.whitelist.applyUnicode(text, f.uni.white)
	for _, term := range f.whitelisted {
		// An ASCII term (Build keeps no other) can only match ASCII units: 0x80 is none of its bytes.
		for lastEnd := 0; lastEnd <= len(wt); {
			i := strings.Index(wt[lastEnd:], term)
			if i < 0 {
				break
			}
			start := lastEnd + i
			intervals = append(intervals, interval{wmap[start], widen(wmap[start+len(term)-1])})
			lastEnd = start + len(term)
		}
	}
	bt, bmap := f.blacklist.applyUnicode(text, f.uni.black)
	var out []unitMatch
	for id, re := range f.terms {
		for _, m := range re.FindAllStringIndex(bt, -1) {
			start, end := bmap[m[0]], widen(bmap[m[1]-1])
			covered := false
			for _, iv := range intervals {
				if iv.lo <= start && end <= iv.hi {
					covered = true
					break
				}
			}
			if covered {
				continue
			}
			if f.allowedWord(units, start, end+1) {
				continue
			}
			out = append(out, unitMatch{term: id, start: start, end: end, length: codePoints(bmap, m[0], m[1])})
			if first {
				return out
			}
		}
	}
	return out
}

// codePoints is the number of code points in the transformed text's bytes [lo, hi): applyUnicode
// writes one byte per code unit, and the two units of one astral character carry the same input
// index, so a pair wholly inside the range is one code point. A lone half at either end of the range
// is one, as `[...s]` counts a lone surrogate.
func codePoints(idx []int, lo, hi int) int {
	n := hi - lo
	for i := lo; i+1 < hi; i++ {
		if idx[i] == idx[i+1] {
			n--
			i++
		}
	}
	return n
}

// allowedWord is isWhitelistedWord(extractFullWord(text, start, end)) on UTF-16 units: the word
// widened over ASCII word characters, lower-cased, trimmed, and looked up. Every allow-set entry is
// ASCII here (ProfaneUnicode hands back a list with any other), so a word that is not all ASCII once
// lower-cased and trimmed is on no entry.
func (f *Filter) allowedWord(units []uint16, start, end int) bool {
	for start > 0 && units[start-1] < utf8.RuneSelf && isWordChar(byte(units[start-1])) {
		start--
	}
	for end < len(units) && units[end] < utf8.RuneSelf && isWordChar(byte(units[end])) {
		end++
	}
	var lowered []rune
	for _, r := range utf16.Decode(units[start:end]) {
		switch {
		case 'A' <= r && r <= 'Z':
			lowered = append(lowered, r+('a'-'A'))
		case r < utf8.RuneSelf:
			lowered = append(lowered, r)
		default:
			if l, ok := f.uni.lower[r]; ok {
				lowered = append(lowered, []rune(l)...)
			} else {
				lowered = append(lowered, r) // lower-cases outside ASCII (or is a space trim may drop)
			}
		}
	}
	lo, hi := 0, len(lowered)
	for lo < hi && f.uni.isSpace(lowered[lo]) {
		lo++
	}
	for hi > lo && f.uni.isSpace(lowered[hi-1]) {
		hi--
	}
	for _, r := range lowered[lo:hi] {
		if r >= utf8.RuneSelf {
			return false
		}
	}
	word := string(lowered[lo:hi])
	if _, ok := f.whitelistSet[word]; ok {
		return true
	}
	_, ok := f.allowLowered[word]
	return ok
}

func isHighSurrogate(u uint16) bool { return 0xd800 <= u && u <= 0xdbff }
func isLowSurrogate(u uint16) bool  { return 0xdc00 <= u && u <= 0xdfff }
