package v1models

import (
	"bytes"
	"regexp"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	xhtml "golang.org/x/net/html"
)

// The owner view of a model description (Config.ServeDescriptionOwner): servedModelDescriptions
// (src/server/services/model-description-images.service.ts) for a viewer whose id is the model's
// owner's, as getModelsWithVersions calls it (no moderator, `reportListed: { userId, seesReportListed:
// false }`, so a report-listed image is hidden from its owner too: the statement's `visible`). There
// servedBody (src/server/utils/content-served-body.ts) keeps every linked image but those listed
// (`!visible`) and those withheldFromAuthor (held for csam review, or under a block that refuses its
// owner the media, ownerMediaAllowed), applies no rating cap, and serves
//
//	removeBodyMedia(text, { withheld: <the urls of the linked images not kept> })
//
// (src/server/utils/article-body-media.ts) with no `keep`, `keepSiteMedia` or `keepSiteLinks`
// (`keepUnlinked`), and no `dropOffSiteImages`. So:
//
//   - an `img` leaves only when its `src` names a withheld url (bodyMediaMatcher);
//   - an `edge-media` leaves when its `url` has no Cloudflare uuid (extractCloudflareUuid is null),
//     or names a withheld url;
//   - a link loses its `href` when the href names a withheld url;
//   - everything else is the text as stored.
//
// Where this service cannot read a value exactly as Node reads it, the owner view is not decided and
// the page is handed back (`v1-models-description-owner`), as it was before the port: a value that is
// not ASCII (JS toLowerCase is not Go's), a tag written with a character reference (htmlparser2's
// attribute decoding is not x/net/html's), a link losing its href beside an empty-valued attribute
// (sanitize-html writes that bare or drops it), an `edge-media` url other than a bare uuid, an absolute
// URL of the plain shape ownerEdgeURL reads, or one with no `:` (which no URL parser reads as
// absolute), and raw text nested deeper than maxRawTextDepth. A withheld url that is not ASCII leaves
// the whole description undecided.

// ownerDescription is the description text its owner is served, and whether it is decided here.
// linked are the rows the statement linked to the text's field (servedDescription's entity type).
func ownerDescription(text string, linked []descriptionImage) (string, bool) {
	var held []string
	for _, img := range linked {
		if img.visible && !img.withheldFromAuthor() {
			continue
		}
		// `withheld.filter(Boolean).map((uuid) => uuid.toLowerCase())`.
		if img.url == "" {
			continue
		}
		if !feed.IsASCII(img.url) {
			return "", false
		}
		held = append(held, strings.ToLower(img.url))
	}
	m := newWithheldMatcher(held)
	decided := true
	names := func(v string, raw []byte) bool {
		n, ok := m.names(v, raw)
		if !ok {
			decided = false
		}
		return n
	}
	mediumKept := func(tag, src string, raw []byte) bool {
		if tag == "edge-media" {
			// siteMediumShown('edge-media', url) with no keep set: `!!extractCloudflareUuid(url)`,
			// before namesWithheld.
			has, ok := edgeMediaHasUUID(src, raw)
			if !ok {
				decided = false
				return false
			}
			if !has {
				return false
			}
		}
		return !names(src, raw)
	}
	stripHref := func(href string, raw []byte) bool {
		strip := names(href, raw)
		if strip && hasEmptyAttr(raw, "href") {
			// sanitize-html writes the link again without its href, and an empty attribute it writes
			// bare (` data-id`) or drops (a nonBooleanAttributes one, `title=""`), which tagWithout
			// does not: not decided here.
			decided = false
		}
		return strip
	}
	var filter func(text string, depth int) string
	filter = func(text string, depth int) string {
		if depth > maxRawTextDepth {
			decided = false
			return ""
		}
		return filterMarkup(text, mediumKept, stripHref, func(raw string) string { return filter(raw, depth+1) })
	}
	if !nodeFilters.MatchString(text) {
		return text, true
	}
	out := filter(text, 0)
	if !decided {
		return "", false
	}
	return out, true
}

// hasEmptyAttr reports whether the start tag raw carries an attribute other than except whose value is
// empty (`data-id`, `title=""`).
func hasEmptyAttr(raw []byte, except string) bool {
	z := xhtml.NewTokenizer(bytes.NewReader(raw))
	z.Next()
	for _, a := range z.Token().Attr {
		if a.Key != except && a.Val == "" {
			return true
		}
	}
	return false
}

