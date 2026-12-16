package v1models

import (
	_ "embed"
	"encoding/json"
	"slices"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// air.json is generated from the Node functions by scripts/feed-go-air.ts, and
// scripts/__tests__/feed-go-air.schema-drift.test.ts fails when the two differ: it holds
// getAirEcosystem's answer for every base model name and ecosystem key, stringifyAIR's type segment
// for every model type, and the file types whose generation file overrides that segment
// (src/shared/utils/air.ts).
//
//go:embed air.json
var airJSON []byte

var airTable = func() (t struct {
	Ecosystems map[string]string `json:"ecosystems"`
	ModelTypes map[string]string `json:"modelTypes"`
	FileTypes  map[string]string `json:"fileTypes"`
}) {
	if err := json.Unmarshal(airJSON, &t); err != nil || len(t.Ecosystems) == 0 || len(t.ModelTypes) == 0 {
		panic("v1models: air.json: unreadable or empty")
	}
	return
}()

// errVersionAir is the `v1-model-versions-air` fallback: a base model air.json does not hold.
// getAirEcosystem passes an unresolvable name through lowercased, but whether getRootEcosystem
// resolves a name the table does not list (an alias, another spelling) is not known here.
var errVersionAir = fallback.New("v1-model-versions-air")

// versionAir is modelVersionToAir (src/server/utils/resource-air.ts) for a version with its files:
// `urn:air:<ecosystem>:<type>:civitai:<modelId>@<versionId>`, the type segment the generation file's
// type overrides (getGenerationFile: the Public files when there are any, else all, by id, then
// getPrimaryFile with the default preferences), else the model type's, else `unknown`.
func versionAir(baseModel, modelType string, modelID, versionID int, files []fileView) (string, error) {
	ecosystem, ok := airTable.Ecosystems[baseModel]
	if !ok {
		return "", errVersionAir
	}
	urnType := ""
	if gen, ok := generationFile(files); ok {
		urnType = airTable.FileTypes[gen.typ]
	}
	if urnType == "" {
		urnType = airTable.ModelTypes[modelType]
	}
	if urnType == "" {
		urnType = "unknown"
	}
	return "urn:air:" + ecosystem + ":" + urnType + ":civitai:" + strconv.Itoa(modelID) + "@" + strconv.Itoa(versionID), nil
}

// generationFile is getGenerationFile over files that carry no `replacedAt` (the version's own
// files and its linked VAE's): every file is current, so the pool is the Public files when there
// are any, else all of them, sorted by id; false for an empty list (`files?.length` falsy).
func generationFile(files []fileView) (fileView, bool) {
	if len(files) == 0 {
		return fileView{}, false
	}
	var pool []fileView
	for _, f := range files {
		if f.vis == "Public" {
			pool = append(pool, f)
		}
	}
	if len(pool) == 0 {
		pool = slices.Clone(files)
	}
	slices.SortStableFunc(pool, func(a, b fileView) int { return a.id - b.id })
	i := primaryFile(pool)
	if i < 0 {
		return fileView{}, false
	}
	return pool[i], true
}
