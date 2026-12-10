package hydrate

import (
	"math/bits"
	"sort"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The image-tags cache's entries decode typed: a page of up to 200 images can carry many thousands of
// tags, and decoding each tag into a map[string]any (Unpack) and then building its wire object from
// that map held two copies of every tag, plus a scratch map per tag, on the heap. decodeImageTagsValue
// reads each tag's members into fixed slots instead (imageTagRec), and imageTagsFrom builds the wire
// object from the slots. The answer is the one the generic path gives for the same bytes: the same
// state for every value (absent, held, entry), and for an entry the same tags, values and key order,
// or the same image-tags-shape fallback. imagetags_decode_test.go holds the two paths equal.

// imageTagSlots are the members of a cached tag imageTagWire reads by name: imageTagRestKeys in their
// order, then the four it renames.
const (
	slotTagID = iota + 8 // after the eight imageTagRestKeys
	slotTagType
	slotTagNsfwLevel
	slotTagName
	imageTagSlots
)

// imageTagSlotOf is a cached tag member's slot; -1 for a key imageTagWire overwrites and never reads
// (imageId, id, type, nsfwLevel, name); absent for any other key (an extra).
var imageTagSlotOf = func() map[string]int {
	m := map[string]int{"tagId": slotTagID, "tagType": slotTagType, "tagNsfwLevel": slotTagNsfwLevel, "tagName": slotTagName,
		"imageId": -1, "id": -1, "type": -1, "nsfwLevel": -1, "name": -1}
	if len(imageTagRestKeys) != slotTagID {
		panic("hydrate: imageTagRestKeys and the image-tag slots disagree")
	}
	for i, k := range imageTagRestKeys {
		m[k] = i
	}
	for k := range imageTagRenamed {
		if _, ok := m[k]; !ok {
			panic("hydrate: an imageTagRenamed key has no image-tag slot: " + k)
		}
	}
	return m
}()

// imageTagsShape is what imageTagsFrom makes of an entry's `tags`: a list of objects, or the
// image-tags-shape fallback Node's `.tags.map` would throw on.
type imageTagsShape uint8

const (
	tagsList      imageTagsShape = iota // a list whose every element is an object
	tagsNotList                         // `tags` absent, undefined or not a list ("image entry")
	tagsNonObject                       // a list with an element that is not an object ("tag entry")
)

// imageTagsValue is an image-tags entry's `tags` member, decoded typed.
type imageTagsValue struct {
	tags  []imageTagRec
	shape imageTagsShape
}

// imageTagRec is one cached tag: its slot members (present marks which the tag has, as a map holds
// a key) and its other members (extra, by key, in the order first written; a repeated key keeps its
// last value, an `undefined` one is dropped, as in a map).
type imageTagRec struct {
	vals    [imageTagSlots]any
	present uint16
	extra   []superjson.Field
}

// decodeImageTagsValue is decodeValue for the image-tags cache: the record's members other than
// `tags` decoded as Unpack decodes them (into the entry's Value, for entryOf's markers), `tags` into
// the entry's imageTags. Every value it refuses, Unpack refuses (the same reader primitives, in the
// same order), and every value it reads, Unpack reads.
func decodeImageTagsValue(b string, ttl time.Duration, now time.Time) (Entry, readState) {
	if err := checkSizes(b); err != nil {
		return Entry{}, stateAbsent
	}
	r := mpReader{s: b}
	c, err := r.byte1()
	if err != nil {
		return Entry{}, stateAbsent
	}
	n, isMap, ok, err := r.containerLen(c)
	if !ok || !isMap || err != nil {
		return Entry{}, stateAbsent // a scalar or a list is not a record (Unpack's answer is not a map)
	}
	m := make(map[string]any, n)
	var tags *imageTagsValue
	for range n {
		k, err := r.plainKey()
		if err != nil {
			return Entry{}, stateAbsent
		}
		if k == "tags" {
			if tags, err = r.imageTags(); err != nil {
				return Entry{}, stateAbsent
			}
			continue
		}
		v, err := r.plain()
		if err != nil {
			return Entry{}, stateAbsent
		}
		if v == jsUndef {
			delete(m, k)
			continue
		}
		m[k] = v
	}
	e, st := entryOf(m, ttl, now)
	if st != stateEntry {
		return e, st
	}
	if tags == nil {
		tags = &imageTagsValue{shape: tagsNotList}
	}
	e.imageTags = tags
	return e, st
}

// imageTags reads a `tags` member as plain reads it: nil for `undefined` (the key is then absent),
// else its typed value (a list of objects in tags; anything else only its shape).
func (r *mpReader) imageTags() (*imageTagsValue, error) {
	c, err := r.byte1()
	if err != nil {
		return nil, err
	}
	n, isMap, ok, err := r.containerLen(c)
	switch {
	case !ok:
		v, err := r.scalar(c, false)
		if err != nil {
			return nil, err
		}
		if v == jsUndef {
			return nil, nil
		}
		return &imageTagsValue{shape: tagsNotList}, nil
	case err != nil:
		return nil, err
	case isMap:
		if _, err := r.plainMap(n, ""); err != nil {
			return nil, err
		}
		return &imageTagsValue{shape: tagsNotList}, nil
	}
	out := &imageTagsValue{tags: make([]imageTagRec, 0, n)}
	for range n {
		c, err := r.byte1()
		if err != nil {
			return nil, err
		}
		en, enIsMap, enOK, err := r.containerLen(c)
		switch {
		case !enOK:
			// A scalar (an `undefined` element is nil in a list): not an object.
			if _, err := r.scalar(c, false); err != nil {
				return nil, err
			}
			out.shape = tagsNonObject
			continue
		case err != nil:
			return nil, err
		case !enIsMap:
			if _, err := r.plainArray(en); err != nil {
				return nil, err
			}
			out.shape = tagsNonObject
			continue
		}
		rec, err := r.imageTagRec(en)
		if err != nil {
			return nil, err
		}
		out.tags = append(out.tags, rec)
	}
	return out, nil
}

// imageTagRec reads a tag object of n members (its header already read) as plainMap would, into
// slots.
func (r *mpReader) imageTagRec(n int) (imageTagRec, error) {
	var rec imageTagRec
	for range n {
		k, err := r.plainKey()
		if err != nil {
			return rec, err
		}
		v, err := r.plain()
		if err != nil {
			return rec, err
		}
		slot, known := imageTagSlotOf[k]
		switch {
		case known && slot < 0:
			// overwritten by imageTagWire, never read
		case known:
			if v == jsUndef {
				rec.vals[slot], rec.present = nil, rec.present&^(1<<slot)
			} else {
				rec.vals[slot], rec.present = v, rec.present|1<<slot
			}
		default:
			rec.setExtra(k, v)
		}
	}
	return rec, nil
}

// setExtra is `m[k] = v` for a member that has no slot (`delete(m, k)` for undefined).
func (rec *imageTagRec) setExtra(k string, v any) {
	for i := range rec.extra {
		if rec.extra[i].Key == k {
			if v == jsUndef {
				rec.extra = append(rec.extra[:i], rec.extra[i+1:]...)
			} else {
				rec.extra[i].Val = v
			}
			return
		}
	}
	if v != jsUndef {
		rec.extra = append(rec.extra, superjson.Field{Key: k, Val: v})
	}
}

// wire is imageTagWire over the typed tag: the rest keys in order, the extra keys sorted, then
// imageId (idVal: the image id as the int64 imageTagWire writes, boxed once per image), id, type,
// nsfwLevel and name, then the viewer's vote. The object is allocated at its final length.
func (rec *imageTagRec) wire(imageID int, idVal any, voteOf map[[2]int]int) superjson.Object {
	vote, voted := 0, false
	if rec.present&(1<<slotTagID) != 0 {
		if tid, ok := Int(rec.vals[slotTagID]); ok {
			vote, voted = voteOf[[2]int{imageID, tid}]
		}
	}
	n := bits.OnesCount16(rec.present&(1<<slotTagID-1)) + len(rec.extra) + 5
	if voted {
		n++
	}
	obj := make(superjson.Object, 0, n)
	for i, k := range imageTagRestKeys {
		if rec.present&(1<<i) != 0 {
			obj = append(obj, superjson.Field{Key: k, Val: Wire(rec.vals[i])})
		}
	}
	if len(rec.extra) > 0 {
		extra := make([]superjson.Field, len(rec.extra))
		copy(extra, rec.extra)
		sort.Slice(extra, func(i, j int) bool { return extra[i].Key < extra[j].Key })
		for _, f := range extra {
			obj = append(obj, superjson.Field{Key: f.Key, Val: Wire(f.Val)})
		}
	}
	get := func(slot int) any {
		if rec.present&(1<<slot) == 0 {
			return superjson.Undefined{}
		}
		return Wire(rec.vals[slot])
	}
	obj = append(obj,
		superjson.Field{Key: "imageId", Val: idVal},
		superjson.Field{Key: "id", Val: get(slotTagID)},
		superjson.Field{Key: "type", Val: get(slotTagType)},
		superjson.Field{Key: "nsfwLevel", Val: get(slotTagNsfwLevel)},
		superjson.Field{Key: "name", Val: get(slotTagName)},
	)
	if voted {
		v := int64(-1)
		if vote > 0 {
			v = 1
		}
		obj = append(obj, superjson.Field{Key: "vote", Val: v})
	}
	return obj
}