// withheldFromAuthor is withheldFromAuthor (content-served-body.ts): held for csam review
// (isCsamHeldBodyImage: needsReview 'csam'), or refused its owner by ownerMediaAllowed
// (src/server/common/image-block-marker.ts, reviewedBlocks off): a block reason other than an
// owner-exempt one (OWNER_MEDIA_EXEMPT_BLOCKS: AiNotVerified, exact), or no reason and ingestion
// Blocked.
func (img descriptionImage) withheldFromAuthor() bool {
	if img.needsReview != nil && *img.needsReview == "csam" {
		return true
	}
	if img.blockedFor != nil {
		return *img.blockedFor != "AiNotVerified"
	}
	return img.ingestion == "Blocked"
}

// withheldMatcher is bodyMediaMatcher (article-body-media.ts) over the withheld urls, lower-cased:
// keys are those that are a bare uuid (isUUID), others the rest, matched as substrings.
type withheldMatcher struct {
	any    bool
	keys   map[string]bool
	others []string
}

func newWithheldMatcher(held []string) *withheldMatcher {
	m := &withheldMatcher{any: len(held) > 0, keys: map[string]bool{}}
	for _, u := range held {
		if isUUID(u) {
			m.keys[u] = true
		} else {
			m.others = append(m.others, u)
		}
	}
	return m
}

// names is the matcher's verdict on one attribute value (raw: the tag as written), and whether it is
// decided here: `!value || !uuids.length` is false; otherwise the lower-cased value contains an
// `others` url, or a key uuidsIn reads in it, or one keysIn reads in the value as given.
func (m *withheldMatcher) names(value string, raw []byte) (bool, bool) {
	if value == "" || !m.any {
		return false, true
	}
	if !feed.IsASCII(value) || bytes.IndexByte(raw, '&') >= 0 {
		return false, false
	}
	lower := strings.ToLower(value)
	for _, o := range m.others {
		if strings.Contains(lower, o) {
			return true, true
		}
	}
	if len(m.keys) == 0 {
		return false, true
	}
	for _, k := range uuidsIn(lower) {
		if m.keys[k] {
			return true, true
		}
	}
	for _, k := range keysIn(value) {
		if m.keys[k] {
			return true, true
		}
	}
	return false, true
}

// uuidRE is isUUID (src/utils/string-helpers.ts).
var uuidRE = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func isUUID(s string) bool { return uuidRE.MatchString(s) }

func isHex(c byte) bool { return (c >= '0' && c <= '9') || (c|32 >= 'a' && c|32 <= 'f') }

// uuidsIn is uuidsIn (src/server/services/image-url-ownership.ts): every uuid-shaped key (hex
// 8-4-4-4-12, any case), lower-cased, in order, overlapping ones too, each anchored on its first dash.
// s is a string of code units below 0x100, one byte each (ASCII, or a decodedForms form of ASCII).
func uuidsIn(s string) []string {
	var out []string
	hexRun := func(from, n int) bool {
		for i := from; i < from+n; i++ {
			if !isHex(s[i]) {
				return false
			}
		}
		return true
	}
	for p := indexFrom(s, '-', 8); p != -1 && p+28 <= len(s); p = indexFrom(s, '-', p+1) {
		if hexRun(p-8, 8) && hexRun(p+1, 4) && s[p+5] == '-' && hexRun(p+6, 4) && s[p+10] == '-' &&
			hexRun(p+11, 4) && s[p+15] == '-' && hexRun(p+16, 12) {
			out = append(out, strings.ToLower(s[p-8:p+28]))
		}
	}
	return out
}

// indexFrom is JS indexOf(c, from).
func indexFrom(s string, c byte, from int) int {
	if from >= len(s) {
		return -1
	}
	i := strings.IndexByte(s[from:], c)
	if i < 0 {
		return -1
	}
	return from + i
}

// keyLength is KEY_LENGTH: no shorter string holds a key.
const keyLength = 36

// keysIn is keysIn (image-url-ownership.ts) for an ASCII value: none when it is shorter than a key or
// an unfinished upload's url, else uuidsIn over each of its decodedForms.
func keysIn(value string) []string {
	if len(value) < keyLength || isUnfinishedUploadURL(value) {
		return nil
	}
	var out []string
	for _, f := range decodedForms(value) {
		out = append(out, uuidsIn(f)...)
	}
	return out
}

