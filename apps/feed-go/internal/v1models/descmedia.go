package v1models

import (
	"bytes"
	"context"
	"html"
	"net/url"
	"regexp"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	xhtml "golang.org/x/net/html"
)

// The description filter is servedModelDescriptions
// (src/server/services/model-description-images.service.ts) for a reader: the only viewer this route
// serves it to, since a signed-in owner of a listed model with description media is handed back
// (errDescriptionOwner) and a moderator never reaches it (ListViewer). It fails closed where the two
// runtimes could read a source differently: Node keeps a site image in any spelling its URL parser
// resolves, this port only a plain image-CDN URL (descriptionImageURL), so an unusual spelling is
// removed here and kept there. For the sanitized HTML a description is stored as, the two agree byte
// for byte (the golden harness pins it): Node re-serializes the body, this port copies every byte but
// the media it removes and the `href` it drops.

// DescriptionMediaRawFlag is FLIPT_FEATURE_FLAGS.MODEL_DESCRIPTION_MEDIA_RAW: on, a description is
// served as stored. Unread, unknown or stale it reads off, and the filter applies.
const DescriptionMediaRawFlag = "model-description-media-raw"

var errDescriptionOwner = fallback.New("v1-models-description-owner")

var (
	uuidPattern = regexp.MustCompile(`(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)
	mediaTag    = regexp.MustCompile(`(?i)<img|<edge-media`)
	// escapedDash is a dash as a JSON or HTML escape writes it (image-url-ownership.ts ESCAPED_DASH).
	escapedDash = regexp.MustCompile(`(?i)\\u002d|&#0*45;?|&#x0*2d;?`)
	// descriptionImageURL is the one image source this port keeps: the CDN's `/<account>/<uuid>/...`,
	// with no escape, backslash, dot segment or query that another reader could resolve elsewhere.
	descriptionImageURL = regexp.MustCompile(`^https://([a-z0-9.-]+)/[A-Za-z0-9_-]+/([0-9a-fA-F-]{36})(/[A-Za-z0-9_=,.-]*)*$`)
)

// civitaiImageHosts is CIVITAI_IMAGE_HOSTS (src/server/schema/blocks/civitai-image-url.ts).
var civitaiImageHosts = []string{"civitai.com", "civitai.red", "civitai.green"}

// mayHoldDescriptionMedia is mayHoldDescriptionMedia's precheck, read wider: every text Node filters
// passes, and a text with nothing to remove comes out unchanged.
func mayHoldDescriptionMedia(text string) bool {
	if text == "" {
		return false
	}
	if mediaTag.MatchString(text) {
		return true
	}
	return len(uuidsInForms(escapedDash.ReplaceAllString(text, "-"))) > 0
}

// uuidsInForms is every uuid, lower-cased, in s and in each percent- and entity-decoding of it.
func uuidsInForms(s string) []string {
	forms := []string{s, html.UnescapeString(s)}
	cur := s
	for range 8 {
		next, err := url.PathUnescape(cur)
		if err != nil || next == cur {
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

// descriptionImage is one row of descriptionImagesSQL.
type descriptionImage struct {
	modelID, imageID, userID, nsfwLevel int
	entityType, url, ingestion          string
	needsReview, blockedFor             *string
	tosViolation, visible               bool
	modelRestricted, minor              any
}

// descriptionImagesSQL is servedModelDescriptions' statement for a viewer who does not see
// report-listed images (reportListedImageSql with seesReportListed false).
const descriptionImagesSQL = `SELECT ic."entityId", ic."entityType", i.id, i.url, i."userId", i.ingestion::text AS ingestion,
  i."nsfwLevel", i."needsReview", i."blockedFor", i."tosViolation", i."modelRestricted", i.minor,
  NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id) AS visible
FROM "ImageConnection" ic
JOIN "Image" i ON i.id = ic."imageId"
WHERE ic."entityType" IN ('Model', 'ModelSfw') AND ic."entityId" = ANY($1::int[])`

// servable is isServableBodyImage: scanned, rated, not held, blocked or a violation, not a mature
// image of a restricted base model, not a minor-flagged image the minor content rule restricts.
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
	return !hydrate.IsMinorMatureImage(img.minor, img.nsfwLevel)
}

// servedDescription is where an item's served description lives and the connection type that links
// its images: none under the neutral face, which serves no description.
func servedDescription(r *rawItem) (*string, string) {
	switch r.face {
	case modelface.Com:
		return r.row.SfwDescription, "ModelSfw"
	case modelface.Neutral:
		return nil, ""
	}
	return r.row.Description, "Model"
}

// filterDescriptions applies the reader filter to each item's served description, in place, unless
// the raw flag is on. One statement for the page, only when a description may hold media.
func (d *Deps) filterDescriptions(ctx context.Context, items []*rawItem, viewerID int) error {
	if d.DescriptionMediaRaw != nil && d.DescriptionMediaRaw() {
		return nil
	}
	var ids []int
	for _, r := range items {
		if text, _ := servedDescription(r); text != nil && mayHoldDescriptionMedia(*text) {
			if viewerID != 0 && r.row.UserID == viewerID {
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
		byModel[img.modelID] = append(byModel[img.modelID], img)
	}
	for _, r := range items {
		text, entityType := servedDescription(r)
		if text == nil || !mayHoldDescriptionMedia(*text) {
			continue
		}
		var linked []descriptionImage
		for _, img := range byModel[r.row.ID] {
			if img.entityType == entityType {
				linked = append(linked, img)
			}
		}
		*text = readerDescription(*text, linked, r.row.UserID, d.imageHost())
	}
	return nil
}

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

// readerDescription is servedBody for a reader (readerArticleBody with dropOffSiteImages): images
// linked here that are visible, servable and owned by ownerID are kept; every other `img` and
// `edge-media` leaves, and a link naming a linked image not kept, or a site image not kept, loses its
// href.
func readerDescription(text string, linked []descriptionImage, ownerID int, imageHost string) string {
	kept, withheld := map[string]bool{}, map[string]bool{}
	for _, img := range linked {
		set := withheld
		if img.visible && img.servable() && img.userID == ownerID {
			set = kept
		}
		for _, u := range uuidsInForms(img.url) {
			set[u] = true
		}
	}
	allKept := func(uuids []string) bool {
		for _, u := range uuids {
			if !kept[u] {
				return false
			}
		}
		return true
	}
	mediumKept := func(src string) bool {
		uuids := uuidsInForms(src)
		if len(uuids) == 0 || !allKept(uuids) {
			return false
		}
		return uuidPattern.FindString(src) == src || isDescriptionImageURL(src, imageHost)
	}
	stripHref := func(href string) bool {
		uuids := uuidsInForms(href)
		for _, u := range uuids {
			if withheld[u] {
				return true
			}
		}
		return isSiteURL(href) && !allKept(uuids)
	}

	var out bytes.Buffer
	z := xhtml.NewTokenizer(strings.NewReader(text))
	skipDepth := 0 // inside an edge-media being removed
	for {
		tt := z.Next()
		if tt == xhtml.ErrorToken {
			break
		}
		raw := z.Raw()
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
		if tt != xhtml.StartTagToken && tt != xhtml.SelfClosingTagToken {
			out.Write(raw)
			continue
		}
		raw = append([]byte(nil), raw...)
		tok := z.Token()
		switch tok.Data {
		case "img":
			if !mediumKept(attr(tok, "src")) {
				continue
			}
		case "edge-media":
			if !mediumKept(attr(tok, "url")) {
				if tt == xhtml.StartTagToken {
					skipDepth = 1
				}
				continue
			}
		case "a":
			if href, ok := attrOK(tok, "href"); ok && stripHref(href) {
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

// isSiteURL reports whether a link may resolve to a site image: relative, unparsed, or on a Civitai
// host or a subdomain of one (isCivitaiImageHost).
func isSiteURL(href string) bool {
	u, err := url.Parse(strings.TrimSpace(href))
	if err != nil || u.Host == "" {
		return true
	}
	host := strings.TrimRight(strings.ToLower(u.Hostname()), ".")
	for _, h := range civitaiImageHosts {
		if host == h || strings.HasSuffix(host, "."+h) {
			return true
		}
	}
	return false
}
