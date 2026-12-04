// Package apipolicy holds the facts of the app's API request policy (applyApiRequestPolicy,
// src/server/middleware/api-request-policy.ts) the public route reads: the default region block list,
// the user agents a verified crawler must carry, the crawlers verifyBot names with their published
// address ranges (VerifiedBot), the default API Cache-Control, and the 451 the app answers a blocked
// region with.
//
// apipolicy.json is generated from the Node modules by scripts/feed-go-api-policy.ts, and
// scripts/__tests__/feed-go-api-policy.schema-drift.test.ts fails when the two differ, so no list here is a
// transcription.
package apipolicy

import (
	_ "embed"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

//go:embed apipolicy.json
var policyJSON []byte

// RegionBlock is one RegionBlockConfig entry (src/server/utils/region-blocking.ts).
type RegionBlock struct {
	Region        string `json:"region"`
	EffectiveDate string `json:"effectiveDate"` // YYYY-MM-DD, read as its end of day UTC
}

type botPattern struct {
	Name       string `json:"name"`
	Source     string `json:"source"`
	IgnoreCase bool   `json:"ignoreCase"`
}

// RegionBlockAnswer is API_REGION_BLOCK (api-request-policy.ts): the status, Content-Type and body
// every API path of the app answers a request from a blocked region with.
type RegionBlockAnswer struct {
	Status      int    `json:"status"`
	ContentType string `json:"contentType"`
	Body        string `json:"body"`
}

// verifiedBotJSON is one crawler verifyBot names (BOT_UA_PATTERNS key order) with its BOT_CIDRS.
type verifiedBotJSON struct {
	Name  string   `json:"name"`
	Cidrs []string `json:"cidrs"`
}

// VerifiedBotCase is one request (its headers) and the crawler resolveVerifiedBotHeader decides for it
// on a tRPC path, computed by the app's own function when apipolicy.json was generated ("" = none).
type VerifiedBotCase struct {
	Headers map[string]string `json:"headers"`
	Bot     *string           `json:"bot"`
}

var policy struct {
	RegionBlockDefault   []RegionBlock     `json:"regionBlockDefault"`
	BotUserAgentPatterns []botPattern      `json:"botUserAgentPatterns"`
	VerifiedBots         []verifiedBotJSON `json:"verifiedBots"`
	VerifiedBotCases     []VerifiedBotCase `json:"verifiedBotCases"`
	PrivateCacheControl  string            `json:"privateCacheControl"`
	RegionBlockResponse  RegionBlockAnswer `json:"regionBlockResponse"`
}

var botPatterns []*regexp.Regexp

// verifiedBot is one crawler as verifyBot tries it: its user-agent pattern and its ranges.
type verifiedBot struct {
	name  string
	re    *regexp.Regexp
	cidrs []cidr
}

// verifiedBots is in verifyBot's order: the first pattern a user agent matches decides.
var verifiedBots []verifiedBot

func init() {
	if err := json.Unmarshal(policyJSON, &policy); err != nil {
		panic("apipolicy: apipolicy.json: " + err.Error())
	}
	rb := policy.RegionBlockResponse
	if len(policy.BotUserAgentPatterns) == 0 || policy.PrivateCacheControl == "" ||
		rb.Status < 400 || rb.Status > 599 || rb.ContentType == "" || rb.Body == "" {
		panic("apipolicy: apipolicy.json is incomplete")
	}
	byName := map[string]*regexp.Regexp{}
	for _, p := range policy.BotUserAgentPatterns {
		src := p.Source
		if p.IgnoreCase {
			src = "(?i)" + src
		}
		re := regexp.MustCompile(src)
		botPatterns = append(botPatterns, re)
		byName[p.Name] = re
	}
	if len(policy.VerifiedBots) != len(policy.BotUserAgentPatterns) || len(policy.VerifiedBotCases) == 0 {
		panic("apipolicy: apipolicy.json: verifiedBots does not name every bot pattern")
	}
	for _, b := range policy.VerifiedBots {
		re := byName[b.Name]
		if re == nil {
			panic("apipolicy: apipolicy.json: verified bot " + b.Name + " has no pattern")
		}
		vb := verifiedBot{name: b.Name, re: re}
		for _, c := range b.Cidrs {
			parsed, err := parseCidr(c)
			switch {
			case errors.Is(err, errInvalid):
				// parsePrefixes drops an entry parseCidr refuses.
			case err != nil:
				panic("apipolicy: apipolicy.json: range " + c + " is in a form not read here as the app reads it")
			default:
				vb.cidrs = append(vb.cidrs, parsed)
			}
		}
		if len(vb.cidrs) == 0 {
			panic("apipolicy: apipolicy.json: verified bot " + b.Name + " has no ranges")
		}
		verifiedBots = append(verifiedBots, vb)
	}
}

// RegionBlockDefault is DEFAULT_REGION_BLOCK_CONFIG: the block list when REGION_BLOCK_CONFIG is unset.
func RegionBlockDefault() []RegionBlock {
	return append([]RegionBlock(nil), policy.RegionBlockDefault...)
}

// RegionBlockResponse is API_REGION_BLOCK: the app's answer to a request from a blocked region.
func RegionBlockResponse() RegionBlockAnswer { return policy.RegionBlockResponse }

// PrivateCacheControl is PRIVATE_CACHE_CONTROL (src/server/middleware/middleware-utils.ts).
func PrivateCacheControl() string { return policy.PrivateCacheControl }

// IsCrawlerUserAgent reports whether ua matches one of BOT_UA_PATTERNS (verify-bot.ts). verifyBot
// grants a request the verified-crawler header only when its user agent matches one of these (and its
// IP is in that crawler's published ranges), so a request that does not match can never be one.
func IsCrawlerUserAgent(ua string) bool {
	if ua == "" {
		return false
	}
	for _, re := range botPatterns {
		if re.MatchString(ua) {
			return true
		}
	}
	return false
}

// VerifiedBotCases is apipolicy.json's verifiedBotCases: the app's own decisions, for tests.
func VerifiedBotCases() []VerifiedBotCase {
	return append([]VerifiedBotCase(nil), policy.VerifiedBotCases...)
}

// ErrUnreadable is a request whose user agent matches a crawler pattern but whose user agent or client
// address is in a form VerifiedBot does not read exactly as the app does (a non-ASCII user agent, which
// the app's case-insensitive patterns fold differently from RE2's; an address part that JavaScript's
// Number or parseInt reads leniently: signs, spaces, hex prefixes). Only the app can decide it.
var ErrUnreadable = errors.New("apipolicy: crawler request in a form only the app reads")

// VerifiedBot is resolveVerifiedBotHeader (src/server/middleware/api-request-policy.ts) on a bot-aware
// path, as the production app decides it: the crawler verifyBot (bot-detection/verify-bot.ts) names
// for the request's user agent and client address (getClientIp), or "" for none, in which case the app
// removes any verified-crawler header the request carried. Every tRPC path is bot-aware
// (isBotAwarePath: /api/trpc/), so the path is not read. The app's non-production allowances (the
// BOT_TEST_IPS list, 127.0.0.1 for a request with no address) are not followed: they are off in
// production.
//
// The first crawler whose pattern matches the user agent decides: an address outside its ranges is no
// crawler, even when another crawler's pattern also matches. ErrUnreadable: see there.
func VerifiedBot(h http.Header) (string, error) {
	ua := h.Get("User-Agent")
	if ua == "" {
		return "", nil
	}
	var bot *verifiedBot
	for i := range verifiedBots {
		if verifiedBots[i].re.MatchString(ua) {
			bot = &verifiedBots[i]
			break
		}
	}
	if bot == nil {
		// RE2's case folding is a superset of the app's for these ASCII patterns, so no match here is
		// no match there either.
		return "", nil
	}
	if !isASCII(ua) {
		return "", ErrUnreadable
	}
	ip := ClientIP(h)
	if ip == "" {
		return "", nil
	}
	a, err := parseIP(ip)
	switch {
	case errors.Is(err, errInvalid):
		return "", nil // verifyBot: an address that does not parse is no crawler
	case err != nil:
		return "", ErrUnreadable
	}
	for _, c := range bot.cidrs {
		if c.contains(a) {
			return bot.name, nil
		}
	}
	return "", nil
}

// ClientIP is getClientIp in production: cf-connecting-ip when the request carries it at all (an empty
// value included, which is then no address), else the first entry of x-forwarded-for, trimmed; "" for
// none. A header sent more than once is read joined with ", ", as Node's request headers join it.
func ClientIP(h http.Header) string {
	if v := h.Values("Cf-Connecting-Ip"); len(v) > 0 {
		return strings.Join(v, ", ")
	}
	if v := h.Values("X-Forwarded-For"); len(v) > 0 {
		first, _, _ := strings.Cut(strings.Join(v, ", "), ",")
		// String.prototype.trim also removes non-ASCII spaces; one left here fails parseIP as
		// unreadable, never as a decision.
		return strings.Trim(first, " \t\n\v\f\r")
	}
	return ""
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

// errInvalid is an address verifyBot's parser throws on (the request is then no crawler); errUnread is
// one it might read leniently, which only the app can decide (ErrUnreadable).
var (
	errInvalid = errors.New("invalid address")
	errUnread  = errors.New("address not read exactly")
)

// addr is an address as verify-bot.ts's ipToBigInt reads it: 128 bits (hi, lo), an IPv4 one in the
// low 32 bits of lo.
type addr struct {
	hi, lo uint64
	v6     bool
}

// cidr is parseCidr's result: the network (the address masked to its prefix) and the prefix.
type cidr struct {
	network addr
	prefix  int
}

// mask is maskFor(prefix, totalBits) as (hi, lo).
func mask(prefix int, v6 bool) (hi, lo uint64) {
	if !v6 {
		if prefix == 0 {
			return 0, 0
		}
		return 0, uint64(^uint32(0) << (32 - prefix))
	}
	switch {
	case prefix == 0:
		return 0, 0
	case prefix <= 64:
		return ^uint64(0) << (64 - prefix), 0
	default:
		return ^uint64(0), ^uint64(0) << (128 - prefix)
	}
}

// contains is ipMatchesCidr: the same family and the address masked to the prefix is the network.
func (c cidr) contains(a addr) bool {
	if a.v6 != c.network.v6 {
		return false
	}
	mh, ml := mask(c.prefix, a.v6)
	return a.hi&mh == c.network.hi && a.lo&ml == c.network.lo
}

// parseCidr is verify-bot.ts's parseCidr. The prefix is read as digits only (Number reads more).
func parseCidr(s string) (cidr, error) {
	slash := strings.IndexByte(s, '/')
	if slash == -1 {
		return cidr{}, errInvalid
	}
	a, err := parseIP(s[:slash])
	if err != nil {
		return cidr{}, err
	}
	total := 32
	if a.v6 {
		total = 128
	}
	prefix, ok := decimal(s[slash+1:])
	if !ok || s[slash+1:] == "" {
		return cidr{}, errUnread
	}
	if prefix > uint64(total) {
		return cidr{}, errInvalid
	}
	p := int(prefix) //nolint:gosec // G115: prefix is at most 128 (checked above)
	mh, ml := mask(p, a.v6)
	return cidr{network: addr{hi: a.hi & mh, lo: a.lo & ml, v6: a.v6}, prefix: p}, nil
}

// parseIP is ipToBigInt with verifyBot's family test (an address with a colon is IPv6).
func parseIP(s string) (addr, error) {
	if strings.Contains(s, ":") {
		return parseIPv6(s)
	}
	v, err := parseIPv4(s)
	return addr{lo: uint64(v)}, err
}

// parseIPv4 is ipv4ToBigInt: exactly four dot-separated parts, each Number(part) an integer 0..255.
// Number reads "" as 0 and a run of digits as its decimal value, both read here; any other part
// (Number also reads signs, spaces, hex and exponents) is errUnread.
func parseIPv4(s string) (uint32, error) {
	parts := strings.Split(s, ".")
	if len(parts) != 4 {
		return 0, errInvalid
	}
	var acc uint32
	for _, p := range parts {
		n, ok := decimal(p)
		if !ok {
			return 0, errUnread
		}
		if n > 255 {
			return 0, errInvalid
		}
		acc = acc<<8 | uint32(n)
	}
	return acc, nil
}

// parseIPv6 is ipv6ToBigInt: the zone dropped, an IPv4 tail read as two groups' worth of bits, "::"
// expanded, then exactly eight groups, each parseInt(group, 16) in 0..0xffff. parseInt reads "" as NaN
// (errInvalid) and a run of hex digits as its value, both read here; any other group (parseInt also
// skips spaces, a sign and a 0x prefix, and stops at the first non-digit) is errUnread.
func parseIPv6(s string) (addr, error) {
	working, _, _ := strings.Cut(s, "%")
	var tail uint32
	hasTail := false
	if last := strings.LastIndexByte(working, ':'); last != -1 && strings.Contains(working[last+1:], ".") {
		v, err := parseIPv4(working[last+1:])
		if err != nil {
			return addr{}, err
		}
		tail, hasTail = v, true
		working = working[:last] + ":0:0"
	}
	var groups []string
	if dc := strings.Index(working, "::"); dc == -1 {
		groups = strings.Split(working, ":")
	} else {
		var head, rest []string
		if h := working[:dc]; h != "" {
			head = strings.Split(h, ":")
		}
		if t := working[dc+2:]; t != "" {
			rest = strings.Split(t, ":")
		}
		fill := 8 - len(head) - len(rest)
		if fill < 0 {
			return addr{}, errInvalid
		}
		groups = append(groups, head...)
		for range fill {
			groups = append(groups, "0")
		}
		groups = append(groups, rest...)
	}
	if len(groups) != 8 {
		return addr{}, errInvalid
	}
	a := addr{v6: true}
	for i, g := range groups {
		if g == "" {
			return addr{}, errInvalid
		}
		n, ok := hex(g)
		if !ok {
			return addr{}, errUnread
		}
		if n > 0xffff {
			return addr{}, errInvalid
		}
		if i < 4 {
			a.hi = a.hi<<16 | n
		} else {
			a.lo = a.lo<<16 | n
		}
	}
	if hasTail {
		a.lo = a.lo&^uint64(^uint32(0)) | uint64(tail)
	}
	return a, nil
}

// decimal reads s as Number reads a string of ASCII digits ("" is 0); ok false for anything else.
// A value past 0xffffffff saturates there (every caller refuses it as too large).
func decimal(s string) (uint64, bool) {
	var n uint64
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		if n <= 0xffffffff {
			n = n*10 + uint64(c-'0')
		}
	}
	return n, true
}

// hex reads s as parseInt(s, 16) reads a non-empty string of hex digits; ok false for anything else.
// A value past 0xffffffff saturates there (the caller refuses it as too large).
func hex(s string) (uint64, bool) {
	var n uint64
	for i := 0; i < len(s); i++ {
		c := s[i]
		var d byte
		switch {
		case c >= '0' && c <= '9':
			d = c - '0'
		case c >= 'a' && c <= 'f':
			d = c - 'a' + 10
		case c >= 'A' && c <= 'F':
			d = c - 'A' + 10
		default:
			return 0, false
		}
		if n <= 0xffffffff {
			n = n*16 + uint64(d)
		}
	}
	return n, true
}
