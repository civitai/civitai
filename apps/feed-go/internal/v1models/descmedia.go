package v1models

import (
	"bytes"
	"context"
	"html"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	xhtml "golang.org/x/net/html"
)

// Port of servedModelDescriptions (src/server/services/model-description-images.service.ts) for a
// reader. It fails closed where the runtimes resolve an image source differently: Node keeps a site
// image in any spelling its URL parser resolves, this port only a bare uuid or a plain image-CDN URL
// (descriptionImageURL). For sanitized stored HTML the two are meant to agree byte for byte; the
// golden fixture list-description-images pins it for `img` and `a` markup.

// DescriptionMediaRawFlag is FLIPT_FEATURE_FLAGS.MODEL_DESCRIPTION_MEDIA_RAW: on, a description is
// served as stored. Unread, unknown or stale it reads off, and the filter applies.
const DescriptionMediaRawFlag = "model-description-media-raw"

// A signed-in owner's page goes back to Node for the owner view, unless Config.ServeDescriptionOwner
// answers it (ownerDescription) and the owner view is decided here; a moderator never reaches this
// filter (ListViewer).
var errDescriptionOwner = fallback.New("v1-models-description-owner")

var (
	percentEscape = regexp.MustCompile(`%[0-9a-fA-F]{2}`)
	// urlDropped removes what a url parser drops (decodedForms' compacted).
	urlDropped  = strings.NewReplacer("\t", "", "\r", "", "\n", "")
	uuidPattern = regexp.MustCompile(`(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)
	mediaTag    = regexp.MustCompile(`(?i)<img|<edge-media`)
	// nodeFilters is removeBodyMedia's shortcut: a text it does not match Node serves as stored,
	// its text unescaped.
	nodeFilters = regexp.MustCompile(`(?i)<(img|edge-media|a)`)
	// escapedDash is a dash as a JSON or HTML escape writes it (image-url-ownership.ts ESCAPED_DASH).
	escapedDash = regexp.MustCompile(`(?i)\\u002d|&#0*45;?|&#x0*2d;?`)
	// descriptionImageURL is the one image source this port keeps: the CDN's `/<account>/<uuid>/...`,
	// with no escape, backslash, dot segment or query that another reader could resolve elsewhere.
	descriptionImageURL = regexp.MustCompile(`^https://([a-z0-9.-]+)/[A-Za-z0-9_-]+/([0-9a-fA-F-]{36})(/[A-Za-z0-9_=,.-]*)*$`)
)

// civitaiImageHosts is CIVITAI_IMAGE_HOSTS (src/server/schema/blocks/civitai-image-url.ts) and
// validImageURLHosts isValidCivitaiImageUrl's allowedHosts (src/utils/article-helpers.ts): with the
// configured image host, the hosts isSiteImageHost (src/server/utils/article-body-media.ts) reads as
// site media. TestSiteHostsAreNodes holds both lists to Node's.
var (
	civitaiImageHosts  = []string{"civitai.com", "civitai.red", "civitai.green"}
	validImageURLHosts = []string{"image.civitai.com", "civitai.com", "wasabisys.com", "civitai-prod.s3.amazonaws.com"}
)

// rawTextElements are the elements x/net/html reads as raw text but Node's parser (htmlparser2) reads
// as markup, and a save keeps (an iframe keeps its children): their text goes through the filter.
var rawTextElements = map[string]bool{
	"iframe": true, "noembed": true, "noframes": true, "noscript": true, "plaintext": true,
	"textarea": true, "xmp": true,
}

// verbatimTextElements are the elements whose text Node writes as parsed, unescaped (sanitize-html
// passes script and style text through); every other text is written escaped (escapeText).
var verbatimTextElements = map[string]bool{"script": true, "style": true}

// maxRawTextDepth bounds the re-filtering of nested raw-text elements; the text below it is dropped.
// Each level re-tokenizes its element's text, so without a bound nesting costs quadratic time.
const maxRawTextDepth = 8

// sfwLevels is sfwBrowsingLevelsFlag (PG | PG-13): the cap of the .com face's description.
const sfwLevels = 1 | 2

// withinCap is isRatingWithinCap (src/shared/utils/rating-cap.ts): rated, every bit inside cap.
func withinCap(level, cap int) bool { return level != 0 && level&cap == level }

// mayHoldDescriptionMedia ports the precheck of the same name in model-description-images.service.ts
// and must stay at least as wide: every text Node filters passes, and the filter serves any other
// text as Node does.
func mayHoldDescriptionMedia(text string) bool {
	if text == "" {
		return false
	}
	if mediaTag.MatchString(text) {
		return true
	}
	return len(uuidsInForms(escapedDash.ReplaceAllString(text, "-"))) > 0
}

// uuidsInForms is every uuid, lower-cased, in s, its entity decoding, and each form decodedForms
// (src/server/services/image-url-ownership.ts) reads: tab, CR and LF removed, each %XX decoded on its
// own, up to 8 passes.
func uuidsInForms(s string) []string {
	cur := urlDropped.Replace(s)
	forms := []string{s, html.UnescapeString(s), cur}
	for range 8 {
		if !strings.Contains(cur, "%") {
			break
		}
		next := urlDropped.Replace(percentEscape.ReplaceAllStringFunc(cur, func(m string) string {
			b, _ := strconv.ParseUint(m[1:], 16, 8)
			return string(rune(b))
		}))
		if next == cur {
			break
		}
		forms = append(forms, next)
		cur = next
	}
	var out []string
	for _, f := range forms {
		for _, m := range uuidPattern.FindAllString(f, -1) {
			out = append(out, strings.ToLower(m))
		}
	}
	return out
}

type descriptionImage struct {
	modelID, imageID, userID, nsfwLevel int
	entityType, url, ingestion          string
	needsReview, blockedFor             *string
	tosViolation, visible, modelMinor   bool
	modelRestricted, minor              any
}

// descriptionImagesSQL is servedModelDescriptions' statement for a viewer who does not see
// report-listed images (reportListedImageSql with seesReportListed false).
const descriptionImagesSQL = `SELECT ic."entityId", ic."entityType", i.id, i.url, i."userId", i.ingestion::text AS ingestion,
  i."nsfwLevel", i."needsReview", i."blockedFor", i."tosViolation", i."modelRestricted", i.minor,
  NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id) AS visible,
  COALESCE(m.minor, FALSE) AS "modelMinor"
FROM "ImageConnection" ic
JOIN "Image" i ON i.id = ic."imageId"
LEFT JOIN "Model" m ON m.id = ic."entityId"
WHERE ic."entityType" IN ('Model', 'ModelSfw') AND ic."entityId" = ANY($1::int[])`

// servable ports isServableBodyImage (src/server/utils/article-body-media.ts); keep the two in step.
func (img descriptionImage) servable() bool {
	const blocked, mature = 32, 4 | 8 | 16
	if img.ingestion != "Scanned" || img.nsfwLevel == 0 || img.nsfwLevel == blocked {
		return false
	}
	if (img.needsReview != nil && *img.needsReview != "") || img.blockedFor != nil || img.tosViolation {
		return false
	}
	if img.nsfwLevel&mature != 0 && img.modelRestricted != false {
		return false
	}
	// A minor model's flag counts as its images' own, as Node's servedModelDescriptions applies it.
	minor := img.minor
	if img.modelMinor {
		minor = true
	}
	return !hydrate.IsMinorMatureImage(minor, img.nsfwLevel)
}

// servedDescription is where an item's served description lives, the connection type that links
// its images and the rating cap its images are served under (browsingLevel; the .com face's, within
// .com's too).
func servedDescription(r *rawItem, browsingLevel int) (*string, string, int) {
	if r.face == modelface.Com {
		return r.row.SfwDescription, "ModelSfw", browsingLevel & sfwLevels
	}
	return r.row.Description, "Model", browsingLevel
}

// filterDescriptions applies the reader filter to each item's served description, in place, unless
// the raw flag is on; with Config.ServeDescriptionOwner the viewer's own items get the owner view
// (ownerDescription) instead of the page's hand-back. One statement for the page, only when a
// description may hold media.
func (d *Deps) filterDescriptions(ctx context.Context, items []*rawItem, viewerID, browsingLevel int) error {
	if d.DescriptionMediaRaw != nil && d.DescriptionMediaRaw() {
		return nil
	}
	var ids []int
	for _, r := range items {
		if text, _, _ := servedDescription(r, browsingLevel); text != nil && mayHoldDescriptionMedia(*text) {
			if isOwnItem(r, viewerID) && !d.Config.ServeDescriptionOwner {
				return errDescriptionOwner
			}
			ids = append(ids, r.row.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	maps, err := queryRows(ctx, d.DB, descriptionImagesSQL, ids)
	if err != nil {
		return err
	}
	byModel := map[int][]descriptionImage{}
	for _, m := range maps {
		img := descriptionImage{
			entityType: deref(strPtr(m["entityType"])), url: deref(strPtr(m["url"])),
			ingestion: deref(strPtr(m["ingestion"])), needsReview: strPtr(m["needsReview"]),
			blockedFor: strPtr(m["blockedFor"]), modelRestricted: m["modelRestricted"], minor: m["minor"],
		}
		img.modelID, _ = intOf(m["entityId"])
		img.imageID, _ = intOf(m["id"])
		img.userID, _ = intOf(m["userId"])
		img.nsfwLevel, _ = intOf(m["nsfwLevel"])
		img.tosViolation, _ = m["tosViolation"].(bool)
		img.visible, _ = m["visible"].(bool)
		img.modelMinor, _ = m["modelMinor"].(bool)
		byModel[img.modelID] = append(byModel[img.modelID], img)
	}
	for _, r := range items {
		text, entityType, cap := servedDescription(r, browsingLevel)
		if text == nil || !mayHoldDescriptionMedia(*text) {
			continue
		}
		var linked []descriptionImage
		for _, img := range byModel[r.row.ID] {
			if img.entityType == entityType {
				linked = append(linked, img)
			}
		}
		if isOwnItem(r, viewerID) {
			owned, decided := ownerDescription(*text, linked)
			if !decided {
				return errDescriptionOwner
			}
			*text = owned
			continue
		}
		*text = readerDescription(*text, linked, r.row.UserID, cap, d.imageHost())
	}
	return nil
}

// isOwnItem is servedModelDescriptions' `isOwner`: `viewer.userId !== undefined && viewer.userId ===
// item.ownerId` (a signed-out page has no viewer: viewerID 0).
func isOwnItem(r *rawItem, viewerID int) bool { return viewerID != 0 && r.row.UserID == viewerID }

// imageHost is the configured image location's host, lower-cased ("" when unset or unparsed).
func (d *Deps) imageHost() string {
	u, err := url.Parse(d.Config.ImageLocation)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// readerDescription is servedBody for a reader (readerArticleBody with dropOffSiteImages and the
// rating cap browsingLevel).
func readerDescription(text string, linked []descriptionImage, ownerID, browsingLevel int, imageHost string) string {
	kept, withheld := map[string]bool{}, map[string]bool{}
	// withheldURLs are the withheld rows' urls that are not a bare uuid, lower-cased: as Node's
	// bodyMediaMatcher `others`, a source or link that contains one names it.
	var withheldURLs []string
	for _, img := range linked {
		set := withheld
		if img.visible && img.servable() && img.userID == ownerID && withinCap(img.nsfwLevel, browsingLevel) {
			set = kept
		} else if img.url != "" && uuidPattern.FindString(img.url) != img.url {
			withheldURLs = append(withheldURLs, strings.ToLower(img.url))
		}
		for _, u := range uuidsInForms(img.url) {
			set[u] = true
		}
	}
	namesWithheldURL := func(v string) bool {
		lower := strings.ToLower(v)
		for _, u := range withheldURLs {
			if strings.Contains(lower, u) {
				return true
			}
		}
		return false
	}
	// A uuid one linked row keeps and another withholds is withheld.
	allKept := func(uuids []string) bool {
		for _, u := range uuids {
			if !kept[u] || withheld[u] {
				return false
			}
		}
		return true
	}
	mediumKept := func(_, src string, _ []byte) bool {
		uuids := uuidsInForms(src)
		if len(uuids) == 0 || !allKept(uuids) || namesWithheldURL(src) {
			return false
		}
		return uuidPattern.FindString(src) == src || isDescriptionImageURL(src, imageHost)
	}
	stripHref := func(href string, _ []byte) bool {
		if namesWithheldURL(href) {
			return true
		}
		uuids := uuidsInForms(href)
		for _, u := range uuids {
			if withheld[u] {
				return true
			}
		}
		return isSiteURL(href, imageHost) && !allKept(uuids)
	}
	var filter func(text string, depth int) string
	filter = func(text string, depth int) string {
		if depth > maxRawTextDepth {
			return ""
		}
		return filterMarkup(text, mediumKept, stripHref, func(raw string) string { return filter(raw, depth+1) })
	}
	if !nodeFilters.MatchString(text) {
		return text
	}
	return filter(text, 0)
}

// filterMarkup drops each img and edge-media mediumKept refuses (given the tag name, its `src` or
// `url`, and the tag as written), and each href stripHref names. The text of a rawTextElements element
// goes through rawText.
func filterMarkup(text string, mediumKept func(tag, src string, raw []byte) bool, stripHref func(href string, raw []byte) bool,
	rawText func(string) string) string {
	var out bytes.Buffer
	z := xhtml.NewTokenizer(strings.NewReader(text))
	skipDepth := 0 // inside an edge-media being removed
	inRawText := false
	verbatim := false
	for {
		tt := z.Next()
		if tt == xhtml.ErrorToken {
			break
		}
		raw := z.Raw()
		wasVerbatim := verbatim
		verbatim = false
		if inRawText {
			inRawText = false
			if tt == xhtml.TextToken {
				if skipDepth == 0 {
					out.WriteString(rawText(string(raw)))
				}
				continue
			}
		}
		if skipDepth > 0 {
			name, _ := z.TagName()
			switch {
			case tt == xhtml.StartTagToken && string(name) == "edge-media":
				skipDepth++
			case tt == xhtml.EndTagToken && string(name) == "edge-media":
				skipDepth--
			}
			continue
		}
		if tt == xhtml.TextToken && !wasVerbatim {
			// Escaped as Node writes text, so text either side of a removed tag cannot join into markup.
			out.WriteString(escapeText(string(raw)))
			continue
		}
		if tt != xhtml.StartTagToken && tt != xhtml.SelfClosingTagToken {
			out.Write(raw)
			continue
		}
		raw = append([]byte(nil), raw...)
		tok := z.Token()
		// A self-closed one ("<iframe/>") also makes the tokenizer read what follows as raw text.
		inRawText = rawTextElements[tok.Data]
		verbatim = verbatimTextElements[tok.Data]
		if inRawText && tt == xhtml.SelfClosingTagToken {
			// Node's parser opens the element and writes it as a start tag.
			tok.Type = xhtml.StartTagToken
			raw = []byte(tok.String())
		}
		switch tok.Data {
		case "img":
			if !mediumKept("img", attr(tok, "src"), raw) {
				continue
			}
		case "edge-media":
			if !mediumKept("edge-media", attr(tok, "url"), raw) {
				if tt == xhtml.StartTagToken {
					skipDepth = 1
				}
				continue
			}
		case "a":
			if href, ok := attrOK(tok, "href"); ok && stripHref(href, raw) {
				out.WriteString(tagWithout(tok, "href"))
				continue
			}
		}
		out.Write(raw)
	}
	return out.String()
}

func attrOK(tok xhtml.Token, key string) (string, bool) {
	for _, a := range tok.Attr {
		if a.Namespace == "" && a.Key == key {
			return a.Val, true
		}
	}
	return "", false
}

func attr(tok xhtml.Token, key string) string {
	v, _ := attrOK(tok, key)
	return v
}

// tagWithout is the start tag as sanitize-html writes it (each attribute ` key="value"`, the value's
// &, <, > and " escaped), less the attribute key.
func tagWithout(tok xhtml.Token, key string) string {
	var b strings.Builder
	b.WriteString("<" + tok.Data)
	for _, a := range tok.Attr {
		if a.Key == key {
			continue
		}
		b.WriteString(" " + a.Key + `="` + escapeAttr(a.Val) + `"`)
	}
	b.WriteString(">")
	return b.String()
}

var attrEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")

func escapeAttr(s string) string { return attrEscaper.Replace(s) }

var textEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

// escapeText is text as sanitize-html writes it: its character references decoded, then &, < and >
// escaped.
func escapeText(s string) string { return textEscaper.Replace(html.UnescapeString(s)) }

// isDescriptionImageURL reports whether src is a plain image-CDN URL (descriptionImageURL) on an
// image host: image.<a Civitai image host>, or imageHost (NEXT_PUBLIC_IMAGE_LOCATION's).
func isDescriptionImageURL(src, imageHost string) bool {
	m := descriptionImageURL.FindStringSubmatch(src)
	if m == nil || strings.Contains(src, "/.") {
		return false
	}
	if imageHost != "" && m[1] == imageHost {
		return true
	}
	for _, h := range civitaiImageHosts {
		if m[1] == "image."+h {
			return true
		}
	}
	return false
}

// isSiteURL reports whether a link may resolve to a site image (siteImageUrl): relative, unparsed, on
// a Civitai image host or a validImageURLHosts host or a subdomain of either, or on imageHost.
func isSiteURL(href, imageHost string) bool {
	u, err := url.Parse(strings.TrimSpace(href))
	if err != nil || u.Host == "" {
		return true
	}
	host := strings.TrimRight(strings.ToLower(u.Hostname()), ".")
	// Node's URL parser maps these to another (ASCII) host, which may be a site host.
	if !isASCII(host) || strings.HasPrefix(host, "xn--") || strings.Contains(host, ".xn--") {
		return true
	}
	if imageHost != "" && host == imageHost {
		return true
	}
	for _, list := range [][]string{civitaiImageHosts, validImageURLHosts} {
		for _, h := range list {
			if host == h || strings.HasSuffix(host, "."+h) {
				return true
			}
		}
	}
	return false
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}
