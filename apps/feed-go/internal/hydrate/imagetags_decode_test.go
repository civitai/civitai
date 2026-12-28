package hydrate

import (
	"encoding/binary"
	"fmt"
	"maps"
	"math"
	"math/rand/v2"
	"strconv"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// The typed image-tags decode (imagetags_decode.go) against the generic one it replaces on that
// cache: decodeValue with the cache's options (typed) and with none (Unpack into maps, which
// msgpack_diff_test.go holds equal to the oracle), then imageTagsFrom over each entry. The two must
// agree on the state, the markers, the record's other members, and the answer: the same tags with
// the same keys in the same order and the same values and Go types, or the same fallback.
// sameAsOracle runs this on every value it checks (goldens, generated, mutated, fuzzed).

// typedTagsImage is the image id the comparisons file the entry under.
const typedTagsImage = 7

// typedTagsVotes are votes on tag ids the corpus uses (1, 2, 3, 20000, 20001, 4294967296), up and
// down, so both a matched and an unmatched vote are exercised.
var typedTagsVotes = []ImageTagVote{
	{typedTagsImage, 1, 1}, {typedTagsImage, 2, -1}, {typedTagsImage, 3, 0}, {typedTagsImage, 20_000, 5},
	{typedTagsImage, 20_001, -3}, {typedTagsImage, 4294967296, 1}, {typedTagsImage + 1, 1, 1},
}

// diffImageTagsTyped is "" when raw, as an image-tags entry, gets the same answer typed and generic.
func diffImageTagsTyped(raw []byte) string {
	now := time.Date(2026, 12, 9, 20, 0, 0, 0, time.UTC)
	for _, ttl := range []time.Duration{0, time.Hour} {
		ge, gs := decodeValue(string(raw), ttl, now, decodeOpts{})
		te, ts := decodeValue(string(raw), ttl, now, optsFor(KeyImageTags))
		if gs != ts {
			return fmt.Sprintf("ttl %v: state %d, typed %d", ttl, gs, ts)
		}
		if gs != stateEntry {
			continue
		}
		if ge.imageTags != nil || te.imageTags == nil {
			return fmt.Sprintf("ttl %v: generic typed %v, typed typed %v", ttl, ge.imageTags != nil, te.imageTags != nil)
		}
		if ge.NotFound != te.NotFound || ge.Stale != te.Stale || ge.CachedAt != te.CachedAt {
			return fmt.Sprintf("ttl %v: entry %+v, typed %+v", ttl, ge, te)
		}
		rest := maps.Clone(ge.Value)
		delete(rest, "tags")
		if d := diffDecoded("Value", rest, te.Value); d != "" {
			return fmt.Sprintf("ttl %v: %s", ttl, d)
		}
		for _, votes := range [][]ImageTagVote{nil, typedTagsVotes} {
			gOut, gErr := imageTagsFrom([]int{typedTagsImage}, map[int]Entry{typedTagsImage: ge}, votes)
			tOut, tErr := imageTagsFrom([]int{typedTagsImage}, map[int]Entry{typedTagsImage: te}, votes)
			if fmt.Sprint(gErr) != fmt.Sprint(tErr) {
				return fmt.Sprintf("ttl %v: imageTagsFrom err %v, typed %v", ttl, gErr, tErr)
			}
			gTags, gok := gOut[typedTagsImage]
			tTags, tok := tOut[typedTagsImage]
			if len(gOut) != len(tOut) || gok != tok {
				return fmt.Sprintf("ttl %v: answers for %d images (has %v), typed %d (has %v)", ttl, len(gOut), gok, len(tOut), tok)
			}
			if d := diffDecoded("tags", any(gTags), any(tTags)); gok && d != "" {
				return fmt.Sprintf("ttl %v, votes %d: %s", ttl, len(votes), d)
			}
		}
	}
	return ""
}

// mp builds msgpack by hand (what jspack.Pack cannot write: repeated keys, any key type).
type mp []byte

func (m mp) obj(n int) mp          { return jspack.AppendObjHeader(m, n) }
func (m mp) arr(n int) mp          { return jspack.AppendArrayHeader(m, n) }
func (m mp) str(s string) mp       { return jspack.AppendString(m, s) }
func (m mp) val(v any) mp          { return append(m, jspack.Pack(v)...) }
func (m mp) kv(k string, v any) mp { return m.str(k).val(v) }
func (m mp) raw(b ...byte) mp      { return append(m, b...) }
func (m mp) u64(v uint64) mp       { return binary.BigEndian.AppendUint64(append(m, 0xcf), v) }

// canonicalTag is a tag record as the lookup writes it (imageTagColumns order), with values distinct
// from every other tag's and from the constants imageTagWire adds.
func canonicalTag(i int) jspack.Obj {
	return jspack.O("tagId", 20_000+i, "tagName", "name "+strconv.Itoa(i), "tagType", []string{"Label", "UserGenerated"}[i%2],
		"score", float64(i)+0.75, "upVotes", 1_000+i, "downVotes", -i, "tagNsfwLevel", 1<<i, "automated", i%2 == 0,
		"needsReview", nil, "concrete", i%3 == 0, "lastUpvote", time.Date(2026, 1, 2, 3, 4, 5, i*1_000_000, time.UTC),
		"source", []any{"WD14", nil}[i%2])
}

// typedTagsCorpus is the hand-built values: canonical records, every way a tag member can be
// repeated, undefined, renamed, extra or oddly typed, every shape `tags` can have, the markers, and
// values that do not decode.
func typedTagsCorpus() map[string][]byte {
	at := time.Date(2026, 12, 9, 18, 0, 0, 0, time.UTC)
	tags := func(n int) []any {
		out := make([]any, n)
		for i := range out {
			out[i] = canonicalTag(i)
		}
		return out
	}
	rec := func(tagsVal any) []byte {
		return jspack.Pack(jspack.O("imageId", typedTagsImage, "tags", tagsVal, "cachedAt", at))
	}
	// One record whose single tag is body (n members).
	oneTag := func(n int, body func(mp) mp) []byte {
		b := mp(nil).obj(3).kv("imageId", typedTagsImage).str("tags").arr(1).obj(n)
		b = body(b)
		return b.kv("cachedAt", at)
	}
	c := map[string][]byte{
		"canonical 1":           rec(tags(1)),
		"canonical 5":           rec(tags(5)),
		"canonical 40":          rec(tags(40)),
		"empty list":            rec([]any{}),
		"stale":                 jspack.Pack(jspack.O("imageId", typedTagsImage, "tags", tags(2), "cachedAt", at.Add(-3*time.Hour))),
		"no cachedAt":           jspack.Pack(jspack.O("imageId", typedTagsImage, "tags", tags(2))),
		"notFound":              jspack.Pack(jspack.O("imageId", typedTagsImage, "notFound", true, "cachedAt", at)),
		"notFound+tags":         jspack.Pack(jspack.O("notFound", true, "tags", "x")),
		"debounce":              jspack.Pack(jspack.O("debounce", true)),
		"debounce+tags":         jspack.Pack(jspack.O("debounce", true, "tags", tags(1))),
		"no tags":               jspack.Pack(jspack.O("imageId", typedTagsImage)),
		"tags string":           rec("x"),
		"tags nil":              rec(nil),
		"tags number":           rec(3),
		"tags object":           rec(canonicalTag(1)),
		"tags undef":            rec(jspack.Undefined{}),
		"element 7":             rec([]any{canonicalTag(1), 7}),
		"element nil":           rec([]any{nil, canonicalTag(1)}),
		"element undef":         rec([]any{canonicalTag(1), jspack.Undefined{}}),
		"element list":          rec([]any{[]any{canonicalTag(1)}}),
		"tags twice, list last": mp(nil).obj(2).kv("tags", "x").kv("tags", tags(2)),
		"tags twice, str last":  mp(nil).obj(2).kv("tags", tags(2)).kv("tags", "x"),
		"tags then undef":       mp(nil).obj(2).kv("tags", tags(2)).kv("tags", jspack.Undefined{}),
		"undef then tags":       mp(nil).obj(2).kv("tags", jspack.Undefined{}).kv("tags", tags(3)),
		"top-level list":        jspack.Pack([]any{canonicalTag(1)}),
		"top-level scalar":      {0x05},
		"top-level undef":       {0xd4, 0, 0},
		"empty":                 {},
		"invalid code":          {0xc1},
		"renamed keys": oneTag(8, func(b mp) mp {
			return b.kv("tagId", 1).kv("imageId", 999).kv("id", 5).kv("type", "T").kv("nsfwLevel", 3).kv("name", "N").
				kv("tagName", "real").kv("score", 2.5)
		}),
		"repeated slot keys": oneTag(6, func(b mp) mp {
			return b.kv("score", 1).kv("tagId", 2).kv("score", 2.5).kv("tagId", 3).kv("tagName", "a").kv("tagName", "b")
		}),
		"undefined slot keys": oneTag(6, func(b mp) mp {
			return b.kv("tagId", 1).kv("score", jspack.Undefined{}).kv("tagName", "a").kv("tagName", jspack.Undefined{}).
				kv("source", jspack.Undefined{}).kv("source", "back")
		}),
		"extras": oneTag(7, func(b mp) mp {
			return b.kv("zeta", jspack.O("b", 1, "a", jspack.O("y", 2, "x", 3))).kv("alpha", []any{1, "x", jspack.O("k", true)}).
				kv("mid", "s").kv("tagId", 20_000).kv("Zed", 1.5).kv("", "empty key").kv("10", "numeric key")
		}),
		"repeated and undefined extras": oneTag(7, func(b mp) mp {
			return b.kv("k", 1).kv("j", 2).kv("k", 3).kv("u", jspack.Undefined{}).kv("j", jspack.Undefined{}).kv("v", 4).kv("tagId", 1)
		}),
		"no tagId":         oneTag(2, func(b mp) mp { return b.kv("tagName", "x").kv("score", 1) }),
		"tagId float":      oneTag(1, func(b mp) mp { return b.kv("tagId", 20_000.0) }),
		"tagId fraction":   oneTag(1, func(b mp) mp { return b.kv("tagId", 2.5) }),
		"tagId string":     oneTag(1, func(b mp) mp { return b.kv("tagId", "20001") }),
		"tagId nil":        oneTag(1, func(b mp) mp { return b.kv("tagId", nil) }),
		"tagId uint64":     oneTag(1, func(b mp) mp { return b.str("tagId").u64(4294967296) }),
		"tagId uint64 max": oneTag(1, func(b mp) mp { return b.str("tagId").u64(math.MaxUint64) }),
		"tagId negative":   oneTag(1, func(b mp) mp { return b.kv("tagId", -2) }),
		"nil key":          oneTag(2, func(b mp) mp { return b.raw(0xc0).val("nil-key value").kv("tagId", 1) }),
		"bin key":          oneTag(1, func(b mp) mp { return b.raw(0xc4, 5).raw([]byte("score")...).val(9) }),
		"int key":          oneTag(1, func(b mp) mp { return b.raw(0x01).val(1) }),
		"unknown ext":      oneTag(1, func(b mp) mp { return b.str("score").raw(0xd4, 0x05, 0x00) }),
		"timestamp ext":    oneTag(1, func(b mp) mp { return b.str("lastUpvote").raw(0xd6, 0xff, 0, 0, 0, 0) }),
		"float32":          oneTag(1, func(b mp) mp { return b.str("score").raw(0xca, 0x3f, 0xc0, 0, 0) }),
		"negative zero":    oneTag(1, func(b mp) mp { return b.str("score").raw(0xcb, 0x80, 0, 0, 0, 0, 0, 0, 0) }),
		"NaN":              oneTag(1, func(b mp) mp { return b.str("score").raw(0xcb, 0x7f, 0xf8, 0, 0, 0, 0, 0, 1) }),
	}
	// Every prefix of a canonical record, and of one with extras: truncated anywhere.
	full := rec(tags(3))
	for i := range full {
		c["canonical prefix "+strconv.Itoa(i)] = full[:i]
	}
	return c
}

// The hand-built corpus: typed and generic agree on every value.
func TestImageTagsTypedMatchesGeneric(t *testing.T) {
	corpus := typedTagsCorpus()
	answered := 0
	for name, raw := range corpus {
		if d := diffImageTagsTyped(raw); d != "" {
			t.Errorf("%s (% x): %s", name, raw, d)
		}
		if e, st := decodeValue(string(raw), 0, time.Now(), optsFor(KeyImageTags)); st == stateEntry && e.imageTags != nil &&
			e.imageTags.shape == tagsList && len(e.imageTags.tags) > 0 {
			answered++
		}
	}
	// Positive control: the corpus does reach the typed tags (not only refusals and markers).
	if answered < 20 {
		t.Fatalf("only %d corpus values decode to typed tags, want at least 20", answered)
	}
}

// genImageTagsRecord writes a random record shaped like an image-tags entry: `tags` a list of
// tag-like maps whose keys are the tag's own, the renamed ones, extras and any key mpGen writes, with
// any values; sometimes a marker, a repeated `tags`, or a malformed element.
func (g *mpGen) imageTagsRecord() []byte {
	tagKeys := append(append([]string{"imageId", "id", "type", "nsfwLevel", "name", "extra", "zz"}, imageTagColumns...), "tagId", "tagId")
	g.b = g.b[:0]
	n := 1 + g.r.IntN(4)
	g.mapHeader(n)
	for range n {
		switch g.r.IntN(6) {
		case 0:
			g.key()
			g.value(1)
			continue
		case 1:
			g.str([]string{"notFound", "debounce", "cachedAt", "imageId"}[g.r.IntN(4)], false)
			g.value(1)
			continue
		}
		g.str("tags", false)
		if g.r.IntN(10) == 0 {
			g.value(1)
			continue
		}
		tn := g.r.IntN(6)
		g.arrayHeader(tn)
		for range tn {
			if g.r.IntN(12) == 0 {
				g.value(2)
				continue
			}
			mn := g.r.IntN(16)
			g.mapHeader(mn)
			for range mn {
				if g.r.IntN(10) == 0 {
					g.key()
				} else {
					g.str(tagKeys[g.r.IntN(len(tagKeys))], g.r.IntN(15) == 0)
				}
				if g.r.IntN(12) == 0 {
					g.u8(0xd4)
					g.u8(0)
					g.u8(0) // undefined
				} else {
					g.value(3)
				}
			}
		}
	}
	return append([]byte(nil), g.b...)
}

// Generated image-tags-shaped records: typed and generic agree on every one.
func TestImageTagsTypedMatchesGenericOnGenerated(t *testing.T) {
	g := &mpGen{r: rand.New(rand.NewPCG(11, 12))} //nolint:gosec // G404: a seeded generator, for a reproducible corpus
	answered := 0
	for i := range 20000 {
		raw := g.imageTagsRecord()
		if d := diffImageTagsTyped(raw); d != "" {
			t.Fatalf("record %d (% x): %s", i, raw, d)
		}
		if e, st := decodeValue(string(raw), 0, time.Now(), optsFor(KeyImageTags)); st == stateEntry && e.imageTags.shape == tagsList &&
			len(e.imageTags.tags) > 0 {
			answered++
		}
	}
	// Positive control: the generator reaches the typed tags (573 of the 20000 at this seed).
	if answered < 500 {
		t.Fatalf("only %d generated records decode to typed tags, want at least 500", answered)
	}
}

// imageTagRows pack to the bytes the generic record packs to: per row the twelve imageTagColumns
// members in order, NULL as nil, numbers by value (int4 and int8 alike), the timestamp as a Date. The
// rows hold pairwise-distinct values, a value of every width class, and every column NULL somewhere.
func TestImageTagRowsPackAsGeneric(t *testing.T) {
	ms := time.Date(2026, 3, 4, 5, 6, 7, 891_000_000, time.UTC)
	rows := imageTagRows{
		{tagID: 1, tagName: "a", tagType: "Label", score: 0.5, upVotes: 127, downVotes: 128, tagNsfwLevel: 255,
			lastUpvote: ms, automated: true, concrete: true, source: "WD14"},
		{tagID: 65_536, tagName: "longer tag name that is past thirty-one bytes", tagType: "System", score: -3,
			upVotes: 5_000_000_000, downVotes: -40, tagNsfwLevel: -129, lastUpvote: time.Unix(0, 0).UTC(),
			needsReview: true, source: ""},
		{tagID: 70_000, null: 1<<itTagID | 1<<itTagName | 1<<itTagType | 1<<itScore | 1<<itUpVotes | 1<<itDownVotes |
			1<<itTagNsfwLevel | 1<<itAutomated | 1<<itNeedsReview | 1<<itConcrete | 1<<itLastUpvote | 1<<itSource},
		{tagID: 3, tagName: "c", tagType: "Moderation", score: 1e300, upVotes: -2_147_483_649, downVotes: 4_294_967_296,
			tagNsfwLevel: 32, lastUpvote: time.Date(1960, 1, 1, 0, 0, 0, 5_000_000, time.UTC), null: 1 << itSource},
	}
	generic := make([]any, 0, len(rows))
	for _, r := range rows {
		vals := []any{r.tagID, r.tagName, r.tagType, r.score, r.upVotes, r.downVotes, r.tagNsfwLevel, r.automated,
			r.needsReview, r.concrete, r.lastUpvote, r.source}
		rec := make(jspack.Obj, 0, len(vals))
		for i, k := range imageTagColumns {
			v := vals[i]
			if r.null&(1<<i) != 0 {
				v = nil
			}
			rec = append(rec, jspack.KV{K: k, V: v})
		}
		generic = append(generic, rec)
	}
	for n := range len(rows) + 1 {
		if got, want := jspack.Pack(rows[:n]), jspack.Pack(generic[:n]); string(got) != string(want) {
			t.Fatalf("%d rows\n got %x\nwant %x", n, got, want)
		}
	}
	// 20 rows: past the fixarray header.
	many := make(imageTagRows, 0, 20*len(rows))
	manyGeneric := make([]any, 0, 20*len(generic))
	for range 20 {
		many = append(many, rows...)
		manyGeneric = append(manyGeneric, generic...)
	}
	if got, want := jspack.Pack(many), jspack.Pack(manyGeneric); string(got) != string(want) {
		t.Fatalf("%d rows: packed bytes differ", len(many))
	}
}
