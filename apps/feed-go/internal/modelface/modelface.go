// Package modelface is servedModelFace (src/shared/utils/model-sfw-face.ts): which title a host
// serves a model with.
package modelface

import (
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
)

// Face is ServedModelFace.
type Face int

const (
	// Own is the stored (.red) pair.
	Own Face = iota
	// Com is the .com pair (`face`).
	Com
)

// Model is what servedModelFace reads from a model row.
type Model struct {
	Nsfw            bool
	NsfwLevel       int
	SfwName         *string
	SfwCoverImageID *int
	// ComFaceRemoved is `!!meta.comFaceRemoved`.
	ComFaceRemoved bool
}

// HasComplete is hasCompleteSfwFace.
func HasComplete(sfwName *string, sfwCoverImageID *int, nsfwLevel int) bool {
	return sfwName != nil && sfwCoverImageID != nil && nsfwLevel&browsing.SFWLevels != 0
}

// Served is servedModelFace for a viewer (no editor read). red: the site is .red (modelFaceSite of
// the board color, or apiModelFaceSite).
func Served(m Model, red, showSfwFace bool) Face {
	if !m.Nsfw {
		if showSfwFace && m.SfwName != nil {
			return Com
		}
		return Own
	}
	if red {
		if showSfwFace && m.SfwName != nil && !m.ComFaceRemoved {
			return Com
		}
		return Own
	}
	if showSfwFace && !m.ComFaceRemoved && HasComplete(m.SfwName, m.SfwCoverImageID, m.NsfwLevel) {
		return Com
	}
	return Own
}

// Truthy is JavaScript truthiness of a decoded JSON value.
func Truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case float64:
		return t != 0
	case int:
		return t != 0
	case int64:
		return t != 0
	}
	return true
}
