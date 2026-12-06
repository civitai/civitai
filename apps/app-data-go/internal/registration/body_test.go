package registration_test

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
)

// THE BODY is the adapter's own app data entity body, byte for byte once canonical, so the registered
// entity replacing the env-built one is no change on the stream (same rev).

// prodBody is what the adapter's `appDataEntity` builds for REGISTRY_ADAPTER_APP_DATA_URL =
// https://apps.civitai.com/data/v1, canonical (`sortedKeyJson`): copied from the generated
// testdata/golden/registration-body.json, never from Body's output.
const prodBody = `{"api":{"version":"v1"},"auth":{"required":true,"scheme":"bearer","tokens":["app-block","oauth"]},"description":"Reads and writes a Civitai app's stored records: the signed-in viewer's own data, and the app's shared collections, in the storage collections its approved manifest declares. A separate service in front of the site's document store (service/app-storage@1): it answers reads from the registry's document streams, falling back to the site's store, and forwards writes to the site. It is for app clients outside the site, an app's own OAuth client acting for its user, and for an App Block whose app the site has moved here, whose SDK is then told this service's URL instead of the site's store. Authorization: Bearer, an App Block token or a Civitai OAuth access token of the app's own OAuth client; an OAuth token's reads also need its AppDataRead scope. There is no separate write scope: the app's storage scope covers writes as well as reads. The site checks every write against the app's approved manifest: declared collections only, and in a shared collection only as its write rule allows (by default each document only by its author, and authoring one needs the viewer's grant of the app's publish scope). Paths are under the endpoint: GET /apps/{slug}/collections/{collection}/records lists records, answering JSON { source, items: [{ key, rev, version, data }] } (a shared collection's list also nextCursor); GET .../records/{key} gets one, as { item }; POST .../records creates one; PUT .../records/{key} writes one; DELETE .../records/{key} deletes one; PUT and DELETE .../records/@me or .../records/@me/{parent} write or delete the viewer's own record of a viewer-keyed collection, and GET reads it in a shared one; GET /apps/{slug}/info answers the viewer's storage usage and limits. A POST or PUT body is a JSON object.","endpoint":"https://apps.civitai.com/data/v1","kind":"data","name":"App data","parameters":{"author":"Shared collection's list only: me, for the viewer's own records only.","collection":"Path: a storage collection declared in the app's manifest.","cursor":"Shared collection's list only: the previous page's nextCursor.","ifVersion":"DELETE only: delete only while the record is at this version.","key":"Path: a record key, 1 to 128 of A-Z a-z 0-9 . _ : -","keyPrefix":"List only the records whose key starts with this.","limit":"Shared collection's list only: records per page, 1 to 100. 25 unless given.","major":"The collection schema major to read or write. The collection's current major unless given.","minSeq":"Read only: the highest seq a write of the app answered; the read reflects at least that write, or answers 503 floor_not_met with Retry-After.","parent":"Path, @me/{parent} only: 1 to 96 of A-Z a-z 0-9 . _ -","slug":"Path: the app whose collection is read or written.","sort":"Shared collection's list only: key or -key. key unless given."}}`

func TestTheBodyIsPinned(t *testing.T) {
	got, err := registration.Body("https://apps.civitai.com/data/v1")
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != prodBody {
		t.Fatalf("🔴 the body is not the adapter's:\n got %s\nwant %s", got, prodBody)
	}
}

// 🔴 The SEAM: the committed golden file is regenerated from the adapter's builder in CI
// (scripts/__tests__/app-data-go-vectors.schema-drift.test.ts), so a change there that this body does
// not follow fails here.
func TestTheBodyIsTheAdaptersBuilderOutput(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/registration-body.json")
	if err != nil {
		t.Fatal(err)
	}
	var golden struct{ URN, Endpoint, Canonical string }
	if err := json.Unmarshal(raw, &golden); err != nil {
		t.Fatal(err)
	}
	if golden.URN != registration.URN || golden.Endpoint == "" || golden.Canonical == "" {
		t.Fatalf("golden file: urn %q endpoint %q, %d bytes", golden.URN, golden.Endpoint, len(golden.Canonical))
	}
	got, err := registration.Body(golden.Endpoint)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != golden.Canonical {
		t.Fatalf("🔴 the body differs from the adapter's builder output:\n got %s\nwant %s", got, golden.Canonical)
	}
}

// The endpoint is the one given, and api.version follows its path as the adapter's `pathApi` does: the
// first v<digits> segment, none without one.
func TestTheEndpointAndItsVersion(t *testing.T) {
	for endpoint, want := range map[string]any{
		"https://data.example.test/":            nil,
		"https://data.example.test/x/v12/v3":    "v12",
		"https://data.example.test/v2":          "v2",
		"https://data.example.test/v/version1/": nil,
	} {
		raw, err := registration.Body(endpoint)
		if err != nil {
			t.Fatal(err)
		}
		var b struct {
			Endpoint string            `json:"endpoint"`
			API      map[string]string `json:"api"`
		}
		if err := json.Unmarshal(raw, &b); err != nil {
			t.Fatal(err)
		}
		if b.Endpoint != endpoint {
			t.Errorf("%s: endpoint %q", endpoint, b.Endpoint)
		}
		switch {
		case want == nil && b.API != nil:
			t.Errorf("%s: api %v; want none", endpoint, b.API)
		case want != nil && b.API["version"] != want:
			t.Errorf("%s: api %v; want version %v", endpoint, b.API, want)
		}
	}
	if _, err := registration.Body("https://bad host/"); err == nil {
		t.Fatal("an unparseable endpoint built a body")
	}
}
