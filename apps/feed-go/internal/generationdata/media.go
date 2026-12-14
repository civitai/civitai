package generationdata

import (
	"context"
	"math"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// ManagesPostCollectionSQL is managesPostCollection's statement (src/server/utils/
// image-media-visibility.ts), the text of its Prisma.sql template with `$n` placeholders, byte for byte
// (the generation-data golden holds it to Node's): whether the user holds MANAGE on the collection the
// image's post was submitted to, the post being the image owner's. Its arguments are the post id, the
// image's owner and the viewer.
const ManagesPostCollectionSQL = `
    SELECT EXISTS (
      SELECT 1 FROM "Post" p
      JOIN "CollectionContributor" cc ON cc."collectionId" = p."collectionId"
      WHERE p.id = $1
        AND p."userId" = $2
        AND cc."userId" = $3
        AND cc."permissions" && ARRAY['MANAGE']::"CollectionContributorPermission"[]
    ) AS managed
  `

// collectionManager is the second half of viewerCanSeeImageMedia (src/server/utils/
// image-media-visibility.ts:176-185), asked once canViewImageMedia has refused the media for the domain
// cap: `!!ctx.user && isSessionOrFullUserKey(ctx) && !!image.postId && await managesPostCollection(...)`.
// A KeyUser (a scoped or System key, an OAuth client's token) is no session or full-scope personal key,
// and an image with no post has no collection: neither reads anything. Otherwise the statement runs once
// on the replica (Node's dbRead); a failed read is the ReasonMediaCappedLookup hand-back.
//
// The edge-cache side effect Node runs when the media is shown (keepCrawlerAnswerOutOfEdgeCache) acts
// only on a signed-out verified crawler, which this route never answers (`verified-bot`,
// `generation-data-signed-out`); a session's answer carries the private Cache-Control either way.
func collectionManager(ctx context.Context, q Querier, row *commentv3.ImageVisibleRow, req Request) (bool, error) {
	if req.KeyUser || row.PostID == nil || *row.PostID == 0 {
		return false, nil
	}
	rows, err := q.Query(ctx, ManagesPostCollectionSQL, *row.PostID, row.UserID, req.ViewerID)
	if err != nil {
		return false, fallback.Wrap(ReasonMediaCappedLookup, err)
	}
	defer rows.Close()
	// rows[0]?.managed ?? false
	managed, first := false, true
	for rows.Next() {
		var m *bool
		if err := rows.Scan(&m); err != nil {
			return false, fallback.Wrap(ReasonMediaCappedLookup, err)
		}
		if first && m != nil {
			managed = *m
		}
		first = false
	}
	if err := rows.Err(); err != nil {
		return false, fallback.Wrap(ReasonMediaCappedLookup, err)
	}
	return managed, nil
}

// withoutMediaReferences is withoutMediaReferences (src/server/utils/image-media-visibility.ts:354):
// generation meta for a viewer who may not see the image's media, with every entry holding a `url`,
// every string that is only a link, and workflow graphs removed, at any depth. Each object it rebuilds
// is Object.fromEntries' (stripEntries, :344): the kept entries in their order, array-index keys first
// (jsKeys), so the served meta keeps Node's key order byte for byte.
func withoutMediaReferences(meta superjson.Object) superjson.Object {
	return stripEntries(meta)
}

// stripEntries is stripEntries (image-media-visibility.ts:344): each entry stripped under its own key,
// the REMOVED ones dropped. Every object here comes from parseJS or parseMeta, already in that order
// once the meta is ordered, so jsKeys changes nothing today and no test pins it (removing it is an
// equivalent mutant); it keeps the function Object.fromEntries' for any input.
func stripEntries(o superjson.Object) superjson.Object {
	out := make(superjson.Object, 0, len(o))
	for _, f := range o {
		if v, keep := strip(f.Val, f.Key); keep {
			out = append(out, superjson.Field{Key: f.Key, Val: v})
		}
	}
	return jsKeys(out)
}

// strip is strip (image-media-visibility.ts:330): keep false for REMOVED. A media reference or a
// workflow graph is removed; an array keeps its items stripped under the empty key "" (so only a bare link is
// removed from it), dropping the removed ones; an object holding a `url` entry (any case) that is a media
// reference is removed whole, else rebuilt from its stripped entries; anything else is kept as it is.
func strip(v any, key string) (any, bool) {
	if isMediaReference(key, v) || isWorkflowGraph(key, v) {
		return nil, false
	}
	switch t := v.(type) {
	case []any:
		out := make([]any, 0, len(t))
		for _, item := range t {
			if s, keep := strip(item, ""); keep {
				out = append(out, s)
			}
		}
		return out, true
	case superjson.Object:
		for _, f := range t {
			if lowerKey(f.Key) == "url" && isMediaReference(f.Key, f.Val) {
				return nil, false
			}
		}
		return stripEntries(t), true
	}
	return v, true
}

// lowerKey is key.toLowerCase(), as far as the three names it is compared with (url, comfy, workflow)
// can tell: Go's simple case mapping and JS's full one differ only for U+0130 (JS writes it as two code
// points), which lower-cases to none of those names' letters in either.
func lowerKey(key string) string { return strings.ToLower(key) }

// isMediaReference is isMediaReference (image-media-visibility.ts:318): a string under a key named
// `url` (any case), or a string that is only a link (bareURL).
func isMediaReference(key string, v any) bool {
	s, ok := v.(string)
	return ok && (lowerKey(key) == "url" || bareURL(s))
}

// isWorkflowGraph is isWorkflowGraph (image-media-visibility.ts:322): any key starting with `comfy`
// (any case), and a `workflow` key (any case) whose value is not a string or is JSON text (an object or
// an array after leading white space). `workflow: 'img2img:edit'` names the generator workflow and stays.
func isWorkflowGraph(key string, v any) bool {
	name := lowerKey(key)
	if strings.HasPrefix(name, "comfy") {
		return true
	}
	if name != "workflow" {
		return false
	}
	s, ok := v.(string)
	if !ok {
		return true
	}
	s = strings.TrimLeftFunc(s, jsSpace)
	return s != "" && (s[0] == '[' || s[0] == '{')
}

// bareURLPrefixes are BARE_URL's alternatives (`https?:\/\/|\/\/|data:`).
var bareURLPrefixes = []string{"https://", "http://", "//", "data:"}

// bareURL is BARE_URL.test(s) (image-media-visibility.ts:317, `/^\s*(https?:\/\/|\/\/|data:)\S*\s*$/i`):
// JS white space (jsSpace), a prefix matched ignoring ASCII case only (the `i` flag without `u` folds no
// non-ASCII letter onto an ASCII one), then no white space before the trailing run of it.
func bareURL(s string) bool {
	s = strings.TrimLeftFunc(s, jsSpace)
	for _, p := range bareURLPrefixes {
		if len(s) >= len(p) && asciiFoldEqual(s[:len(p)], p) {
			rest := strings.TrimRightFunc(s[len(p):], jsSpace)
			return !strings.ContainsFunc(rest, jsSpace)
		}
	}
	return false
}

// asciiFoldEqual compares a and b (b lower-case ASCII) ignoring ASCII case.
func asciiFoldEqual(a, b string) bool {
	for i := 0; i < len(b); i++ {
		c := a[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != b[i] {
			return false
		}
	}
	return true
}

// jsSpace is JS's `\s`: WhiteSpace and LineTerminator (tab, LF, VT, FF, CR, space, U+00A0, U+1680,
// U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF). Go's regexp `\s` is ASCII only.
func jsSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00a0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// maxSourceImages is MAX_SOURCE_IMAGES (src/server/utils/source-image-ids.ts).
const maxSourceImages = 8

// remixSourceIDs is getRemixSourceIds(id, meta) (src/server/services/image.service.ts) over the served
// meta: storedSourceImageIds (meta.extra.sourceImageIds, when a list: its positive integers, the first
// maxSourceImages of them), each once in first-seen order, the image itself left out. Only a withheld
// meta reaches it with ids: a shown one carrying them is the ReasonSourceImages hand-back.
func remixSourceIDs(id int, m meta) []any {
	out := []any{}
	if !m.set {
		return out
	}
	extra, _ := m.value.Get("extra")
	eo, ok := extra.(superjson.Object)
	if !ok {
		return out
	}
	v, _ := eo.Get("sourceImageIds")
	list, ok := v.([]any)
	if !ok {
		return out
	}
	var ids []float64
	for _, item := range list {
		if f, ok := num(item); ok && f > 0 && !math.IsInf(f, 0) && f == math.Trunc(f) {
			ids = append(ids, f)
		}
	}
	if len(ids) > maxSourceImages {
		ids = ids[:maxSourceImages]
	}
	seen := map[float64]bool{}
	for _, f := range ids {
		if seen[f] || f == float64(id) {
			continue
		}
		seen[f] = true
		out = append(out, f)
	}
	return out
}
