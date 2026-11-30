package profanity

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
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
		from, to := rune(p[0]), rune(p[1])
		if from < utf8.RuneSelf || !utf8.ValidRune(from) || !utf8.ValidRune(to) || from == to {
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
	if r < utf8.RuneSelf {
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

// ProfaneUnicode is `analyze(text).isProfane` on any text. Not implemented yet: every text is
// ErrUnproven.
func (f *Filter) ProfaneUnicode(text string) (bool, error) { return false, ErrUnproven }

// profaneUnicode is Profane's algorithm on the text's UTF-16 code units. Not implemented yet.
func (f *Filter) profaneUnicode(text string) bool { return false }