// compactedRE is `compacted`'s /[\t\r\n]/g; escapeRE is ESCAPE (/%([0-9a-f]{2})/gi).
var (
	compactedDrop = strings.NewReplacer("\t", "", "\r", "", "\n", "")
	escapeRE      = regexp.MustCompile(`%[0-9a-fA-F]{2}`)
	// urlSchemeRE is SCHEME: the scheme after the leading control characters and spaces a url parser
	// drops.
	urlSchemeRE = regexp.MustCompile(`(?i)^[\x00-\x20]*([a-z][a-z0-9+.-]*):`)
)

// maxDecodePasses is MAX_DECODE_PASSES.
const maxDecodePasses = 8

// decodedForms is decodedForms (image-url-ownership.ts) with no budget: the value compacted, then each
// form its %XX escapes decode to, one pass at a time, each escape on its own (String.fromCharCode: one
// code unit, here one byte), compacted again; at most maxDecodePasses passes, stopping at a form with
// no `%` or one a pass leaves unchanged.
func decodedForms(value string) []string {
	forms := []string{compactedDrop.Replace(value)}
	for range maxDecodePasses {
		cur := forms[len(forms)-1]
		if !strings.Contains(cur, "%") {
			break
		}
		next := compactedDrop.Replace(escapeRE.ReplaceAllStringFunc(cur, func(e string) string {
			b, _ := strconv.ParseUint(e[1:], 16, 8)
			return string([]byte{byte(b)})
		}))
		if next == cur {
			break
		}
		forms = append(forms, next)
	}
	return forms
}

// isUnfinishedUploadURL is isUnfinishedUploadUrl: a scheme other than http(s).
func isUnfinishedUploadURL(value string) bool {
	m := urlSchemeRE.FindStringSubmatch(compactedDrop.Replace(value))
	if m == nil {
		return false
	}
	scheme := strings.ToLower(m[1])
	return scheme != "http" && scheme != "https"
}

// ownerEdgeURL is the absolute edge-media url ownerDescription reads: http or https, a lower-case
// ASCII host of dot-separated labels, no port, user info, query or fragment, and a path of plain
// segments, which every URL parser reads as written (no escape, backslash, whitespace or dot segment
// to resolve).
var ownerEdgeURL = regexp.MustCompile(`^https?://([a-z0-9-]+(?:\.[a-z0-9-]+)*)((?:/[A-Za-z0-9_=,~+-]*(?:\.[A-Za-z0-9_=,~+-]+)*)*)$`)

// edgeMediaHasUUID is `!!extractCloudflareUuid(url)` (src/utils/article-helpers.ts), and whether it is
// decided here. extractCloudflareUuid is null for "" and for a value isValidCivitaiImageUrl refuses;
// a bare uuid is itself; an absolute URL on an allowed host is the first path segment that is a uuid
// (the second, else any), null when none is. Decided: an empty value, a bare uuid, a value with no `:`
// (new URL throws: null), and an ownerEdgeURL; anything else is not.
func edgeMediaHasUUID(url string, raw []byte) (bool, bool) {
	if bytes.IndexByte(raw, '&') >= 0 {
		return false, false
	}
	switch {
	case url == "":
		return false, true
	case isUUID(url):
		return true, true
	case !strings.Contains(url, ":"):
		return false, true
	}
	m := ownerEdgeURL.FindStringSubmatch(url)
	if m == nil {
		return false, false
	}
	host := m[1]
	if strings.Contains(host, "xn--") {
		// IDNA: a URL parser may refuse or map the label.
		return false, false
	}
	if !validImageURLHost(host) {
		return false, true
	}
	for _, seg := range strings.Split(m[2], "/") {
		if isUUID(seg) {
			return true, true
		}
	}
	return false, true
}

// validImageURLHost is isValidCivitaiImageUrl's host test: an allowedHosts host (validImageURLHosts)
// or a subdomain of one.
func validImageURLHost(host string) bool {
	for _, h := range validImageURLHosts {
		if host == h || strings.HasSuffix(host, "."+h) {
			return true
		}
	}
	return false
}
