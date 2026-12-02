package feed

import (
	"bytes"
	"encoding/json"
)

// What getAllImagesUncaptured (src/server/services/image.service.ts) leaves a non-moderator of an
// image's review hold and metadata (#11009): a pending feed lists the owner's held images, and they
// learn only that one is held. A moderator (feedViewer's isModerator, Viewer.IsModerator here) reads
// both raw. The block reason gets the same treatment in feed-go only (see ownerVisibleBlockedFor).

// ownerVisibleReview is OWNER_VISIBLE_REVIEW (src/shared/utils/image-blocked.ts).
const ownerVisibleReview = "review"

// ownerVisibleNeedsReview is ownerVisibleNeedsReview (src/shared/utils/image-blocked.ts): null stays
// null, an appeal (which the owner filed) is kept, any other reason reads as ownerVisibleReview.
func ownerVisibleNeedsReview(needsReview *string) any {
	if needsReview == nil {
		return nil
	}
	if *needsReview == "appeal" {
		return *needsReview
	}
	return ownerVisibleReview
}

// ownerVisibleBlockedFor is ownerVisibleBlockedFor (src/shared/utils/image-blocked.ts): only a block
// reason in OWNER_MEDIA_EXEMPT_BLOCKS (exact match), one its owner can act on, else null.
//
// Node's getAllImagesUncaptured spreads `blockedFor` raw; this changes no row a non-moderator can be
// served, because the list query (blockedMediaListConditions, BlockedMediaListSQL here) already admits
// a blocked image to a non-moderator only for its owner and only under an exempt reason. It is here
// so a later widening of that gate does not hand the reason out with it.
func ownerVisibleBlockedFor(blockedFor *string) any {
	if blockedFor != nil && *blockedFor == "AiNotVerified" {
		return *blockedFor
	}
	return nil
}

// serverOwnedMetadataKeys is the key set stripBlockProvenanceMetadata
// (src/shared/utils/block-provenance-metadata.ts) drops: BLOCK_PROVENANCE_METADATA_KEYS, then
// OTHER_SERVER_OWNED_IMAGE_METADATA_KEYS (FEEDBACK_CAPTURE_METADATA_KEY, JUDGE_RATING_METADATA_KEY,
// ruleId, ruleReason, GRACE_PRIOR_KEYS, STORED_OBJECT_ETAG_META_KEY, STORED_OBJECT_ANIMATED_META_KEY).
// TestServerOwnedMetadataKeysMatchNode pins it to that source.
var serverOwnedMetadataKeys = map[string]bool{
	"blockPublishedAppId":                 true,
	"blockUploadedAppId":                  true,
	"blockGenerationSourceAppId":          true,
	"blockSharedUploadAppId":              true,
	"feedbackCapture":                     true,
	"judgeRating":                         true,
	"ruleId":                              true,
	"ruleReason":                          true,
	"accountDeletionPriorIngestion":       true,
	"accountDeletionPriorBlockedFor":      true,
	"accountDeletionPriorNeedsReview":     true,
	"accountDeletionPriorNsfwLevel":       true,
	"accountDeletionPriorNsfwLevelLocked": true,
	"storedEtag":                          true,
	"storedAnimated":                      true,
}

// stripServerOwnedMetadata is stripBlockProvenanceMetadata on an image's metadata column: a value that
// is not a JSON object, or an object with no server-owned top-level key, is returned as it is; else
// the object without those keys, the others in their order (`{}` when none is left).
//
// Metadata that does not decode is withheld (nil, sent as null): Postgres never returns such a jsonb
// value, and an unread value may hold a key this would have stripped.
func stripServerOwnedMetadata(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimLeft(raw, " \t\r\n")
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return raw
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if _, err := dec.Token(); err != nil {
		return nil
	}
	type member struct {
		key string
		val json.RawMessage
	}
	var kept []member
	stripped := false
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil
		}
		key, ok := tok.(string)
		if !ok {
			return nil
		}
		var val json.RawMessage
		if err := dec.Decode(&val); err != nil {
			return nil
		}
		if serverOwnedMetadataKeys[key] {
			stripped = true
			continue
		}
		kept = append(kept, member{key, val})
	}
	if _, err := dec.Token(); err != nil {
		return nil
	}
	if !stripped {
		return raw
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	out.WriteByte('{')
	for i, m := range kept {
		if i > 0 {
			out.WriteByte(',')
		}
		if err := enc.Encode(m.key); err != nil {
			return nil
		}
		out.Truncate(out.Len() - 1) // Encode's trailing newline
		out.WriteByte(':')
		if err := json.Compact(&out, m.val); err != nil {
			return nil
		}
	}
	out.WriteByte('}')
	return out.Bytes()
}
