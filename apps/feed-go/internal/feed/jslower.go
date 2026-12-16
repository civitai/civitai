package feed

import (
	"strings"
	"unicode"
)

// JSLower is String.prototype.toLowerCase for s, where this service decides it exactly. JS lowercases
// by Unicode's full case mapping: the simple mapping (unicode.ToLower) for every code point but
// U+0130, whose lowercase is "i̇" (two code points), and the conditional Final_Sigma rule for U+03A3,
// whose lowercase is ς or σ by its neighbours. ok is false when s holds a code point Go's Unicode
// tables do not assign (JS may know a case mapping for it that Go does not). sigma reports a U+03A3 in
// s: out then holds σ for each, which a caller must not compare as JS's text (it may be ς there), only
// rely on out holding a σ or ς where s held Σ.
func JSLower(s string) (out string, ok, sigma bool) {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch {
		case r < 0x80:
			if r >= 'A' && r <= 'Z' {
				r += 'a' - 'A'
			}
			b.WriteRune(r)
		case r == 0x130:
			b.WriteString("i̇")
		case r == 0x3A3:
			sigma = true
			b.WriteRune(0x3C3)
		case !assigned(r):
			return "", false, sigma
		default:
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String(), true, sigma
}

// assigned reports whether Go's Unicode tables assign r a general category (Cn, unassigned, is the one
// left out; Cs cannot occur in a Go string's runes).
func assigned(r rune) bool {
	return unicode.In(r, unicode.L, unicode.M, unicode.N, unicode.P, unicode.S, unicode.Z, unicode.Cc, unicode.Cf, unicode.Co)
}

// HasSigma reports whether s holds a lowercase sigma, σ or ς.
func HasSigma(s string) bool {
	return strings.ContainsRune(s, 0x3C3) || strings.ContainsRune(s, 0x3C2)
}
