package registration

import (
	"bytes"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
)

// URN is the entity this service registers: the registry adapter's app data service entity, which
// the adapter otherwise builds from its own environment (REGISTRY_ADAPTER_APP_DATA_URL). A live
// registration of it replaces that env-built entity on the `service` stream.
const URN = "urn:apps.civitai.com:service/app-data@1"

// description is the adapter's app data service text (`appDataEntity` in
// src/server/registry-adapter/entities.ts), verbatim: it describes this service's routes, so a change
// to them changes it in both places. testdata/golden/registration-body.json, generated from the
// adapter's builder, pins the two equal (TestTheBodyIsTheAdaptersBuilderOutput).
const description = "Reads and writes a Civitai app's stored records: the signed-in viewer's own data, and the app's shared collections, in the storage collections its approved manifest declares. A separate service in front of the site's document store (service/app-storage@1): it answers reads from the registry's document streams, falling back to the site's store, and forwards writes to the site. It is for app clients outside the site, an app's own OAuth client acting for its user, and for an App Block whose app the site has moved here, whose SDK is then told this service's URL instead of the site's store. Authorization: Bearer, an App Block token or a Civitai OAuth access token of the app's own OAuth client; an OAuth token's reads also need its AppDataRead scope. There is no separate write scope: the app's storage scope covers writes as well as reads. The site checks every write against the app's approved manifest: declared collections only, and in a shared collection only as its write rule allows (by default each document only by its author, and authoring one needs the viewer's grant of the app's publish scope). Paths are under the endpoint: GET /apps/{slug}/collections/{collection}/records lists records, answering JSON { source, items: [{ key, rev, version, data }] } (a shared collection's list also nextCursor); GET .../records/{key} gets one, as { item }; POST .../records creates one; PUT .../records/{key} writes one; DELETE .../records/{key} deletes one; PUT and DELETE .../records/@me or .../records/@me/{parent} write or delete the viewer's own record of a viewer-keyed collection, and GET reads it in a shared one; GET /apps/{slug}/info answers the viewer's storage usage and limits. A POST or PUT body is a JSON object."

// parameters are the adapter's app data service parameters, verbatim (see description).
var parameters = map[string]string{
	"slug":       "Path: the app whose collection is read or written.",
	"collection": "Path: a storage collection declared in the app's manifest.",
	"key":        "Path: a record key, 1 to 128 of A-Z a-z 0-9 . _ : -",
	"parent":     "Path, @me/{parent} only: 1 to 96 of A-Z a-z 0-9 . _ - (in a collection keyed by author, the record name its author chose: 1 to 101, : too)",
	"major":      "The collection schema major to read or write. The collection's current major unless given.",
	"keyPrefix":  "List only the records whose key starts with this.",
	"minSeq":     "Read only: the highest seq a write of the app answered; the read reflects at least that write, or answers 503 floor_not_met with Retry-After.",
	"ifVersion":  "DELETE only: delete only while the record is at this version.",
	"limit":      "Shared collection's list only: records per page, 1 to 100. 25 unless given.",
	"cursor":     "Shared collection's list only: the previous page's nextCursor.",
	"sort":       "Shared collection's list only: key or -key. key unless given.",
	"author":     "Shared collection's list only: me, for the viewer's own records only.",
}

var versionSegment = regexp.MustCompile(`^v[0-9]+$`)

// Body is the service@v1 body this service registers for endpoint, its public data URL (written as
// config.Registration requires, in the form the adapter publishes it): the body the adapter builds
// for the same endpoint, as canonical JSON (every object's keys sorted, no whitespace: the adapter's
// `sortedKeyJson`, which its entity `rev` is a digest of). So a registration replacing the env-built
// entity changes nothing on the stream.
func Body(endpoint string) ([]byte, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	body := map[string]any{
		"name":        "App data",
		"kind":        "data",
		"description": description,
		"endpoint":    endpoint,
		"parameters":  parameters,
		"auth":        map[string]any{"required": true, "scheme": "bearer", "tokens": []string{"app-block", "oauth"}},
	}
	// The adapter's `pathApi`: the first `v<digits>` segment of the endpoint's path is api.version; none,
	// no api field.
	for _, seg := range strings.Split(u.EscapedPath(), "/") {
		if versionSegment.MatchString(seg) {
			body["api"] = map[string]any{"version": seg}
			break
		}
	}
	// encoding/json writes map keys sorted, as `sortedKeyJson` does (every key here is ASCII, where byte
	// and UTF-16 code unit order agree); no HTML escaping, which JSON.stringify does not do either.
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(body); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}
