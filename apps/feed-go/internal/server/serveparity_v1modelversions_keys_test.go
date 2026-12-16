package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS (DESIGN.md §37.6): a served `GET /api/v1/model-versions/[id]`
// answer to an API-key request is replayed to the Node app with its credential, signed so the app skips
// the per-key bookkeeping this service already did (src/server/auth/feed-go-parity-replay-auth.ts). The
// proof is checked here against a vector computed outside this code base (Python hmac/hashlib), the
// same vector the Node side's feed-go-parity-replay-auth.test.ts accepts.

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

// verifyProof is the Node app's check, written here independently: the marker, then the v2 proof over
// GET, the host, the request URI and the Authorization value the replay carries, at the pinned clock.
func verifyProof(t *testing.T, h http.Header, host, requestURI string) bool {
	t.Helper()
	if h.Get(ParityReplayHeader) == "" {
		return false
	}
	parts := strings.Split(h.Get(ParityReplayAuthHeader), ".")
	if len(parts) != 3 || parts[0] != "v2" || parts[1] != strconv.Itoa(replayNowS) {
		return false
	}
	cred := sha256.Sum256([]byte(h.Get("Authorization")))
	mac := hmac.New(sha256.New, []byte(replaySecret))
	mac.Write([]byte("feed-go-parity-replay:v2\n" + parts[1] + "\nGET\n" + host + "\n" + requestURI + "\n" + hex.EncodeToString(cred[:])))
	return hmac.Equal([]byte(hex.EncodeToString(mac.Sum(nil))), []byte(parts[2]))
}

// keyReplayServer is versionServer with every served answer replayed to node (rate 1).
func keyReplayServer(t *testing.T, reg *prometheus.Registry, node http.Handler, keys bool, secret string) *Server {
	t.Helper()
	s, _ := versionServer(t, reg, true, &v1models.VersionAnswer{Body: versionBody})
	s.Parity = &ServeParity{V1Upstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second,
		Rates: map[string]float64{EndpointV1ModelVersions: 1}, Random: func() float64 { return 0 },
		V1ModelVersionsKeys: keys, KeyReplaySecret: secret, Now: func() time.Time { return time.Unix(replayNowS, 0) }}
	return s
}

func TestServeParityV1ModelVersionsKeyReplay(t *testing.T) {
	for _, c := range []struct {
		name    string
		target  string
		headers map[string]string
		keys    bool
		secret  string
		outcome string
		signed  bool
	}{
		{"an Authorization key, the switch on: replayed signed, with the key", "/api/v1/model-versions/42",
			map[string]string{"Authorization": "Bearer k-full"}, true, replaySecret, ParityCompared, true},
		{"a ?token= key, the switch on: replayed signed, with the token", "/api/v1/model-versions/42?token=k-full",
			nil, true, replaySecret, ParityCompared, true},
		{"an Authorization key, the switch off: skipped_credential (today)", "/api/v1/model-versions/42",
			map[string]string{"Authorization": "Bearer k-full"}, false, replaySecret, ParitySkippedCredential, false},
		{"an Authorization key, no secret: skipped_credential", "/api/v1/model-versions/42",
			map[string]string{"Authorization": "Bearer k-full"}, true, "", ParitySkippedCredential, false},
		{"no credential: replayed unsigned (today)", "/api/v1/model-versions/42", nil, true, replaySecret, ParityCompared, false},
		{"a session cookie: replayed unsigned (no API credential)", "/api/v1/model-versions/42",
			map[string]string{"Cookie": "__Secure-civitai-token=x"}, true, replaySecret, ParityCompared, false},
		{"a client's own proof is never carried over", "/api/v1/model-versions/42",
			map[string]string{ParityReplayAuthHeader: "v2.1767614400." + replayMACHeader}, true, replaySecret, ParityCompared, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1DetailBody, v1PublicCC, v1DetailETag)
			s := keyReplayServer(t, reg, node, c.keys, c.secret)
			w := httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, v1Request(c.target, c.headers))
			s.shadows.Wait()
			if v := v1ParityOutcome(t, reg, EndpointV1ModelVersions, c.outcome); v != 1 {
				t.Fatalf("outcome %s = %v, want 1", c.outcome, v)
			}
			// A signed replay is counted in its own series too; nothing else is.
			signedN, _ := metricValue(t, reg, "feed_go_serve_parity_signed_total",
				map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": c.outcome})
			if want := map[bool]float64{true: 1, false: 0}[c.signed]; signedN != want {
				t.Fatalf("signed %s = %v, want %v", c.outcome, signedN, want)
			}
			if c.outcome == ParitySkippedCredential {
				if node.callCount() != 0 {
					t.Fatalf("%d replays, want none", node.callCount())
				}
				return
			}
			if node.callCount() != 1 {
				t.Fatalf("%d replays, want 1", node.callCount())
			}
			h := node.headers[0]
			proof := h.Get(ParityReplayAuthHeader)
			if c.signed != (proof != "") {
				t.Fatalf("proof %q, want signed=%v", proof, c.signed)
			}
			if c.signed {
				if !verifyProof(t, h, "site.example.test", c.target) {
					t.Fatalf("proof %q does not verify for %s", proof, c.target)
				}
				// The credential travels as the request carried it, and nothing else of the secret.
				if c.headers["Authorization"] != "" && h.Get("Authorization") != c.headers["Authorization"] {
					t.Fatalf("Authorization %q not carried", h.Get("Authorization"))
				}
				if node.urls[0] != c.target {
					t.Fatalf("replay URL %q, want %q", node.urls[0], c.target)
				}
				for k, vs := range h {
					for _, v := range vs {
						if strings.Contains(v, replaySecret) {
							t.Fatalf("header %s carries the secret", k)
						}
					}
				}
			}
		})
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

