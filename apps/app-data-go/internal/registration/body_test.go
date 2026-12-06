package registration_test

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
)

// THE BODY is the adapter's own app data entity body, byte for byte once canonical, so the registered
// entity replacing the env-built one is no change on the stream (same rev).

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
