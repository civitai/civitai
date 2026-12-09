// Package modelface is servedModelFace and its neutral names (src/shared/utils/model-sfw-face.ts):
// which title a host serves a model with, and the names a model served neutral gets.
package modelface

import (
	"context"
	_ "embed"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
)

// Face is ServedModelFace.
type Face int

const (
	// Own is the stored (.red) pair.
	Own Face = iota
	// Com is the .com pair (`face`).
	Com
	// Neutral is neither: neutralModelName.
	Neutral
	// Title is the stored title alone, with the rest served as for Neutral.
	Title
)

// HidesBody is isBodyHiddenFace: the description, files, trigger words and version names are withheld.
func (f Face) HidesBody() bool { return f == Neutral || f == Title }

// Model is what servedModelFace reads from a model row.
type Model struct {
	Nsfw            bool
	NsfwLevel       int
	SfwName         *string
	SfwCoverImageID *int
	// ComFaceRemoved is `!!meta.comFaceRemoved`.
	ComFaceRemoved bool
	// TitleHeld is isComTitleHeld(meta, name): a mature model's title stays neutral on .com.
	TitleHeld bool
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
		if !showSfwFace {
			return Own
		}
		if m.SfwName != nil && !m.ComFaceRemoved {
			return Com
		}
		return Neutral
	}
	if showSfwFace && !m.ComFaceRemoved && HasComplete(m.SfwName, m.SfwCoverImageID, m.NsfwLevel) {
		return Com
	}
	if m.TitleHeld {
		return Neutral
	}
	return Title
}

// intentLockSource is `meta.systemNsfwLock.source` of the listing intent check's lock.
const intentLockSource = "com-face-intent"

// CurrentListVersion is the managed profanity list version in force now (profanityListVersion),
// "" when none is. Set once at startup, before serving; unset, no title is clean.
var CurrentListVersion = func(context.Context) string { return "" }

// TitleHeld is isComTitleHeld: whether a mature model's title stays neutral on .com. It does when
// any of these holds:
//   - meta has no clean-check record for this exact title (comTitleChecked), or the record was made
//     against another version of the managed list than listVersion (always, when that is "");
//   - the listing intent check's lock marker is set, or its stored detection is not overturned;
//   - the profanity filter's marker names the title, or any profanityMatches are recorded (a
//     conservative read of legacy rows that carry no per-field marker);
//   - the .com face was removed.
func TitleHeld(meta map[string]any, name, listVersion string) bool {
	if checked, ok := meta["comTitleChecked"].(map[string]any); !ok || checked["name"] != name || listVersion == "" || checked["list"] != listVersion {
		return true
	}
	if marker, ok := meta["systemNsfwLock"].(map[string]any); ok {
		if marker["source"] == intentLockSource {
			return true
		}
		if fields, ok := marker["fields"].([]any); ok && slices.Contains(fields, any("name")) {
			return true
		}
	}
	if intent, ok := meta["comFaceIntent"].(map[string]any); ok && intent["detected"] == true && !Truthy(intent["overturnedAt"]) {
		return true
	}
	switch p := meta["profanityMatches"].(type) {
	case []any:
		if len(p) > 0 {
			return true
		}
	default:
		if Truthy(p) {
			return true
		}
	}
	return Truthy(meta["comFaceRemoved"])
}

// TitleHeldJSON is TitleHeld for a raw meta column; an unreadable or null one holds the title.
func TitleHeldJSON(raw []byte, name, listVersion string) bool {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return true
	}
	return TitleHeld(m, name, listVersion)
}

// MetaFlagsJSON decodes a raw meta column once for both flags the served face reads. An
// unreadable or null column holds the title and does not mark the face removed.
func MetaFlagsJSON(raw []byte, name, listVersion string) (comFaceRemoved, titleHeld bool) {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return false, true
	}
	return Truthy(m["comFaceRemoved"]), TitleHeld(m, name, listVersion)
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

// modelface.json is generated from the Node constants by scripts/feed-go-modelface.ts, and
// scripts/__tests__/feed-go-modelface.schema-drift.test.ts fails when the two differ.
//
//go:embed modelface.json
var tableJSON []byte

var table = func() (t struct {
	NeutralModelName string            `json:"neutralModelName"`
	DisplayNames     map[string]string `json:"displayNames"`
	FileSizes        []string          `json:"fileSizes"`
	FileFp           []string          `json:"fileFp"`
	FileQuantTypes   []string          `json:"fileQuantTypes"`
}) {
	if err := json.Unmarshal(tableJSON, &t); err != nil {
		panic("modelface: modelface.json: " + err.Error())
	}
	return
}()

// DisplayName is getDisplayName of a ModelType. A type modelface.json does not hold (the drift test
// keeps it to the enum) is named as it is.
func DisplayName(modelType string) string {
	if name, ok := table.DisplayNames[modelType]; ok {
		return name
	}
	return modelType
}

// KnownSize, KnownFp and KnownQuantType are whether a file's metadata value is one of
// constants.modelFileSizes, modelFileFp and modelFileQuantTypes.
func KnownSize(v string) bool      { return slices.Contains(table.FileSizes, v) }
func KnownFp(v string) bool        { return slices.Contains(table.FileFp, v) }
func KnownQuantType(v string) bool { return slices.Contains(table.FileQuantTypes, v) }

// NeutralModelName is NEUTRAL_MODEL_NAME.
func NeutralModelName() string { return table.NeutralModelName }

// Listed is publicModelVersionWhere for one version of a model with status modelStatus: Published,
// on a Published model, published (publishedAt null or not after now).
func Listed(modelStatus, versionStatus string, publishedAt any, now time.Time) bool {
	if modelStatus != "Published" || versionStatus != "Published" {
		return false
	}
	switch t := publishedAt.(type) {
	case nil:
		return true
	case time.Time:
		return !t.After(now)
	case *time.Time:
		return t == nil || !t.After(now)
	}
	return false
}

// NeutralVersionName is neutralVersionName: by place among the listed versions in display order,
// the last `V1`; a version not listed is `V1`.
func NeutralVersionName(listedIDs []int, versionID int) string {
	for i, id := range listedIDs {
		if id == versionID {
			return "V" + strconv.Itoa(len(listedIDs)-i)
		}
	}
	return "V1"
}

var plainExtension = regexp.MustCompile(`^\.[A-Za-z0-9]{1,16}$`)

// PlainFileExtension is plainFileExtension.
func PlainFileExtension(fileName string) string {
	dot := strings.LastIndex(fileName, ".")
	if dot <= 0 {
		return ""
	}
	if ext := fileName[dot:]; plainExtension.MatchString(ext) {
		return ext
	}
	return ""
}

// NeutralFileName is neutralFileName: e.g. `LoRA.safetensors`, `LoRA VAE.safetensors`.
func NeutralFileName(fileName, fileType, typeName string) string {
	name := typeName
	if fileType != "" && fileType != "Model" {
		name = typeName + " " + fileType
	}
	return name + PlainFileExtension(fileName)
}