// The seam with the credential port (#12440, FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL): the REAL
// compute decides a full-scope key's caller (v1ModelVersionsCaller over the real resolver), the port
// (stubbed) answers it, the answer is served, and with this switch on that served answer is replayed
// signed, with the key. Off, the served key answer is skipped_credential. Neither side alone shows it.
func TestServedKeyAnswerIsReplayedSigned(t *testing.T) {
	r, _ := v1BearerResolver(t)
	for _, keys := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		node := restAnswer(http.StatusOK, v1DetailBody, v1PublicCC, v1DetailETag)
		s, _ := versionServer(t, reg, true, nil)
		s.Resolver, s.V1ModelVersionsServeCredential = r, true
		s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{}}
		var viewers []*v1models.VersionViewer
		s.serveModelVersionFn = func(_ context.Context, _ *v1models.Deps, req v1models.VersionRequest) (*v1models.VersionAnswer, error) {
			viewers = append(viewers, req.Viewer)
			return &v1models.VersionAnswer{Body: versionBody}, nil
		}
		s.Parity = &ServeParity{V1Upstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second,
			Rates: map[string]float64{EndpointV1ModelVersions: 1}, Random: func() float64 { return 0 },
			V1ModelVersionsKeys: keys, KeyReplaySecret: replaySecret, Now: func() time.Time { return time.Unix(replayNowS, 0) }}
		w := httptest.NewRecorder()
		s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", map[string]string{"Authorization": "Bearer k-full"}))
		s.shadows.Wait()
		if w.Code != http.StatusOK || len(viewers) != 1 || viewers[0] == nil || viewers[0].ID != 61 {
			t.Fatalf("keys=%v: code %d, viewers %+v; want the key's user served", keys, w.Code, viewers)
		}
		if !keys {
			if node.callCount() != 0 || v1ParityOutcome(t, reg, EndpointV1ModelVersions, ParitySkippedCredential) != 1 {
				t.Fatalf("switch off: %d replays, want skipped_credential", node.callCount())
			}
			continue
		}
		if node.callCount() != 1 || !verifyProof(t, node.headers[0], "site.example.test", "/api/v1/model-versions/42") ||
			node.headers[0].Get("Authorization") != "Bearer k-full" || v1ParityOutcome(t, reg, EndpointV1ModelVersions, ParityCompared) != 1 {
			t.Fatalf("switch on: %d replays, headers %v; want one signed replay with the key, compared", node.callCount(), node.headers)
		}
	}
}
