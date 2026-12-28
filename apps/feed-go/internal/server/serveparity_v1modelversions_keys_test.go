package server

import (
	"net/http"
	"testing"
	"time"
)

// FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS (DESIGN.md §37.6): a served `GET /api/v1/model-versions/[id]`
// answer to an API-key request was replayed to the Node app with its credential, signed so the app skips
// the per-key bookkeeping this service already did (src/server/auth/feed-go-parity-replay-auth.ts). The
// route is no longer replayed (its Node implementation is deleted, DESIGN.md §20.8;
// modelversions_node_deleted_test.go), so the signing below is never reached by a replay; its unit tests
// stay with the code. The proof is checked against a vector computed outside this code base (Python
// hmac/hashlib), the same vector the Node side's feed-go-parity-replay-auth.test.ts accepts.

const (
	replaySecret = "parity-replay-test-secret" //nolint:gosec // G101: a synthetic test secret, no service holds it. gitleaks:allow
	replayNowS   = 1767614400                  // 2026-01-05T12:00:00Z
	// v2 vectors (Python hmac/hashlib), host site.example.test, GET /api/v1/model-versions/6001: with the
	// Authorization value "Bearer k-full", and with none and the key as `?token=k` in the URI.
	replayMACHeader = "73e627453c6c90f2983bf75eb139e39c5783b5b66d688bb46dd170be1d3c6644" //nolint:gosec // G101: a MAC test vector, no credential. gitleaks:allow
	replayMACToken  = "c60cd9a4dfcd131f7eb324e160962fe212ddffa2607d03eb738293f615972a86" //nolint:gosec // G101: a MAC test vector, no credential. gitleaks:allow
)

func TestSignReplayVector(t *testing.T) {
	at := time.Unix(replayNowS, 0)
	for _, c := range []struct{ uri, auth, mac string }{
		{"/api/v1/model-versions/6001", "Bearer k-full", replayMACHeader},
		{"/api/v1/model-versions/6001?token=k", "", replayMACToken},
	} {
		if got, want := signReplay(replaySecret, at, http.MethodGet, "site.example.test", c.uri, c.auth), "v2.1767614400."+c.mac; got != want {
			t.Errorf("%s %q: proof %q, want %q", c.uri, c.auth, got, want)
		}
	}
	// Every bound part moves the proof: another key, host, URI or method is another proof.
	base := signReplay(replaySecret, at, http.MethodGet, "site.example.test", "/api/v1/model-versions/6001", "Bearer k-full")
	for name, other := range map[string]string{
		"key":    signReplay(replaySecret, at, http.MethodGet, "site.example.test", "/api/v1/model-versions/6001", "Bearer k-other"),
		"host":   signReplay(replaySecret, at, http.MethodGet, "other.example.test", "/api/v1/model-versions/6001", "Bearer k-full"),
		"uri":    signReplay(replaySecret, at, http.MethodGet, "site.example.test", "/api/v1/model-versions/6002", "Bearer k-full"),
		"method": signReplay(replaySecret, at, http.MethodPost, "site.example.test", "/api/v1/model-versions/6001", "Bearer k-full"),
	} {
		if other == base {
			t.Errorf("another %s signs the same proof", name)
		}
	}
	if ReplayProofMaxSkew != 5*time.Second {
		t.Fatalf("skew %v, want 5s (the Node app's REPLAY_AUTH_MAX_SKEW_SECONDS)", ReplayProofMaxSkew)
	}
	if ParityReplayAuthHeader != "X-Feed-Go-Parity-Replay-Auth" {
		t.Fatalf("wire name %q", ParityReplayAuthHeader)
	}
}

// Another endpoint's key answers are not signed by the model-versions switch (the list, `[id]`, the
// images route and site search are not replayed at all: their Node implementations are deleted).
// Invariant guard for the scope of the switch.
func TestKeyReplayIsModelVersionsOnly(t *testing.T) {
	p := &ServeParity{V1ModelVersionsKeys: true, KeyReplaySecret: replaySecret}
	r := v1Request("/api/v1/models?limit=1", map[string]string{"Authorization": "Bearer k"})
	for _, e := range []string{EndpointV1Models, EndpointV1ModelsID, EndpointV1Images, EndpointSearch} {
		if p.keyReplay(e, r) {
			t.Errorf("%s: signed key replay, want none", e)
		}
	}
	if !p.keyReplay(EndpointV1ModelVersions, r) || (*ServeParity)(nil).keyReplay(EndpointV1ModelVersions, r) {
		t.Fatal("control: model versions signs, a nil sampler does not")
	}
}
